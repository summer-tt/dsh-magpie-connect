import { createProvider, type Api, type Context, type Model } from '@earendil-works/pi-ai'
import * as openaiCompletions from '@earendil-works/pi-ai/api/openai-completions'
import * as openaiResponses from '@earendil-works/pi-ai/api/openai-responses'

import {
  ModelCatalog,
  effectiveEffortsFor,
  modelApiForEntry,
  thinkingLevelMapFor,
  type EndpointApi,
} from './catalog.ts'
import { toStreamChunks, type HarnessChunk, type PiEvent } from './events.ts'
import {
  contentHasImage,
  contentHasRetainedImage,
  prepareRequestImages,
  requestImageTarget,
  toPiContext,
  toPiContextWithImages,
  type AttachmentStore,
  type HarnessGenerateOptions,
  type ImageAttachmentRef,
} from './messages.ts'
import { withStallTimeout } from './watchdog.ts'
import { WINDOW_BUDGET_FAILED } from '../session-controls.ts'

/**
 * Magpie gateway adapter: registers as a DSH LlmAdapter and streams
 * directly from the configured API root (e.g. `…/v1`) — chat completions for most models plus the
 * Responses API for responses-only models (Muse Spark / Codex / Grok lanes).
 *
 * Adapter contract: dsh-llm LlmAdapter (providerInfo/providerRetryPolicy/
 * imageRequestPricing/imageRequestTarget/assertImageBatch/listModels/resolveModel/prepareCall/stream) —
 * structural, no host import.
 *
 * Images resolve through the harness attachment service; thinking levels come
 * from the gateway catalog. The `none` extension is forwarded when selected,
 * while stale `ultra` selections are projected before reaching the gateway.
 */

/** Structural pi-ai provider surface the adapter consumes. */
export interface PiProviderLike {
  stream(model: unknown, context: unknown, options: unknown): AsyncIterable<PiEvent>
  streamSimple(model: unknown, context: unknown, options: unknown): AsyncIterable<PiEvent>
}

/** Live endpoint read per request so the settings page applies without restart. */
export interface RuntimeEndpoint {
  /** Versioned API root, e.g. `http://127.0.0.1:3425/v1` (no trailing slash). */
  baseUrl(): string
  /** Bearer key sent to the gateway. */
  apiKey(): string
}

export const PROVIDER_ID = 'dsh-magpie-connect'

/** Default picker label for the default route id. */
export const DEFAULT_DISPLAY_NAME = 'Magpie'

export interface MagpieModelInfo {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
}

export interface CatalogLike {
  list(): string[]
  decision(model: string): { allowed: boolean; source: string; known: boolean }
  getEntry?(model: string): { nativeEndpoints: string[]; prefers?: string; displayName?: string } | undefined
  /**
   * The wire every request for one model rides, as the catalog decides it
   * from `native_endpoints` and `magpie_prefers`. Optional: without it the
   * adapter applies {@link modelApiForEntry} to the entry itself.
   */
  apiFor?(model: string): EndpointApi
  reasoningFor?(model: string): { efforts: Array<{ id: string; name: string; description?: string }>; defaultEffort: string } | undefined
  thinks?(model: string): boolean
  supportsImage?(model: string): boolean
  supportsEffort?(model: string, effort: string): boolean
  requiresResponsesApi?(model: string): boolean
  contextWindowFor?(model: string): number
  maxTokensFor?(model: string): number
}

/**
 * The one wire value for a whole turn: the outbound pi-ai model and the
 * replayed assistant history both take it, so they are serialised for one
 * and the same wire. Taken from the catalog when it decides it, else from
 * the entry with the same rule — never from the model id of a listed model.
 */
function apiFor(catalog: CatalogLike, id: string): EndpointApi {
  const own = catalog.apiFor?.(id)
  if (own !== undefined) return own
  const entry = catalog.getEntry?.(id)
  return modelApiForEntry(entry?.nativeEndpoints ?? [], entry?.prefers)
}

