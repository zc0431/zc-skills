// install-bg exit-code and component readiness regressions.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS = dirname(fileURLToPath(import.meta.url))
const runInstall = (dir, sidecar, env = {}) => spawnSync(
  process.execPath,
  [join(SCRIPTS, 'install-bg.mjs'), dir, sidecar, join(dir, 'slots')],
  { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 60_000 },
)

test('install-bg：Node 命令成功且 node_modules 落盘 → exit 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ib-node-ok-'))
  const sidecar = join(dir, 'install.log')
  try {
    mkdirSync(join(dir, 'node_modules'))
    const r = runInstall(dir, sidecar, { IDD_INSTALL_CMD: 'node -e process.exit(0)' })
    assert.equal(r.status, 0, `stderr=${r.stderr}`)
    assert.match(readFileSync(sidecar, 'utf8'), /\[done\] rc=0/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('install-bg：Node 命令假成功但 node_modules 未落盘 → exit 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ib-node-bad-'))
  const sidecar = join(dir, 'install.log')
  try {
    const r = runInstall(dir, sidecar, { IDD_INSTALL_CMD: 'node -e process.exit(0)' })
    assert.equal(r.status, 1)
    assert.match(readFileSync(sidecar, 'utf8'), /install sanity 失败/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('install-bg：Python 组件按自己的 ready 验证，不要求 node_modules', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ib-python-ok-'))
  const sidecar = join(dir, 'install.log')
  try {
    mkdirSync(join(dir, '.agents'))
    writeFileSync(join(dir, '.agents', 'idd.json'), JSON.stringify({
      version: 1,
      components: [{
        name: 'api', path: '.', tool: 'python',
        install: ['python', '-c', 'pass'],
        ready: ['python', '-c', 'import sys'],
        verify: [],
      }],
      verify: [], runtime: {},
    }))
    const r = runInstall(dir, sidecar)
    assert.equal(r.status, 0, `stderr=${r.stderr}`)
    assert.match(readFileSync(sidecar, 'utf8'), /\[done\] rc=0/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
