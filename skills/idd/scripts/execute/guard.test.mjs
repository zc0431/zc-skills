// guard.mjs 红灯输出判定的纯函数单测（node --test，零依赖）。
// 运行：root `pnpm test`（已接线 .agents/skills/**/*.test.mjs）或
//      node --test .agents/skills/idd/scripts/execute/guard.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isRedOutput, resolveConfiguredVerify, runVerifyAttempts, runVerifyCommands, svelteConfigDirs, parseTddRedArgs, verifyOkLine, verifyFailLine } from './guard.mjs'
const HOST_PKG = existsSync(new URL('../../../../../../package.json', import.meta.url))


test('runVerifyAttempts: 全绿返回 ok=true 且零失败记录', () => {
  const calls = []
  const res = runVerifyAttempts((file, args) => {
    calls.push(args[0])
    return { ok: true, status: 0, stdout: '', stderr: '' }
  })
  assert.equal(res.ok, true)
  assert.equal(res.failures.length, 0)
  assert.deepEqual(calls, ['typecheck', 'lint', 'build', 'test'])
})

test('runVerifyAttempts: 失败任务短路且记录任务名与 stderr 尾部摘要', () => {
  const res = runVerifyAttempts((file, args) => {
    if (args[0] === 'lint') return { ok: false, status: 1, stdout: '', stderr: 'line1\nline2\nsrc/a.ts: error E123\n' }
    if (args[0] === 'typecheck') return { ok: true, status: 0, stdout: '', stderr: '' }
    throw new Error(`不应执行到 ${args[0]}——every 短路语义被破坏`)
  }, { attempts: 2 })
  assert.equal(res.ok, false)
  assert.equal(res.failures.length, 2) // 两次尝试各记一条
  for (const f of res.failures) {
    assert.equal(f.task, 'lint')
    assert.match(f.tail, /E123/)
  }
})

// #720 回归：三次尝试耗尽必须返回 ok=false（main 据此 process.exit(1)，退出码不许丢失）
test('runVerifyAttempts: 3 次耗尽后 ok=false，非零退出语义由调用方保证', () => {
  let n = 0
  const res = runVerifyAttempts(() => (++n, { ok: false, status: 1, stdout: '', stderr: `boom-${n}` }))
  assert.equal(res.ok, false)
  assert.equal(n, 3)
  assert.equal(res.failures[res.failures.length - 1].tail, 'boom-3')
})