interface SessionControls {
  speed?: 'standard' | 'fast' | 'ultrafast'
  contextWindow?: number
  canDispatch?: () => boolean
}

export interface MagpieAdapterOptions {
  magpieBaseUrl?: string
  baseUrl?: string
  providerOverride?: unknown
  /** Route id registered into DSH (model `provider` field + pi-ai provider tag). */
  providerId?: string
  /** Display name reported via providerInfo (model picker grouping label). */
  displayName?: string
  /** Gateway credential (the gateway needs none). */
  apiKey?: string
  /** Live endpoint read per request, with the static endpoint as fallback. */
  runtime?: RuntimeEndpoint
  /** Connection-setup retries for 429/5xx (default 2). */
  maxRetries?: number
  /** Overall SDK request cap in ms (default 300000). */
  timeoutMs?: number
  /** Stall watchdog: max wait for the first upstream event in ms (default 90000; <=0 disables). */
  firstEventTimeoutMs?: number
  /** Stall watchdog: max silence between upstream events in ms (default 60000; <=0 disables). */
  idleTimeoutMs?: number
  /** Harness attachment service for image bytes. */
  resolveAttachments?: () => AttachmentStore | undefined
  /** The Host initiator supplies session identity during model resolution and call preparation. */
  resolveInitiatorSessionId?: () => string | undefined
  /** Missing controls preserve the catalog limits or the gateway's speed default. */
  resolveSessionControls?: (provider: string, model: string, sessionId: string | undefined, signal: AbortSignal | undefined,
    phase: 'model' | 'prepare' | 'stream') => SessionControls
  /** Optional reasoning-effort filter for this exact route. */
  resolveAllowedEfforts?: (provider: string, model: string) => readonly string[] | undefined
  /** An existing explicit selection may stay valid for its initiating Agent. */
  resolveInitiatorReasoningEffort?: (provider: string, model: string) => string | undefined
}

interface CallSnapshot {
  readonly sessionId: string | undefined
  readonly contextWindow: number
  readonly maxTokens: number
  readonly speed: SessionControls['speed']
  readonly canDispatch?: () => boolean
}

const DEFAULT_CONTEXT_WINDOW = 262144
const DEFAULT_MAX_TOKENS = 32768
// Use DSH's pi-ai defaults for incoming batches. The gateway catalog only
// advertises image support, so this is a local admission policy.
const MAX_BATCH_IMAGES = 50
const MAX_BATCH_BASE64_BYTES = 20 * 1024 * 1024

function checkImageLimit(actual: number, limit: number, unit: string): void {
  if (actual > limit) {
    throw Object.assign(new Error(`Magpie image batch has ${actual} ${unit}, limit ${limit} ${unit}.`), {
      code: 'IMAGE_BATCH_LIMIT_EXCEEDED',
    })
  }
}

const SERVICE_TIERS: Partial<Record<NonNullable<SessionControls['speed']>, string>> = {
  fast: 'priority',
  ultrafast: 'ultrafast',
}

/** Match Magpie's DSH defaults: reserve reply space without exhausting the compaction budget. */
function requestDefaultMaxTokens(contextWindow: number, outputLimit: number): number {
  const room = Math.max(1, Math.floor(contextWindow / 4), Math.floor(contextWindow / 2) - 65536)
  return Math.min(outputLimit, room)
}

/** Credential sent to the Magpie gateway (it needs none; pi-ai requires a value). */
const DEFAULT_API_KEY = 'not-needed'

/** Connection-setup retries (429/5xx with backoff, interruptible by abort). */
export const DEFAULT_MAX_RETRIES = 2
/** Overall SDK request cap (replaces the OpenAI SDK 10 min default). */
export const DEFAULT_TIMEOUT_MS = 300_000
/** Max wait for the first upstream event (queueing happens here). */
export const DEFAULT_FIRST_EVENT_TIMEOUT_MS = 90_000
/** Max silence between upstream events once streaming. */
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000

