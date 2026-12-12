import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// --import also runs in the parent test runner. Leave its cwd alone for discovery.
if (process.env.NODE_TEST_CONTEXT || process.argv[1]?.endsWith('.test.ts')) {
  const cwd = process.cwd()
  const root = mkdtempSync(join(resolve(tmpdir()), 'magpie-test-'))
  process.once('exit', () => {
    process.chdir(cwd)
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const keep = new Set(['PATH', 'SystemRoot', 'NODE_TEST_CONTEXT', 'MAGPIE_TEST_DSH_INSTALL_DIR'])
  for (const key of Object.keys(process.env)) {
    if (!keep.has(key)) delete process.env[key]
  }
  for (const name of ['home', 'dsh', 'agents', 'tmp', 'cwd']) mkdirSync(join(root, name))
  Object.assign(process.env, {
    HOME: join(root, 'home'), USERPROFILE: join(root, 'home'),
    DSH_HOME: join(root, 'dsh'), DSH_AGENTS_HOME: join(root, 'agents'),
    TMPDIR: join(root, 'tmp'), TMP: join(root, 'tmp'), TEMP: join(root, 'tmp'),
    GIT_CONFIG_NOSYSTEM: '1', NO_PROXY: '*',
  })
  process.chdir(join(root, 'cwd'))
}
