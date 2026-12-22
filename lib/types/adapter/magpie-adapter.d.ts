import { ModelCatalog, type EndpointApi } from './catalog.ts';
import { type HarnessChunk, type PiEvent } from './events.ts';
import { type AttachmentStore, type HarnessGenerateOptions, type ImageAttachmentRef } from './messages.ts';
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
    stream(model: unknown, context: unknown, options: unknown): AsyncIterable<PiEvent>;
    streamSimple(model: unknown, context: unknown, options: unknown): AsyncIterable<PiEvent>;
}
/** Live endpoint read per request so the settings page applies without restart. */
export interface RuntimeEndpoint {
    /** Versioned API root, e.g. `http://127.0.0.1:3425/v1` (no trailing slash). */
    baseUrl(): string;
    /** Bearer key sent to the gateway. */
    apiKey(): string;
}
export declare const PROVIDER_ID = "dsh-magpie-connect";
/** Default picker label for the default route id. */
export declare const DEFAULT_DISPLAY_NAME = "Magpie";
export interface MagpieModelInfo {
    id: string;
    name: string;
    contextWindow: number;
    maxTokens: number;
}
export interface CatalogLike {
    list(): string[];
    decision(model: string): {
        allowed: boolean;
        source: string;
        known: boolean;
    };
    getEntry?(model: string): {
        nativeEndpoints: string[];
        prefers?: string;
        displayName?: string;
    } | undefined;
    /**
     * The wire every request for one model rides, as the catalog decides it
     * from `native_endpoints` and `magpie_prefers`. Optional: without it the
     * adapter applies {@link modelApiForEntry} to the entry itself.
     */
    apiFor?(model: string): EndpointApi;
    reasoningFor?(model: string): {
        efforts: Array<{
            id: string;
            name: string;
            description?: string;
        }>;
        defaultEffort: string;
    } | undefined;
    thinks?(model: string): boolean;
    supportsImage?(model: string): boolean;
    supportsEffort?(model: string, effort: string): boolean;
    requiresResponsesApi?(model: string): boolean;
    contextWindowFor?(model: string): number;
    maxTokensFor?(model: string): number;
}
interface SessionControls {
    speed?: 'standard' | 'fast' | 'ultrafast';
    contextWindow?: number;
    canDispatch?: () => boolean;
}
export interface MagpieAdapterOptions {
    magpieBaseUrl?: string;
    baseUrl?: string;
    providerOverride?: unknown;
    /** Route id registered into DSH (model `provider` field + pi-ai provider tag). */
    providerId?: string;
    /** Display name reported via providerInfo (model picker grouping label). */
    displayName?: string;
    /** Gateway credential (the gateway needs none). */
    apiKey?: string;
    /** Live endpoint read per request, with the static endpoint as fallback. */
    runtime?: RuntimeEndpoint;
    /** Connection-setup retries for 429/5xx (default 2). */
    maxRetries?: number;
    /** Overall SDK request cap in ms (default 300000). */
    timeoutMs?: number;
    /** Stall watchdog: max wait for the first upstream event in ms (default 90000; <=0 disables). */
    firstEventTimeoutMs?: number;
    /** Stall watchdog: max silence between upstream events in ms (default 60000; <=0 disables). */
    idleTimeoutMs?: number;
    /** Harness attachment service for image bytes. */
    resolveAttachments?: () => AttachmentStore | undefined;
    /** The Host initiator supplies session identity during model resolution and call preparation. */
    resolveInitiatorSessionId?: () => string | undefined;
    /** Missing controls preserve the catalog limits or the gateway's speed default. */
    resolveSessionControls?: (provider: string, model: string, sessionId: string | undefined, signal: AbortSignal | undefined, phase: 'model' | 'prepare' | 'stream') => SessionControls;
    /** Optional reasoning-effort filter for this exact route. */
    resolveAllowedEfforts?: (provider: string, model: string) => readonly string[] | undefined;
    /** An existing explicit selection may stay valid for its initiating Agent. */
    resolveInitiatorReasoningEffort?: (provider: string, model: string) => string | undefined;
}
/** Connection-setup retries (429/5xx with backoff, interruptible by abort). */
export declare const DEFAULT_MAX_RETRIES = 2;
/** Overall SDK request cap (replaces the OpenAI SDK 10 min default). */
export declare const DEFAULT_TIMEOUT_MS = 300000;
/** Max wait for the first upstream event (queueing happens here). */
export declare const DEFAULT_FIRST_EVENT_TIMEOUT_MS = 90000;
/** Max silence between upstream events once streaming. */
export declare const DEFAULT_IDLE_TIMEOUT_MS = 60000;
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
export declare function planReasoningEffort(requested: unknown, model: string, catalog: Pick<CatalogLike, 'thinks' | 'supportsEffort' | 'reasoningFor'>, allowedEffectiveEfforts?: readonly string[]): string | undefined;
export declare class MagpieAdapter {
    #private;
    constructor(catalog: CatalogLike, options?: MagpieAdapterOptions);
    providerInfo(provider: string): {
        id: string;
        name: string;
    };
    /**
     * dsh-llm calls this unconditionally at registration.
     * undefined = the host default retry policy.
     */
    providerRetryPolicy(_provider: string): undefined;
    /**
     * Per-route visual-token pricing for the token meter (`/compact` calls
     * this unconditionally via `ctx.llm.imageRequestPricing`). The gateway
     * charges no separate visual tokens (pi-ai cost is 0), so like the host
     * base-class default we declare no per-route pricing.
     */
    imageRequestPricing(_provider: string, _model: string): undefined;
    imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): {
        width: number;
        height: number;
        maxBytes: number;
        maxImageBytes: number;
        imageTargetBytes: number;
    };
    /** Check just the submitted images, without opening a gateway request or touching session controls. */
    assertImageBatch(provider: string, model: string, refs: readonly ImageAttachmentRef[], signal: AbortSignal): Promise<void>;
    /** Advisory catalog for the DSH model picker (deduped; dsh-llm rejects duplicates). */
    listModels(provider: string): Array<{
        provider: string;
        id: string;
        name: string;
        inputModalities: string[];
    }>;
    resolveModel(provider: string, model: string, signal?: AbortSignal): {
        provider: string;
        id: string;
        name: string;
        inputModalities: string[];
        context: {
            contextWindow: number;
        };
        defaultMaxTokens: number;
        reasoning?: {
            efforts: ReadonlyArray<{
                id: string;
                name: string;
                description?: string;
            }>;
            defaultEffort?: string;
        };
    };
    prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<{
        model: ReturnType<MagpieAdapter['resolveModel']>;
        stream: (options: HarnessGenerateOptions) => AsyncGenerator<HarnessChunk>;
    }>;
    stream(options: HarnessGenerateOptions): AsyncGenerator<HarnessChunk>;
    /** Expose the live catalog snapshot for diagnostics. */
    catalogStatus(): {
        total: number;
        exposed: number;
    };
    decisionFor(model: string): {
        allowed: boolean;
        source: string;
    };
}
/** Build the adapter over a live catalog. */
export declare function createMagpieAdapter(catalog: ModelCatalog): MagpieAdapter;
export {};