const STRENGTH_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const

/**
 * The attribution header dsh-llm's own adapters send on every provider
 * request (`attributionHeaders()`, its APP_IDENTITY rendered as
 * `product/version (+url)`). Sent verbatim: a newer host's version string
 * changes nothing for the gateway, which matches the `deepseek-harness`
 * prefix alone.
 */
const DSH_USER_AGENT = 'deepseek-harness/0.2.2-rc.1 (+https://github.com/deepseek-ai/deepseek-harness)'

/**
 * Plan the wire `reasoning_effort` for one request. Returns the effort to
 * send via `provider.stream`, or undefined to omit the field (gateway
 * default applies).
 *
 * - `off` aliases `none` (explicitly disable thinking).
 * - `none` sends only when the model lists it; otherwise omitted.
 * - `ultra` never leaves DSH. It degrades to the highest available effective
 *   ordinary strength level (`max` → … → `minimal`).
 * - Known strength levels send verbatim when listed or when the model thinks
 *   without a ladder (gateway decides); otherwise clamped up-then-down to
 *   the nearest listed level so a stale remembered value never 400s.
 * - Unknown values and non-reasoning models omit.
 */
export function planReasoningEffort(
  requested: unknown,
  model: string,
  catalog: Pick<CatalogLike, 'thinks' | 'supportsEffort' | 'reasoningFor'>,
  allowedEffectiveEfforts?: readonly string[],
): string | undefined {
  if (typeof requested !== 'string') return undefined
  const level = requested.trim().toLowerCase()
  if (level === '') return undefined
  const thinks = catalog.thinks?.(model) ?? false
  if (!thinks) return undefined
  const normalized = level === 'off' ? 'none' : level
  const ladder = catalog.reasoningFor?.(model)?.efforts.map((effort) => effort.id)
  const ladderLess = ladder === undefined
  const allowed = allowedEffectiveEfforts === undefined
    ? undefined
    : new Set(effectiveEffortsFor(allowedEffectiveEfforts) ?? [])
  const supports = (effort: string): boolean => {
    if (allowed !== undefined && !allowed.has(effort)) return false
    return catalog.supportsEffort?.(model, effort) ?? false
  }

  if (normalized === 'none') {
    return supports('none') ? 'none' : undefined
  }
  if (normalized === 'ultra') {
    if (ladder === undefined) return undefined
    const ordinary = (STRENGTH_ORDER as readonly string[]).slice(0, -1)
    for (let i = ordinary.length - 1; i >= 0; i--) {
      const candidate = ordinary[i] as string
      if (ladder.includes(candidate) && supports(candidate)) return candidate
    }
    return undefined
  }
  if (!(STRENGTH_ORDER as readonly string[]).includes(normalized)) return undefined
  if (supports(normalized) || (ladderLess && allowed === undefined)) return normalized
  // Clamp a stale/foreign level up-then-down (pi-ai clamp order).
  const order = STRENGTH_ORDER as readonly string[]
  const index = order.indexOf(normalized as (typeof STRENGTH_ORDER)[number])
  if (index !== -1) {
    for (let i = index + 1; i < order.length; i++) {
      const candidate = order[i] as string
      if (supports(candidate)) return candidate
    }
    for (let i = index - 1; i >= 0; i--) {
      const candidate = order[i] as string
      if (supports(candidate)) return candidate
    }
  }
  return undefined
}