// #1374 回归：bootstrap 曾用未导入的 resolve，运行时 ReferenceError 且 fail-open 放行——
// 全新 SvelteKit worktree 的 verify-loop 必红（.svelte-kit 缺生成物）。执行本函数即走 resolve
// 路径，漏 import 立即 ReferenceError 红；同时锁定去重/空行过滤语义。
test('svelteConfigDirs: ls-files 输出解析为去重目录，resolve 已正确导入（#1374）', () => {
  const base = mkdtempSync(join(tmpdir(), 'idd-guard-'))
  try {
    assert.deepEqual(
      svelteConfigDirs(['frontend/svelte.config.js', 'apps/admin/svelte.config.js', 'frontend/svelte.config.js', ''], base),
      [join(base, 'frontend'), join(base, 'apps/admin')],
    )
    assert.deepEqual(svelteConfigDirs([], base), [])
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('isRedOutput: vitest 汇总「N failed」红灯', () => {
  assert.equal(isRedOutput('Test Files  1 failed (1)\n Tests  3 failed | 5 passed (8)'), true)
})

test('isRedOutput: node:test TAP 汇总「# fail N」红灯', () => {
  assert.equal(isRedOutput('TAP version 13\n# tests 4\n# pass 3\n# fail 1\n'), true)
})

test('isRedOutput: node:test TAP「not ok」行红灯', () => {
  assert.equal(isRedOutput('ok 1 - passing\nnot ok 2 - failing\n'), true)
})

test('isRedOutput: node:test spec「✖ / ℹ fail N」红灯', () => {
  assert.equal(isRedOutput('✔ passing (1ms)\n✖ failing (1ms)\nℹ fail 2\n'), true)
})

test('isRedOutput: 全绿输出不误报（# fail 0 / 0 failed / ok / ✔）', () => {
  assert.equal(isRedOutput('ok 1 - a\n# fail 0\n# pass 7\n'), false)
  assert.equal(isRedOutput('Tests  0 failed | 7 passed\n✔ all green\n'), false)
})

test('isRedOutput: 绿色测试名含「not ok」字样不误报（行首锚定）', () => {
  assert.equal(isRedOutput('ok 3 - handles not-ok input\n# fail 0\n'), false)
})

test('接线: root package.json test 脚本已包含 .agents 脚本测试 glob', { skip: !HOST_PKG && '宿主 monorepo 上下文缺失' }, () => {
  const pkg = JSON.parse(readFileSync(new URL('../../../../../../package.json', import.meta.url), 'utf8'))
  assert.match(pkg.scripts.test, /\.agents\/skills\/\*\*\/\*\.test\.mjs/)
})

test('isRedOutput: #905 stderr 红灯（vitest FAIL 走 stderr 场景的合并输入）', () => {
  const stdout = 'Tasks: 2 successful, 2 total\nCached: 0\n'
  const stderr = ' FAIL  test/security-headers-cors.test.ts\n Test Files  1 failed (1)\n'
  assert.equal(isRedOutput(stdout + '\n' + stderr), true)
})

// ---- tdd-red 命令解析（红灯命令由 LLM 按技术栈传入，门禁不绑定单一栈；
// 2026-10-07 Action-GO #4112 实录：后端 run 的 pytest 红灯被默认 pnpm test 漏判）----

test('parseTddRedArgs: 空尾参数 → null（回落默认 pnpm test 并告警迁移）', () => {
  assert.equal(parseTddRedArgs([]), null)
  assert.equal(parseTddRedArgs(undefined), null)
  assert.equal(parseTddRedArgs(['--']), null)
})

test('parseTddRedArgs: 剥离前导 --，flag 原样透传（-q 不被当作 guard 自有选项）', () => {
  assert.deepEqual(parseTddRedArgs(['--', 'pytest', '-q', 'tests/test_x.py']), ['pytest', '-q', 'tests/test_x.py'])
  assert.deepEqual(parseTddRedArgs(['--', 'pnpm', 'test']), ['pnpm', 'test'])
})

test('parseTddRedArgs: 无 -- 前缀亦可；空串过滤', () => {
  assert.deepEqual(parseTddRedArgs(['pytest', '-q']), ['pytest', '-q'])
  assert.deepEqual(parseTddRedArgs(['pytest', '', '-q']), ['pytest', '-q'])
})

// #1075：verify-loop 必须绕过 turbo 本地缓存（CI fresh runner 无缓存必真跑 vue-tsc；
// 本地缓存 replay 会把该红的 build 判绿——红灯推迟到 commit 的 pre-commit 才爆）。
// 机制：spawnOpts.env 注入 TURBO_FORCE=true（turbo --force 的 env 形态，不污染根 script 调用形态）。
test('runVerifyAttempts: spawnOpts.env 透传到每个任务（TURBO_FORCE 对齐 CI 无缓存语义）', () => {
  const seen = []
  const res = runVerifyAttempts((file, args, opts) => {
    seen.push(opts)
    return { ok: true, status: 0, stdout: '', stderr: '' }
  }, { spawnOpts: { env: { TURBO_FORCE: 'true', PATH: 'x' } } })
  assert.equal(res.ok, true)
  assert.equal(seen.length, 4)
  for (const o of seen) {
    assert.equal(o.env.TURBO_FORCE, 'true')
    assert.equal(o.allowFail, true)
  }
})

test('runVerifyAttempts: 缺省不注入 spawnOpts（既有调用与测试形态不变）', () => {
  const seen = []
  runVerifyAttempts((file, args, opts) => {
    seen.push(opts)
    return { ok: true, status: 0, stdout: '', stderr: '' }
  })
  for (const o of seen) assert.equal(o.env, undefined)
})

// ---- depsInstalled 依赖在位断言（#1272：依赖未装时 pnpm 门禁出「turbo 不是命令」级误导红）----

test('depsInstalled: node_modules 目录缺失 → false（显式拦截依赖未装，不烧重试）', async () => {
  const { depsInstalled } = await import('./guard.mjs')
  const empty = mkdtempSync(join(tmpdir(), 'guard-deps-'))
  try {
    assert.equal(depsInstalled(empty), false)
    mkdirSync(join(empty, 'node_modules'))
    assert.equal(depsInstalled(empty), true)
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
})

// #44/#48：verify-loop 的可观测性——agent 曾把「三轮全红 + markVerifyRed」误判成绿
// （guard 失败路径只写 $LOG，stdout/stderr 全静默，调用侧只剩不可靠的 rc）。
// runVerifyAttempts 须回报第几次尝试成功；成功/失败都要有面向调用方的输出行。
test('runVerifyAttempts: 全绿回报 attempts=1（第 1 次即绿）', () => {
  const res = runVerifyAttempts(() => ({ ok: true, status: 0, stdout: '', stderr: '' }))
  assert.equal(res.ok, true)
  assert.equal(res.attempts, 1, '须回报成功所用尝试次数——成功日志条目与「没跑」可区分')
})

test('runVerifyAttempts: 第 2 次才绿回报 attempts=2', () => {
  let n = 0
  const res = runVerifyAttempts(() => (++n === 1 ? { ok: false, status: 1, stdout: '', stderr: 'flake' } : { ok: true, status: 0, stdout: '', stderr: '' }), { attempts: 3 })
  assert.equal(res.ok, true)
  assert.equal(res.attempts, 2, '重试转绿须记真实次数')
})

test('verifyOkLine: 含 attempt 数与任务表（#48 成功条目内容契约）', () => {
  const line = verifyOkLine(2, ['typecheck', 'lint', 'build', 'test'])
  assert.match(line, /verify-loop ok/)
  assert.match(line, /attempt 2/)
  assert.match(line, /typecheck/)
})

test('verifyFailLine: 含失败任务、错误尾、sidecar 路径（#44 stderr 摘要内容契约）', () => {
  const line = verifyFailLine([
    { task: 'typecheck', tail: 'TS1234: boom', sidecar: '/logs/verify-typecheck-3.log' },
    { task: 'typecheck', tail: 'TS1234: boom', sidecar: '/logs/verify-typecheck-3.log' }
  ])
  assert.match(line, /typecheck/)
  assert.match(line, /TS1234/)
  assert.match(line, /verify-typecheck-3\.log/)
  assert.match(line, /RED/, '摘要须含显著 RED 标志——扫日志的人话一眼定位')
})

test('resolveConfiguredVerify: 读取项目级与组件级验证命令', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-config-'))
  try {
    mkdirSync(join(dir, '.agents'))
    writeFileSync(join(dir, '.agents', 'idd.json'), JSON.stringify({
      version: 1,
      components: [{ name: 'api', path: 'api', install: 'uv sync --frozen', ready: "uv run python -c 'import sys'", verify: ['uv run pytest'] }],
      verify: ['node --test scripts/*.test.mjs'],
      runtime: {},
    }))
    const resolved = resolveConfiguredVerify(dir, {})
    assert.equal(resolved.configured, true)
    assert.deepEqual(resolved.commands, [
      { command: ['node', '--test', 'scripts/*.test.mjs'], cwd: dir },
      { command: ['uv', 'run', 'pytest'], cwd: join(dir, 'api') },
    ])
    writeFileSync(join(dir, '.agents', 'idd.json'), JSON.stringify({ version: 1, components: [], verify: [], runtime: {} }))
    assert.equal(resolveConfiguredVerify(dir, {}).configured, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('runVerifyCommands: 配置命令按组件 cwd 执行且失败可重试', () => {
  const calls = []
  let fail = true
  const result = runVerifyCommands((file, args, opts) => {
    calls.push({ command: [file, ...args], cwd: opts.cwd })
    if (fail) { fail = false; return { ok: false, status: 1, stdout: '', stderr: 'first failure' } }
    return { ok: true, status: 0, stdout: '', stderr: '' }
  }, [
    { command: ['uv', 'run', 'pytest'], cwd: '/repo/api' },
    { command: ['node', '--test', 'scripts/*.test.mjs'], cwd: '/repo' },
  ], { attempts: 2 })
  assert.equal(result.ok, true)
  assert.equal(result.attempts, 2)
  assert.deepEqual(calls[0], { command: ['uv', 'run', 'pytest'], cwd: '/repo/api' })
})
