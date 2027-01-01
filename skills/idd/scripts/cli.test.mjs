import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'idd.mjs')
const run = (args, cwd) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', timeout: 60_000 })

test('idd --help: 单一入口列出阶段命令', () => {
  const r = run(['--help'], process.cwd())
  assert.equal(r.status, 0)
  assert.match(r.stdout, /idd config init/)
  assert.match(r.stdout, /idd claim/)
  assert.match(r.stdout, /idd verify/)
})

test('idd config init: 自动发现跨栈组件并写入薄配置', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-cli-config-'))
  try {
    mkdirSync(join(dir, 'web')); mkdirSync(join(dir, 'api'))
    writeFileSync(join(dir, 'web', 'package.json'), '{}')
    writeFileSync(join(dir, 'api', 'pyproject.toml'), '[project]\nname="x"\n')
    writeFileSync(join(dir, 'api', 'uv.lock'), '')
    const r = run(['config', 'init'], dir)
    assert.equal(r.status, 0, r.stderr)
    const path = join(dir, '.agents', 'idd.json')
    assert.ok(existsSync(path))
    const config = JSON.parse(readFileSync(path, 'utf8'))
    assert.deepEqual(config.components.map((c) => c.name).sort(), ['api', 'web'])
    assert.equal(config.version, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('idd config init --force: 可修复损坏的 JSON 配置', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-cli-force-'))
  try {
    mkdirSync(join(dir, '.agents'))
    writeFileSync(join(dir, '.agents', 'idd.json'), '{broken')
    const r = run(['config', 'init', '--force'], dir)
    assert.equal(r.status, 0, r.stderr)
    assert.doesNotThrow(() => JSON.parse(readFileSync(join(dir, '.agents', 'idd.json'), 'utf8')))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('idd config show: 输出解析后的项目配置', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-cli-show-'))
  try {
    mkdirSync(join(dir, '.agents'))
    writeFileSync(join(dir, '.agents', 'idd.json'), JSON.stringify({ version: 1, components: [], verify: ['node --test'], runtime: { maxParallel: 2 } }))
    const r = run(['config', 'show'], dir)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /"source": "file"/)
    assert.match(r.stdout, /"maxParallel": 2/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