function toPiModel(
  providerId: string,
  baseUrl: string,
  id: string,
  api: EndpointApi,
  catalog: CatalogLike,
  { contextWindow, maxTokens }: Pick<CallSnapshot, 'contextWindow' | 'maxTokens'>,
): Model<Api> {
  const entryThinks = catalog.thinks?.(id) ?? api === 'openai-responses'
  const ladder = catalog.reasoningFor?.(id)
  const ladderIds = ladder?.efforts.map((effort) => effort.id)
  if (api === 'openai-responses') {
    return {
      id,
      name: id,
      api,
      provider: providerId,
      baseUrl,
      reasoning: true,
      thinkingLevelMap: thinkingLevelMapFor(ladderIds),
      input: catalog.supportsImage?.(id) ?? true ? ['text', 'image'] : ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow,
      maxTokens,
    }
  }
  const wire: Model<Api> = {
    id,
    name: id,
    api,
    provider: providerId,
    baseUrl,
    reasoning: entryThinks,
    input: catalog.supportsImage?.(id) ?? false ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
  }
  if (entryThinks) wire.thinkingLevelMap = thinkingLevelMapFor(ladderIds)
  return wire
}

export class MagpieAdapter {
  readonly #catalog: CatalogLike
  readonly #provider: PiProviderLike
  readonly #providerId: string
  readonly #displayName: string
  /** Static fallback API root; the live settings page overrides per request. */
  readonly #fallbackBaseUrl: string
  readonly #fallbackApiKey: string
  readonly #runtime?: RuntimeEndpoint
  readonly #maxRetries: number
  readonly #timeoutMs: number
  readonly #firstEventTimeoutMs: number
  readonly #idleTimeoutMs: number
  readonly #resolveAttachments?: () => AttachmentStore | undefined
  readonly #resolveInitiatorSessionId?: MagpieAdapterOptions['resolveInitiatorSessionId']
  readonly #resolveSessionControls?: MagpieAdapterOptions['resolveSessionControls']
  readonly #resolveAllowedEfforts?: MagpieAdapterOptions['resolveAllowedEfforts']
  readonly #resolveInitiatorReasoningEffort?: MagpieAdapterOptions['resolveInitiatorReasoningEffort']

  constructor(catalog: CatalogLike, options: MagpieAdapterOptions = {}) {
    this.#catalog = catalog
    this.#providerId = options.providerId ?? PROVIDER_ID
    this.#displayName = options.displayName ?? (options.providerId ?? DEFAULT_DISPLAY_NAME)
    // The configured value is already the versioned API root (`…/v1`), which is
    // exactly what pi-ai's `baseUrl` expects: it appends `/chat/completions`
    // and `/responses` itself. Synthesizing a version here would double it and
    // would hard-code `/v1` against a gateway that later moves to `/v2`.
    this.#fallbackBaseUrl = (options.magpieBaseUrl ?? options.baseUrl ?? '').replace(/\/+$/, '')
    this.#fallbackApiKey = options.apiKey ?? DEFAULT_API_KEY
    this.#runtime = options.runtime
    this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.#firstEventTimeoutMs = options.firstEventTimeoutMs ?? DEFAULT_FIRST_EVENT_TIMEOUT_MS
    this.#idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.#resolveAttachments = options.resolveAttachments
    this.#resolveInitiatorSessionId = options.resolveInitiatorSessionId
    this.#resolveSessionControls = options.resolveSessionControls
    this.#resolveAllowedEfforts = options.resolveAllowedEfforts
    this.#resolveInitiatorReasoningEffort = options.resolveInitiatorReasoningEffort
    if (options.providerOverride !== undefined) {
      this.#provider = options.providerOverride as never
      return
    }
    this.#provider = createProvider<Api>({
      id: this.#providerId,
      name: this.#displayName,
      baseUrl: this.#fallbackBaseUrl,
      auth: {
        apiKey: {
          name: 'Magpie gateway',
          resolve: async () => ({ auth: { apiKey: this.#runtime?.apiKey() ?? this.#fallbackApiKey } }),
        },
      },
      models: [],
      // Mixed-API provider: pi-ai dispatches on `model.api`, so completions
      // models ride /v1/chat/completions while responses-only models ride
      // /v1/responses through the same provider instance.
      api: {
        'openai-completions': openaiCompletions,
        'openai-responses': openaiResponses,
      },
    }) as unknown as PiProviderLike
  }

  providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: this.#displayName }
  }

