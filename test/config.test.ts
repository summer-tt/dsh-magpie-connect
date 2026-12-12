import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig, defaults } from '../src/config.ts'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { legacyDataDir, resolveDshHome } from '../src/homeDir.ts'

test('Home follows Core precedence and expands only current-user tilde prefixes', () => {
  for (const [path, expected] of [
    ['~', homedir()], ['~/', homedir()], ['~\\', homedir()],
    ['~/data', join(homedir(), 'data')], ['~\\data', join(homedir(), 'data')],
    ['~//data', join(homedir(), 'data')], ['~other/data', resolve('~other/data')],
    ['relative', resolve('relative')], [' spaces ', resolve(' spaces ')],
  ] as const) {
    assert.equal(resolveDshHome(path, { DSH_HOME: 'ignored' }), expected)
    assert.equal(resolveDshHome(undefined, { DSH_HOME: path }), expected)
  }
  assert.equal(resolveDshHome('', { DSH_HOME: 'ignored' }), process.cwd())
  assert.equal(resolveDshHome(undefined, { DSH_HOME: '  ' }), join(homedir(), '.dsh'))
  assert.equal(resolveDshHome(undefined, {}), join(homedir(), '.dsh'))
})

test('resolveConfig fills defaults and keeps overrides', () => {
  const base = resolveConfig()
  assert.equal(base.providerId, defaults.providerId)
  assert.equal(base.displayName, 'Magpie')
  // The address ships with the conventional local gateway so a first run has
  // somewhere to point; the key stays empty, and `isConfigured` still gates on
  // both, so the picker is not usable until the user saves one.
  assert.equal(base.baseUrl, 'http://127.0.0.1:3425/v1')
  assert.equal(base.apiKey, '')
  assert.equal(base.refreshSeconds, 300)
  assert.equal(base.maxRetries, 2)
  assert.equal(base.timeoutMs, 300_000)
  assert.equal(base.firstEventTimeoutMs, 90_000)
  assert.equal(base.idleTimeoutMs, 60_000)
  assert.equal(base.searchMode, 'mcp')
  assert.equal(base.searchModel, '')
  assert.equal(base.searchMaxUses, 5)
  assert.equal(base.searchTimeoutMs, 120_000)
  const custom = resolveConfig({
    providerId: 'x',
    refreshSeconds: 60,
    searchMode: 'model',
    searchModel: '  codex/gpt-5.4-mini  ',
    searchMaxUses: 3,
    searchTimeoutMs: 45_000,
  })
  assert.equal(custom.providerId, 'x')
  assert.equal(custom.displayName, 'x')
  assert.equal(custom.refreshSeconds, 60)
  assert.equal(custom.searchMode, 'model')
  assert.equal(custom.searchModel, 'codex/gpt-5.4-mini')
  assert.equal(custom.searchMaxUses, 3)
  assert.equal(custom.searchTimeoutMs, 45_000)
})

test('timeout/retry/watchdog knobs are configurable', () => {
  const custom = resolveConfig({ maxRetries: 0, timeoutMs: 1000, firstEventTimeoutMs: 0, idleTimeoutMs: 5000 })
  assert.equal(custom.maxRetries, 0)
  assert.equal(custom.timeoutMs, 1000)
  assert.equal(custom.firstEventTimeoutMs, 0)
  assert.equal(custom.idleTimeoutMs, 5000)
})

test('displayName overrides the picker label without touching the route id', () => {
  const renamed = resolveConfig({ displayName: 'LAN Models' })
  assert.equal(renamed.providerId, defaults.providerId)
  assert.equal(renamed.displayName, 'LAN Models')
})

test('baseUrl/apiKey point at the LAN gateway by default and accept overrides', () => {
  const custom = resolveConfig({ baseUrl: 'http://192.168.1.10:8080/', apiKey: 'secret' })
  assert.equal(custom.baseUrl, 'http://192.168.1.10:8080/')
  assert.equal(custom.apiKey, 'secret')
})

test('dataDir defaults under the Harness home storages dir and accepts overrides', () => {
  const base = resolveConfig()
  assert.match(base.dataDir, /[\\/]storages[\\/]magpie-connect$/)
  assert.equal(resolveConfig({ dataDir: '/tmp/x' }).dataDir, '/tmp/x')
})

test('dataDir honours DSH_HOME and legacyDataDir stays homedir-based', () => {
  const saved = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = '~\\custom'
    assert.equal(resolveConfig().dataDir, join(homedir(), 'custom', 'storages', 'magpie-connect'))
    assert.equal(legacyDataDir(), join(homedir(), '.dsh-magpie-connect'))
    process.env.DSH_HOME = '   '
    assert.equal(resolveConfig().dataDir, join(homedir(), '.dsh', 'storages', 'magpie-connect'))
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
  }
})
