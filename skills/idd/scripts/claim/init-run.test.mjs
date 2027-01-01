// init-run.mjs 抽取的纯函数单测（node:test，零依赖）。
// 运行：node --test .agents/skills/idd/scripts/claim/init-run.test.mjs
// 注意：registerWorktreeExitReclaim 测试在 apps/api/test/skills-idd-initrun.test.ts 已覆盖（vitest spyOn），
// 本文件聚焦 §0 限流阈值的纯函数边界。
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseRateLimit, isRateLimitTooLow } from './init-run.mjs'

// parseRateLimit：gh api rate_limit --jq '.rate.remaining' 输出解析

test('parseRateLimit: 合法数字字符串', () => {
  assert.equal(parseRateLimit('4500'), 4500)
})

test('parseRateLimit: 带尾换行（jq 输出常见）', () => {
  assert.equal(parseRateLimit('4500\n'), 4500)
})

test('parseRateLimit: 带前后空白', () => {
  assert.equal(parseRateLimit('  4500  \n'), 4500)
})

test('parseRateLimit: 空串兜 0（与原 `|| 0` 行为一致）', () => {
  assert.equal(parseRateLimit(''), 0)
  assert.equal(parseRateLimit('\n'), 0)
  assert.equal(parseRateLimit('   \n  '), 0)
})

test('parseRateLimit: null/undefined 兜 0', () => {
  assert.equal(parseRateLimit(null), 0)
  assert.equal(parseRateLimit(undefined), 0)
})

test('parseRateLimit: 非数字字符（错误信息等）兜 0 不抛', () => {
  assert.equal(parseRateLimit('error: rate limit not available'), 0)
  assert.equal(parseRateLimit('null'), 0) // 字符串 'null' 不是合法数字
  assert.equal(parseRateLimit('NaN'), 0) // Number('NaN') === NaN，isFinite false → 0
})

test('parseRateLimit: 浮点字符串接受（防止 jq 偶发输出小数）', () => {
  assert.equal(parseRateLimit('4500.5'), 4500.5)
})

// isRateLimitTooLow：阈值检查 + env 覆盖

test('isRateLimitTooLow: 默认阈值 50', () => {
  assert.equal(isRateLimitTooLow(0), true, '0 必拦截')
  assert.equal(isRateLimitTooLow(49), true, '49 < 50 拦截')
  assert.equal(isRateLimitTooLow(50), false, '50 == 阈值放行（严格小于）')
  assert.equal(isRateLimitTooLow(51), false)
  assert.equal(isRateLimitTooLow(4500), false)
})

test('isRateLimitTooLow: 显式 threshold 覆盖', () => {
  assert.equal(isRateLimitTooLow(100, 200), true)
  assert.equal(isRateLimitTooLow(200, 200), false)
  assert.equal(isRateLimitTooLow(199, 200), true)
})

test('isRateLimitTooLow: $IDD_RATE_LIMIT_THRESHOLD env 覆盖默认 50', () => {
  const orig = process.env.IDD_RATE_LIMIT_THRESHOLD
  try {
    process.env.IDD_RATE_LIMIT_THRESHOLD = '200'
    assert.equal(isRateLimitTooLow(150), true, 'env=200 时 150 应拦截')
    assert.equal(isRateLimitTooLow(200), false)
    assert.equal(isRateLimitTooLow(250), false)
  } finally {
    if (orig === undefined) delete process.env.IDD_RATE_LIMIT_THRESHOLD
    else process.env.IDD_RATE_LIMIT_THRESHOLD = orig
  }
})

test('isRateLimitTooLow: env 显式覆盖优先于默认 50，但显式 threshold 参数优先于 env', () => {
  const orig = process.env.IDD_RATE_LIMIT_THRESHOLD
  try {
    process.env.IDD_RATE_LIMIT_THRESHOLD = '500'
    // 显式传 threshold=100 应胜 env=500
    assert.equal(isRateLimitTooLow(150, 100), false, '参数 threshold 优先于 env')
    assert.equal(isRateLimitTooLow(150), true, '仅 env 时按 env')
  } finally {
    if (orig === undefined) delete process.env.IDD_RATE_LIMIT_THRESHOLD
    else process.env.IDD_RATE_LIMIT_THRESHOLD = orig
  }
})

test('isRateLimitTooLow: env 值非法（NaN）兜默认 50，不抛', () => {
  const orig = process.env.IDD_RATE_LIMIT_THRESHOLD
  try {
    process.env.IDD_RATE_LIMIT_THRESHOLD = 'not-a-number'
    // Number('not-a-number') === NaN → ?? 50 fallback 兜住
    assert.equal(isRateLimitTooLow(49), true)
    assert.equal(isRateLimitTooLow(51), false)
  } finally {
    if (orig === undefined) delete process.env.IDD_RATE_LIMIT_THRESHOLD
    else process.env.IDD_RATE_LIMIT_THRESHOLD = orig
  }
})

test('isRateLimitTooLow: remaining 非有限值（NaN/Infinity）不误判', () => {
  // parseRateLimit 已兜 NaN→0，此处覆盖 isRateLimitTooLow 自身对 NaN 的处理
  assert.equal(isRateLimitTooLow(NaN), false, 'NaN 不视为低余量（parseRateLimit 已兜底）')
})

test('接线: parseRateLimit + isRateLimitTooLow 组合行为（模拟 init-run.mjs:42-46 流程）', () => {
  // 模拟 gh 返回低余量 → 应被拦
  const ghStdout = '45\n'
  const rate = parseRateLimit(ghStdout)
  assert.equal(isRateLimitTooLow(rate), true, '45 < 50 应拦截启动')
  // 模拟 gh 返回 0（限流耗尽）→ 应被拦
  assert.equal(isRateLimitTooLow(parseRateLimit('0\n')), true)
  // 模拟 gh 返回健康余量 → 放行
  assert.equal(isRateLimitTooLow(parseRateLimit('4500\n')), false)
})