  /**
   * dsh-llm calls this unconditionally at registration.
   * undefined = the host default retry policy.
   */
  providerRetryPolicy(_provider: string): undefined {
    return undefined
  }

  /**
   * Per-route visual-token pricing for the token meter (`/compact` calls
   * this unconditionally via `ctx.llm.imageRequestPricing`). The gateway
   * charges no separate visual tokens (pi-ai cost is 0), so like the host
   * base-class default we declare no per-route pricing.
   */
  imageRequestPricing(_provider: string, _model: string): undefined {
    return undefined
  }

  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef) {
    return requestImageTarget(image)
  }

  /** Check just the submitted images, without opening a gateway request or touching session controls. */
  async assertImageBatch(provider: string, model: string, refs: readonly ImageAttachmentRef[], signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (refs.length === 0) return
    if (provider !== this.#providerId || this.#catalog.supportsImage?.(model) !== true) {
      throw Object.assign(new Error('The target model does not support image input.'), { code: 'IMAGE_BATCH_UNSUPPORTED' })
    }
    checkImageLimit(refs.length, MAX_BATCH_IMAGES, 'images')
    const attachments = this.#resolveAttachments?.()
    if (!attachments) throw new Error('dsh-magpie-connect: image input requires the attachment service')
    const versions = await prepareRequestImages([
      { role: 'user', content: refs.map(attachment => ({ type: 'image', attachment })) },
    ], attachments, signal)
    signal.throwIfAborted()
    // The encoder reads each distinct image once. The wire repeats its padded
    // base64 payload for every occurrence, including duplicates.
    let bytes = 0
    for (const ref of refs) {
      const version = versions.get(ref.attachmentId)
      if (!version || !(version.data instanceof Uint8Array) || version.data.byteLength === 0 || version.bytes !== version.data.byteLength) {
        throw new Error('dsh-magpie-connect: cannot verify encoded image size')
      }
      checkImageLimit(version.bytes, requestImageTarget(ref).maxImageBytes, 'encoded bytes per image')
      bytes += 4 * Math.ceil(version.bytes / 3)
    }
    checkImageLimit(bytes, MAX_BATCH_BASE64_BYTES, 'base64 bytes')
  }

  /**
   * Picker label: the catalog's `<group>/<display_name>` label
   * (e.g. "Codex/GPT-6-Luna"); the group comes from `magpie_label` or falls
   * back to the capitalized first id segment. The id itself stays the route id
   * (`codex/gpt-6-luna`) for requests and session history.
   */
  #labelFor(id: string): string {
    const label = this.#catalog.getEntry?.(id)?.displayName
    return typeof label === 'string' && label.trim() !== '' ? label : id
  }

  /** Advisory catalog for the DSH model picker (deduped; dsh-llm rejects duplicates). */
  listModels(provider: string): Array<{ provider: string; id: string; name: string; inputModalities: string[] }> {
    const seen = new Set<string>()
    const models: Array<{ provider: string; id: string; name: string; inputModalities: string[] }> = []
    for (const id of this.#catalog.list()) {
      if (seen.has(id)) continue
      seen.add(id)
      const image = this.#catalog.supportsImage?.(id) ?? false
      models.push({ provider, id, name: this.#labelFor(id), inputModalities: image ? ['text', 'image'] : ['text'] })
    }
    return models
  }

  #captureCall(provider: string, model: string, sessionId: string | undefined, signal: AbortSignal | undefined,
    phase: 'model' | 'prepare' | 'stream'): CallSnapshot {
    const controls = this.#resolveSessionControls?.(provider, model, sessionId, signal, phase)
    return {
      sessionId,
      speed: controls?.speed,
      canDispatch: controls?.canDispatch,
      contextWindow: controls?.contextWindow ?? this.#catalog.contextWindowFor?.(model) ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: this.#catalog.maxTokensFor?.(model) ?? DEFAULT_MAX_TOKENS,
    }
  }

  resolveModel(provider: string, model: string, signal?: AbortSignal) {
    const snapshot = this.#captureCall(provider, model, this.#resolveInitiatorSessionId?.(), signal, 'model')
    return this.#resolveModel(provider, model, snapshot)
  }

  #resolveReasoning(provider: string, model: string, existingEffort?: string) {
    const catalogLadder = this.#catalog.reasoningFor?.(model)
    const ladder = catalogLadder === undefined
      ? undefined
      : { ...catalogLadder, efforts: catalogLadder.efforts.filter(({ id }) => id !== 'ultra') }
    const allowed = this.#resolveAllowedEfforts?.(provider, model)
    const existing = existingEffort?.trim().toLowerCase()
    // A prepared call may need to retain a stale ultra selection long enough
    // for DSH's validation. It is an internal compatibility entry only. The
    // stream planner always projects it to an effective ordinary effort.
    if (ladder === undefined) {
      return existing === 'ultra' && this.#catalog.thinks?.(model)
        ? { efforts: [{ id: 'ultra', name: 'Ultra' }], defaultEffort: 'ultra' }
        : undefined
    }
    if (allowed === undefined) {
      return existing === 'ultra'
        ? { ...ladder, efforts: [...ladder.efforts, { id: 'ultra', name: 'Ultra' }] }
        : ladder
    }

    const effectiveAllowed = new Set(effectiveEffortsFor(allowed) ?? [])
    const available = ladder.efforts.filter(({ id }) => effectiveAllowed.has(id))
    const defaultEffort = available.some(({ id }) => id === ladder.defaultEffort) ? ladder.defaultEffort : available[0]?.id
    // DSH validates an existing selection again at call preparation. Retain
    // its exact, still-supported effort without advertising it for new picks.
    // A stale ultra entry is retained only on prepared calls for compatibility.
    const efforts = existing === 'ultra'
      ? [...available, { id: 'ultra', name: 'Ultra' }]
      : existingEffort === undefined
      ? available
      : ladder.efforts.filter(({ id }) => id === existing || effectiveAllowed.has(id))
    if (efforts.length === 0) return undefined
    return { efforts, ...(defaultEffort === undefined ? {} : { defaultEffort }) }
  }

  #resolveModel(
    provider: string,
    model: string,
    { contextWindow, maxTokens }: CallSnapshot,
    existingEffort?: string,
  ): {
    provider: string
    id: string
    name: string
    inputModalities: string[]
    context: { contextWindow: number }
    defaultMaxTokens: number
    reasoning?: {
      efforts: ReadonlyArray<{ id: string; name: string; description?: string }>
      defaultEffort?: string
    }
  } {
    // DSH capability seam: exposing efforts lights up the session model
    // selector's reasoning picker; ids flow back as
    // GenerateOptions.reasoningEffort and are planned by planReasoningEffort.
    // No `off` entry: omission keeps the gateway default (= defaultEffort).
    const image = this.#catalog.supportsImage?.(model) ?? this.#catalog.requiresResponsesApi?.(model) ?? false
    const ladder = this.#resolveReasoning(provider, model, existingEffort)
    return {
      provider,
      id: model,
      name: this.#labelFor(model),
      inputModalities: image ? ['text', 'image'] : ['text'],
      context: { contextWindow },
      defaultMaxTokens: requestDefaultMaxTokens(contextWindow, maxTokens),
      ...(ladder !== undefined ? { reasoning: ladder } : {}),
    }
  }

  async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{
    model: ReturnType<MagpieAdapter['resolveModel']>
    stream: (options: HarnessGenerateOptions) => AsyncGenerator<HarnessChunk>
  }> {
    const snapshot = this.#captureCall(provider, model, this.#resolveInitiatorSessionId?.(), signal, 'prepare')
    const existingEffort = this.#resolveInitiatorReasoningEffort?.(provider, model)
    return {
      model: this.#resolveModel(provider, model, snapshot, existingEffort),
      stream: (options) => {
        // The Host only supplies the explicit session ID at dispatch. Manual
        // compaction can run outside its session's initiator scope.
        const sessionId = options.sessionId ?? snapshot.sessionId
        if (sessionId !== snapshot.sessionId || provider !== options.provider || model !== options.model) {
          return this.#stream(options, this.#captureCall(options.provider, options.model, sessionId, options.signal, 'stream'))
        }
        return this.#stream(options, snapshot)
      },
    }
  }

  /**
   * Fail fast when no gateway API URL is configured (picker stays empty too).
   * @returns the versioned API root, trailing slash stripped.
   */
  #requireBaseUrl(): string {
    const raw = this.#runtime?.baseUrl() ?? this.#fallbackBaseUrl
    const baseUrl = raw.replace(/\/+$/, '')
    if (baseUrl === '') {
      throw new Error('dsh-magpie-connect: Magpie gateway API URL or key is not configured — open Settings → Magpie and fill in both')
    }
    return baseUrl
  }

  /** Effective bearer key for this request. */
  #wireApiKey(): string {
    return this.#runtime?.apiKey() ?? this.#fallbackApiKey
  }

  async *stream(options: HarnessGenerateOptions): AsyncGenerator<HarnessChunk> {
    const sessionId = options.sessionId ?? this.#resolveInitiatorSessionId?.()
    yield* this.#stream(options, this.#captureCall(options.provider, options.model, sessionId, options.signal, 'stream'))
  }

  /**
   * Stream one chat turn from the Magpie gateway: a single pi-ai stream,
   * translated to harness chunks verbatim. Upstream failures (rate limit,
   * auth, timeout, transport) arrive as classified finish reasons, and
   * turn-level retries stay owned by DSH.
   *
   * A stall watchdog races every upstream event against a timer: on expiry
   * the upstream is aborted and the turn ends fast with a TIMEOUT error
   * instead of hanging to the SDK/harness timeout.
   */
  async *#stream(options: HarnessGenerateOptions, snapshot: CallSnapshot): AsyncGenerator<HarnessChunk> {
    if (snapshot.canDispatch?.() === false) {
      yield { type: 'finish', reason: { kind: 'error', failure: {
        code: WINDOW_BUDGET_FAILED, message: 'Magpie context window admission was interrupted',
      } } }
      return
    }
    const baseUrl = this.#requireBaseUrl()
    // The wire and replayed assistant messages must use the same protocol.
    const api = apiFor(this.#catalog, options.model)
    // Offloaded images still participate in the input capability check, but
    // only retained images need the attachment service.
    const hasImage = contentHasImage(options.messages)
    if (hasImage && !(this.#catalog.supportsImage?.(options.model) ?? false)) {
      throw new Error(`dsh-magpie-connect: model "${options.model}" does not accept image input`)
    }
    const context = hasImage && contentHasRetainedImage(options.messages)
      ? await this.#imageContext(options, api)
      : toPiContext(options, api)
    const model = toPiModel(this.#providerId, baseUrl, options.model, api, this.#catalog, snapshot)
    // Linked controller: the watchdog aborts the upstream on stall, while a
    // harness abort (user stop / host timeout) still propagates through.
    const controller = new AbortController()
    const harnessSignal = options.signal
    const onHarnessAbort = (): void => controller.abort()
    if (harnessSignal) {
      if (harnessSignal.aborted) controller.abort()
      else harnessSignal.addEventListener('abort', onHarnessAbort, { once: true })
    }
    try {
      const events = withStallTimeout(
        this.#eventsFor(options, context, model, controller.signal, snapshot.speed),
        { firstEventTimeoutMs: this.#firstEventTimeoutMs, idleTimeoutMs: this.#idleTimeoutMs },
        { model: options.model, onTimeout: () => controller.abort() },
      )
      yield* toStreamChunks(events, model.contextWindow)
    } finally {
      harnessSignal?.removeEventListener('abort', onHarnessAbort)
    }
  }

  async #imageContext(options: HarnessGenerateOptions, api: EndpointApi): Promise<ReturnType<typeof toPiContext>> {
    const attachments = this.#resolveAttachments?.()
    if (!attachments) {
      throw new Error('dsh-magpie-connect: image input requires the attachment service')
    }
    return toPiContextWithImages(options, attachments, api)
  }

  #eventsFor(
    options: HarnessGenerateOptions,
    context: ReturnType<typeof toPiContext>,
    model: ReturnType<typeof toPiModel>,
    signal: AbortSignal,
    speed: SessionControls['speed'],
  ): AsyncIterable<PiEvent> {
    // Single dispatch through `provider.stream` with our own clamped effort:
    // `none` rides verbatim, stale `ultra` is projected to the effective
    // ordinary ladder, known levels ride the ladder, and omission keeps the
    // gateway default. The route allowlist applies to the wire plan too.
    const reasoningEffort = planReasoningEffort(
      options.reasoningEffort,
      options.model,
      this.#catalog,
      this.#resolveAllowedEfforts?.(options.provider, options.model),
    )
    // Attribution rides dsh-llm's own shape (`user-agent`:
    // `deepseek-harness/<version> (+url)`, the value `attributionHeaders()`
    // sends on the official adapters). Magpie names a client by its
    // User-Agent alone — the gateway key it accepts is anonymous — so
    // without this the plugin's turns read as the OpenAI SDK's
    // ("OpenAI/JS 6.26.0"), and the gateway's DSH-specific views
    // (the `agent == "dsh"` ones) never see them as DSH's.
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : undefined
    // Auxiliary requests keep the gateway's original speed policy.
    const serviceTier = options.purpose === undefined && speed !== undefined ? SERVICE_TIERS[speed] : undefined
    return this.#provider.stream(model, context as unknown as Context, {
      apiKey: this.#wireApiKey(),
      signal,
      maxRetries: this.#maxRetries,
      timeoutMs: this.#timeoutMs,
      temperature: options.temperature,
      maxTokens: options.maxTokens ?? requestDefaultMaxTokens(model.contextWindow, model.maxTokens),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      // Both serializers expose the final payload here. Chat Completions does
      // not handle pi-ai's serviceTier option or its gateway-specific values.
      ...(serviceTier === undefined ? {} : {
        onPayload: (payload: object) => ({ ...payload, service_tier: serviceTier }),
      }),
      headers: {
        'user-agent': DSH_USER_AGENT,
        // The session id rides the same header Magpie's `/v1/magpie/route`
        // reads (`x-session-id`, one of its recognized session headers): with
        // it the gateway tags each request's routing with the DSH session, so
        // the composer's routing popover can show this session's latest route.
        // Official dsh-llm adapters do the same (`x-deepseek-harness-session-id`,
        // which Magpie also reads; the generic name keeps third-party gateways
        // out of DSH's private namespace).
        ...(sessionId !== undefined ? { 'x-session-id': sessionId } : {}),
        // DSH marks compaction requests with a header, not its prompt
        // (`dshCompacts` in magpie): "only the mark says so". The official
        // adapters send it when `purpose` is compaction.
        ...(options.purpose === 'compaction' ? { 'x-deepseek-harness-compact': '1' } : {}),
      },
    })
  }

  /** Expose the live catalog snapshot for diagnostics. */
  catalogStatus(): { total: number; exposed: number } {
    const list = this.#catalog.list()
    return { total: list.length, exposed: list.length }
  }

  decisionFor(model: string): { allowed: boolean; source: string } {
    const decision = this.#catalog.decision(model)
    return { allowed: decision.allowed, source: decision.source }
  }
}

/** Build the adapter over a live catalog. */
export function createMagpieAdapter(catalog: ModelCatalog): MagpieAdapter {
  return new MagpieAdapter(catalog)
}
