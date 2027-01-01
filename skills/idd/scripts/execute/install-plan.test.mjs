import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkInstallReadinessSync, loadInstallPlan, runInstallPlanSync } from './install-plan.mjs'

test('loadInstallPlan: 无配置时自动发现跨栈组件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-plan-detect-'))
  try {
    mkdirSync(join(dir, 'web')); mkdirSync(join(dir, 'api'))
    writeFileSync(join(dir, 'web', 'package.json'), '{}')
    writeFileSync(join(dir, 'api', 'pyproject.toml'), '[project]\nname="x"\n')
    writeFileSync(join(dir, 'api', 'uv.lock'), '')
    const plan = loadInstallPlan(dir, {})
    assert.deepEqual(plan.components.map((c) => c.name).sort(), ['api', 'web'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('runInstallPlanSync: 按组件 cwd 执行安装命令', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-plan-run-'))
  try {
    mkdirSync(join(dir, 'web')); mkdirSync(join(dir, 'api'))
    const calls = []
    const plan = { root: dir, components: [
      { name: 'web', path: 'web', tool: 'pnpm', install: ['pnpm', 'install', '--frozen-lockfile'] },
      { name: 'api', path: 'api', tool: 'uv', install: ['uv', 'sync', '--frozen'] },
    ] }
    const result = runInstallPlanSync(plan, { cwd: dir, slotBase: join(dir, 'slots'), runCmd: (file, args, opts) => { calls.push({ file, args, cwd: opts.cwd }); return { ok: true, stdout: '', stderr: '' } } })
    assert.equal(result.ok, true)
    assert.deepEqual(calls.map((c) => c.cwd), [join(dir, 'web'), join(dir, 'api')])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('checkInstallReadinessSync: 每组件使用自己的 ready 命令', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-plan-ready-'))
  try {
    mkdirSync(join(dir, 'web')); mkdirSync(join(dir, 'api'))
    const calls = []
    const plan = { root: dir, components: [
      { name: 'web', path: 'web', ready: ['node', '-e', 'check-web'] },
      { name: 'api', path: 'api', ready: ['uv', 'run', 'python', '-c', 'import sys'] },
    ] }
    const result = checkInstallReadinessSync(plan, { cwd: dir, runCmd: (file, args, opts) => { calls.push({ file, args, cwd: opts.cwd }); return { ok: true, stdout: '', stderr: '' } } })
    assert.equal(result.ok, true)
    assert.deepEqual(calls.map((c) => c.cwd), [join(dir, 'web'), join(dir, 'api')])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('runInstallPlanSync: 任一组件失败即整体失败并保留原因', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-plan-fail-'))
  try {
    const plan = { root: dir, components: [{ name: 'api', path: '.', tool: 'uv', install: ['uv', 'sync', '--frozen'] }] }
    const result = runInstallPlanSync(plan, { cwd: dir, slotBase: join(dir, 'slots'), runCmd: () => ({ ok: false, status: 1, stdout: '', stderr: 'boom' }) })
    assert.equal(result.ok, false)
    assert.match(result.results[0].stderr, /boom/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