// #867：自举死结自愈——被执行 init-run 副本与 worktree 副本比对

test('isExecCopyStale: 两副本内容一致 → false（无需重跑）', async () => {
  const { isExecCopyStale } = await import('./init-run.mjs')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'initrun-'))
  const a = join(dir, 'a.mjs'); const b = join(dir, 'b.mjs')
  writeFileSync(a, 'export const x = 1\n')
  writeFileSync(b, 'export const x = 1\n')
  assert.equal(isExecCopyStale({ execFilePath: a, worktreeInitPath: b }), false)
})

test('isExecCopyStale: worktree 副本内容不同 → true（触发自愈重跑）', async () => {
  const { isExecCopyStale } = await import('./init-run.mjs')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'initrun-'))
  const a = join(dir, 'a.mjs'); const b = join(dir, 'b.mjs')
  writeFileSync(a, 'export const x = 1\n')
  writeFileSync(b, 'export const x = 2 // upstream 修复\n')
  assert.equal(isExecCopyStale({ execFilePath: a, worktreeInitPath: b }), true)
})

test('isExecCopyStale: worktree 副本缺失/读失败 → false（fail-open 不自愈）', async () => {
  const { isExecCopyStale } = await import('./init-run.mjs')
  assert.equal(isExecCopyStale({ execFilePath: 'Z:/no/a.mjs', worktreeInitPath: 'Z:/no/b.mjs' }), false)
})

// #867 集成断言：init-run 自愈生效后，被执行脚本目录必须具备上游修复能力——
// claim.mjs 必含 persistClaimEnv（#846 修复）、init-run.mjs 必含自愈标记与 SKILL_DIR 重指（#827）。
// 陈旧主检出副本跑本测试会红——这正是死结的机检形态。
test('#867 集成断言: 脚本目录内 claim.mjs 含 persistClaimEnv、init-run.mjs 含自愈+重指', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const here = dirname(fileURLToPath(import.meta.url))
  const claim = readFileSync(join(here, 'claim.mjs'), 'utf8')
  assert.ok(claim.includes('persistClaimEnv'), 'claim.mjs 缺 persistClaimEnv（#846）——脚本副本陈旧')
  const initRun = readFileSync(join(here, 'init-run.mjs'), 'utf8')
  assert.ok(initRun.includes('IDD_INIT_RUN_REEXEC'), 'init-run.mjs 缺 #867 自愈重跑标记')
  assert.ok(initRun.includes('resolveScriptsDir'), 'init-run.mjs 缺 #827 SKILL_DIR 重指')
})

test('#889 集成断言: bare 机检在公共路径（REEXEC 自愈重跑不被跳过）+ 快照失败提示疑似 bare', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(join(here, 'init-run.mjs'), 'utf8')
  // bare 机检必须出现在 REEXEC 分支判断之前——REEXEC 路径（陈旧父副本自愈重跑）也要过检查
  const reexecIdx = src.indexOf('if (REEXEC) {')
  const bareIdx = src.indexOf('isBareRepo(')
  assert.ok(bareIdx !== -1, 'init-run.mjs 缺 bare 机检')
  assert.ok(reexecIdx !== -1, 'init-run.mjs 缺 REEXEC 分支')
  assert.ok(bareIdx < reexecIdx, `bare 机检（idx ${bareIdx}）必须在 REEXEC 分支（idx ${reexecIdx}）之前——#889 陈旧父副本场景整链无检查`)
  // 主检出解析：REEXEC 时 cwd 是 worktree，必须经 mainCheckoutRoot 指回主检出
  assert.ok(src.includes('mainCheckoutRoot(REPO_ROOT) || REPO_ROOT'), 'bare 机检必须解析主检出根（REEXEC 时 REPO_ROOT 是 worktree）')
  // 旧的非 REEXEC 分支内不应残留 bare 检查（防双检漂移）
  const after = src.slice(reexecIdx)
  assert.ok(!after.includes('isBareRepo()'), '非 REEXEC 分支内残留旧 bare 机检——应已上移公共路径')
  // 快照失败提示
  assert.ok(src.includes('疑似 bare'), '主检出快照失败的 boot log 应提示疑似 bare')
})

// #1330 回归：WORKTREE_DIR 全文件只允许一处 let 声明——#532 重构曾在 else 块内重复声明，
// 遮蔽 isCli 层外层变量：装配结果写进内层，块外的 SKILL_DIR 解析/envVars/stdout 恒读到空串，
// 调用方 [ -n "$WORKTREE_DIR" ] && cd 永不触发 → 每 run 双重装配 + §0 worktree 全部沦为孤儿。
// 源级断言（作用域遮蔽编译期无告警，CI 难仿真真实装配形态）。
test('#1330: init-run WORKTREE_DIR 不得块内遮蔽声明（恰一处 let）', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(join(here, 'init-run.mjs'), 'utf8')
  const decls = src.match(/^\s*let WORKTREE_DIR\b.*$/gm) ?? []
  assert.equal(decls.length, 1, `let WORKTREE_DIR 声明必须恰一处（实际 ${decls.length} 处）：${decls.join(' | ')}——块内遮蔽会令 env 输出恒空串（#1330）`)
  // 外层声明必须先于 REEXEC 分支（两分支共用同一变量）
  const declIdx = src.indexOf('let WORKTREE_DIR')
  const reexecIdx = src.indexOf('if (REEXEC) {')
  assert.ok(declIdx !== -1 && declIdx < reexecIdx, '唯一声明须在 isCli 层顶部（REEXEC 分支之前），供两分支共用')
})
