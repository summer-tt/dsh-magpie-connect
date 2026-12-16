import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { MagpieAdapter } from '../src/adapter/magpie-adapter.ts'
import { requestImageTarget, toPiContextWithImages, type AttachmentStore, type ImageAttachmentRef } from '../src/adapter/messages.ts'

const provider = 'custom-magpie'
const catalog = {
  list: () => ['vision', 'text'],
  decision: () => ({ known: true, allowed: true, source: 'fixture' }),
  supportsImage: (model: string) => model === 'vision',
}
const ref = { attachmentId: 'fixture', width: 4096, height: 2160, mediaType: 'image/png', bytes: 4 * 1024 * 1024 }
const signal = new AbortController().signal

function adapter(store?: AttachmentStore) {
  return new MagpieAdapter(catalog, {
    providerId: provider,
    providerOverride: { stream: () => assert.fail('preflight must never contact the gateway') },
    resolveSessionControls: () => assert.fail('preflight must not read sender session controls'),
    resolveAttachments: () => store,
  })
}

function encoded(bytes: number) {
  return { data: new Uint8Array(bytes), mediaType: 'image/jpeg', bytes, width: 2820, height: 1487 }
}

test('empty batches need no services and unsupported or unknown image routes fail closed', async () => {
  const target = adapter()
  await target.assertImageBatch(provider, 'text', [], signal)
  for (const model of ['text', 'unknown']) {
    await assert.rejects(target.assertImageBatch(provider, model, [ref], signal), { code: 'IMAGE_BATCH_UNSUPPORTED' })
  }
  await assert.rejects(target.assertImageBatch('other', 'vision', [ref], signal), { code: 'IMAGE_BATCH_UNSUPPORTED' })
  await assert.rejects(target.assertImageBatch(provider, 'vision', [ref], signal), /attachment service/)
  await assert.rejects(adapter({ async readImageRequest() { throw new Error('missing image') } })
    .assertImageBatch(provider, 'vision', [ref], signal), /missing image/)
})

test('preflight applies the request encoder to unique images and counts padded base64 per occurrence', async () => {
  let reads = 0
  let size = 3 * 1024 * 1024 / 4
  const target = adapter({ async readImageRequest(image, options, received) {
    reads++
    assert.equal(received, signal)
    assert.equal(image, ref)
    assert.deepEqual(options, target.imageRequestTarget(provider, 'vision', ref))
    assert.deepEqual(options, { width: 2820, height: 1487, maxBytes: 1048576, maxImageBytes: 1048576, imageTargetBytes: 1048576 })
    return encoded(size)
  } })
  const check = (count: number) => target.assertImageBatch(provider, 'vision', Array(count).fill(ref), signal)
  await assert.rejects(check(51), { code: 'IMAGE_BATCH_LIMIT_EXCEEDED' })
  assert.equal(reads, 0)
  await check(20) // Exactly 20 MiB of base64, despite much larger original references.
  assert.equal(reads, 1)
  size++
  await assert.rejects(check(20), { code: 'IMAGE_BATCH_LIMIT_EXCEEDED', message: /20971600 base64 bytes/ })
  assert.equal(reads, 2)
  size = 1
  await check(50)
  size = 1048577
  await assert.rejects(check(1), { code: 'IMAGE_BATCH_LIMIT_EXCEEDED' })
})

test('preflight rejects a malformed encoded length and preserves cancellation before and during reads', async () => {
  const malformed = adapter({ async readImageRequest() { return { ...encoded(4), bytes: 3 } } })
  await assert.rejects(malformed.assertImageBatch(provider, 'vision', [ref], signal), /cannot verify/)
  const controller = new AbortController()
  const reason = new Error('cancel')
  const target = adapter({ async readImageRequest() { controller.abort(reason); return encoded(10) } })
  await assert.rejects(target.assertImageBatch(provider, 'vision', [ref], controller.signal), error => error === reason)
  await assert.rejects(target.assertImageBatch(provider, 'text', [], controller.signal), error => error === reason)
})

test('real DSH attachment storage accepts the same target for preflight and serialized requests', async t => {
  const install = process.env.MAGPIE_TEST_DSH_INSTALL_DIR
  if (!install) return t.skip('Set MAGPIE_TEST_DSH_INSTALL_DIR to run the attachment service integration')
  const require = createRequire(join(install, 'package.json'))
  const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href)
  const backend = require.resolve('@deepseek-ai/dsh-attachment-local')
  const { LocalAttachmentStore } = await import(pathToFileURL(backend).href)
  const sharp = createRequire(backend)('sharp')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const store = new LocalAttachmentStore(ctx, { dshHome: process.env.DSH_HOME, normalizedImageMaxPixels: 10000000 })
  const images: ImageAttachmentRef[] = []
  for (const [width, height] of [[64, 32], [4096, 2160]]) {
    const data = await sharp({ create: { width, height, channels: 3, background: 'blue' } }).png().toBuffer()
    images.push(await store.saveImage({ data, mediaType: 'image/png' }))
  }
  await adapter(store).assertImageBatch(provider, 'vision', images, signal)
  const result = await toPiContextWithImages({ provider, model: 'vision', signal,
    messages: [{ role: 'user', content: images.map(attachment => ({ type: 'image', attachment })) }],
  }, store)
  const content = result.messages[0]?.content
  assert.ok(Array.isArray(content))
  const blocks = content.filter(block => block.type === 'image')
  assert.equal(blocks.length, 2)
  for (const [index, block] of blocks.entries()) {
    assert.equal(block.type, 'image')
    const image = images[index]!
    const expected = requestImageTarget(image)
    const bytes = Buffer.from(block.data, 'base64')
    assert.ok(bytes.byteLength <= expected.maxImageBytes)
    const metadata = await sharp(bytes).metadata()
    assert.deepEqual([metadata.width, metadata.height], index === 0 ? [64, 32] : [2820, 1487])
  }
})
