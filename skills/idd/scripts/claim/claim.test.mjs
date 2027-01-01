// claim.mjs 抽取的纯函数单测（node:test，零依赖）。
// 运行：node --test .agents/skills/idd/scripts/claim/claim.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateBranchType, validateSlug, isStaleWorktreePath } from './claim.mjs'

// validateBranchType：白名单 = 标准 Conventional Commits 全集（#23）

test('validateBranchType: 标准CC全集合法值全通过（#23）', () => {
  for (const t of ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert']) {
    assert.equal(validateBranchType(t), true, `标准类型 ${t} 应放行`)
  }
})

test('validateBranchType: 既有三值回归（feat/fix/chore）', () => {
  assert.equal(validateBranchType('feat'), true)
  assert.equal(validateBranchType('fix'), true)
  assert.equal(validateBranchType('chore'), true)
})

test('validateBranchType: 大小写敏感（Feat/FEAT/Fix 拒绝）', () => {
  assert.equal(validateBranchType('Feat'), false)
  assert.equal(validateBranchType('FEAT'), false)
  assert.equal(validateBranchType('Fix'), false)
})

test('validateBranchType: 自造前缀 ai/、agent/、bot/ 拒绝（commit-msg 钩子只放行 Conventional 前缀）', () => {
  assert.equal(validateBranchType('ai'), false)
  assert.equal(validateBranchType('agent'), false)
  assert.equal(validateBranchType('bot'), false)
  assert.equal(validateBranchType('feature'), false) // feature 不是 feat
  assert.equal(validateBranchType('bugfix'), false) // bugfix 不是 fix
})

test('validateBranchType: 空串/undefined/null 拒绝', () => {
  assert.equal(validateBranchType(''), false)
  assert.equal(validateBranchType(undefined), false)
  assert.equal(validateBranchType(null), false)
})

// validateSlug：分支名安全字符 + 拒绝 .. 父目录穿越

test('validateSlug: 标准字母 slug', () => {
  assert.equal(validateSlug('add-export-button'), true)
  assert.equal(validateSlug('fix_login'), true)
  assert.equal(validateSlug('chore.deps'), true)
})

test('validateSlug: 首字符必须字母数字（不能 . - _）', () => {
  assert.equal(validateSlug('-leading-dash'), false)
  assert.equal(validateSlug('.leading-dot'), false)
  assert.equal(validateSlug('_leading-underscore'), false)
})

test('validateSlug: 首字符可为数字', () => {
  assert.equal(validateSlug('2026-cleanup'), true)
})

test('validateSlug: 含 .. 子串拒绝（父目录穿越——#529/#531 教训）', () => {
  assert.equal(validateSlug('..foo'), false, '首字符即 .. 是 parent-dir 逃逸信号')
  assert.equal(validateSlug('foo..bar'), false, '中段 .. 也是')
  assert.equal(validateSlug('foo/../etc'), false) // 含 / 整体拒绝，但 .. 子串也命中
})

test('validateSlug: 单个 . 允许（合法文件扩展语义）', () => {
  assert.equal(validateSlug('foo.bar'), true)
})

test('validateSlug: 空格 / 中文 / / 拒绝', () => {
  assert.equal(validateSlug('with space'), false)
  assert.equal(validateSlug('中文-slug'), false)
  assert.equal(validateSlug('has/slash'), false)
})

test('validateSlug: 空串/非字符串拒绝', () => {
  assert.equal(validateSlug(''), false)
  assert.equal(validateSlug(undefined), false)
  assert.equal(validateSlug(null), false)
  assert.equal(validateSlug(123), false)
})

test('validateSlug: 含分支前缀字符 / 拒绝（claim 分支名结构：<type>/<date>-<slug>-<run>）', () => {
  // slug 自身不应再含 /——分支前缀由 branchType 拼接；含 / 会让分支路径多段
  assert.equal(validateSlug('feat/something'), false)
})

// #846 回归：claim 必须把 LOG/BRANCH 回写 per-run env 权威源，
// 否则多调用驱动 run 的后续调用（guard/rebase/deliver）source 后 env 缺失。
// #782 起落账由 persistClaimEnv（合并语义）承载——整体 writeEnvStateFile 覆盖写会丢
// ISSUE_N/SCRIPTS_DIR 等已落账键，且曾因漏 import 直接 ReferenceError 崩掉认领末段（#890）。
test('#846: claim.mjs 经 persistClaimEnv 回写 LOG/BRANCH', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const src = readFileSync(fileURLToPath(new URL('./claim.mjs', import.meta.url)), 'utf8')
  assert.match(src, /persistClaimEnv\(process\.env\.LOG_ROOT/)
  const call = src.slice(src.indexOf('persistClaimEnv(process.env.LOG_ROOT'))
  // \r? 容忍 Windows autocrlf 检出的 CRLF 行尾（CI Linux 为 LF）——否则本地 Windows 必红
  assert.match(call, /LOG,\r?\n/, '回写 vars 必须含 LOG')
  assert.match(call, /BRANCH,\r?\n/, '回写 vars 必须含 BRANCH')
  assert.doesNotMatch(src, /\bwriteEnvStateFile\(/, 'claim 不得整体覆盖重写 per-run env（合并语义归 persistClaimEnv）')
})

// #892 回归：claim.mjs 必须在归属校验前自愈陈尸 WORKTREE_DIR——
// 崩溃路径 exit handler 回收 worktree 但 per-run env 已落账（persistClaimEnv 先行），
// #879 的 chdir 守卫只挡迁移不清账：陈尸键残留会让 verifyRunOwnership 以
// 「cwd 不属于 WORKTREE_DIR」拒绝同会话后续所有 run 脚本。
test('#892: isStaleWorktreePath 纯判定——WORKTREE_DIR 缺 .git 即陈尸', () => {
  const exists = (p) => p.replaceAll('\\', '/') === '/wt/alive/.git' // join 产物平台分隔符差异归一
  assert.equal(isStaleWorktreePath('/wt/alive', exists), false, '有效 worktree（.git 在）不算陈尸')
  assert.equal(isStaleWorktreePath('/wt/corpse', exists), true, '缺 .git 的路径是陈尸')
  assert.equal(isStaleWorktreePath('', exists), false, '空 WORKTREE_DIR（无 per-run env）放行')
  assert.equal(isStaleWorktreePath(undefined, exists), false)
})

test('#892: claim.mjs 在 verifyRunOwnership 前自愈陈尸 WORKTREE_DIR（persistClaimEnv 清键 + env 置空）', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const src = readFileSync(fileURLToPath(new URL('./claim.mjs', import.meta.url)), 'utf8')
  const healAt = src.indexOf('#892')
  const ownAt = src.indexOf('verifyRunOwnership(process.env.LOG_ROOT)')
  assert.ok(healAt > -1, 'claim.mjs 缺 #892 自愈块')
  assert.ok(ownAt > healAt, '#892 自愈块必须先于归属校验执行')
  const block = src.slice(healAt, ownAt)
  assert.match(block, /isStaleWorktreePath\(process\.env\.WORKTREE_DIR\)/, '自愈判定须复用纯函数')
  assert.match(block, /persistClaimEnv\(process\.env\.LOG_ROOT,\s*\{\s*WORKTREE_DIR:\s*''\s*\}\)/, '清账必须走 persistClaimEnv 合并语义（空串键被删除），不得整体覆盖重写')
  assert.match(block, /process\.env\.WORKTREE_DIR\s*=\s*''/, '进程内 env 同步置空，放行后续 chdir/归属校验')
})

// #877 回归：writeEnvStateFile 必须在 import 列表内——缺导入是运行时 ReferenceError，静态断言防回退
test('#877: claim.mjs import 列表包含 writeEnvStateFile', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const src = readFileSync(fileURLToPath(new URL('./claim.mjs', import.meta.url)), 'utf8')
  const importLine = src.split('\n').find((l) => l.startsWith('import') && l.includes('core/lib.mjs'))
  assert.ok(importLine, 'claim.mjs 缺 lib.mjs import')
  assert.match(importLine, /\bwriteEnvStateFile\b/, 'import 缺 writeEnvStateFile——认领必崩 ReferenceError')
})

// #1182 回归：claim 仲裁败者路径必须 writeBootLog + console.error——
// 静默 exit 1 令多机并行排障无从下手（run 无日志、stderr 空）。
test('#1182: 仲裁败者分支补 boot log 与 stderr', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const src = readFileSync(fileURLToPath(new URL('./claim.mjs', import.meta.url)), 'utf8')
  const arbAt = src.indexOf('§3.3 仲裁')
  assert.ok(arbAt > -1, 'claim.mjs 缺 §3.3 仲裁段')
  const postAt = src.indexOf('仲裁胜出后置复查')
  const seg = src.slice(arbAt, postAt > -1 ? postAt : arbAt + 1500)
  const loseAt = seg.indexOf('检测到并发认领')
  assert.ok(loseAt > -1, '缺败者分支')
  const loseBlock = seg.slice(loseAt, loseAt + 400)
  assert.match(loseBlock, /writeBootLog\(/, '败者分支必须写 boot log（含 winner）')
  assert.match(loseBlock, /console\.error\(/, '败者分支必须打 stderr')
})

// #1259：claim 复用 worktree 建分支的基点判定——契约 §3.5 要求分支基点为最新 upstream/main。
// 从当前 HEAD 拉分支会把上一 run 的提交带进新分支（batch 实测：rebase 必冲突、PR #1256 撞车放大）。
import { claimBaseRef } from './claim.mjs'

test('claimBaseRef: HEAD 已含最新 main（merge-base==main HEAD）——从 HEAD 建分支', () => {
  const r = claimBaseRef('abc1234', 'abc1234')
  assert.equal(r.ref, null)
  assert.equal(r.warn, undefined)
})

test('claimBaseRef: HEAD 落后于 main——基于 upstream/main 建分支', () => {
  const r = claimBaseRef('def5678', 'abc1234')
  assert.equal(r.ref, 'upstream/main')
})

test('claimBaseRef: HEAD 与 main 分叉（merge-base 不存在或不在 main 顶）——基于 upstream/main', () => {
  const r = claimBaseRef('def5678', '0000000')
  assert.equal(r.ref, 'upstream/main')
})

test('claimBaseRef: main 查询失败（空串）fail-open——从 HEAD 建分支并警告', () => {
  const r = claimBaseRef('', '')
  assert.equal(r.ref, null)
  assert.match(r.warn, /upstream\/main/)
})

// ===== #50：run 身份防借用闸门 =====
// 2026-10-12 双事故：并行 run 经共享指针采用他 run 身份（AGENT_ID/RUN_ID 全套），
// 在他人 worktree 内建分支并认领自己的 issue。身份 = per-run env 文件这张 bearer
// token，无来源证明；可达成为一致性闸门。本文件测 claim 侧两个纯函数 + 接线。

// conflictingActiveClaim：同 AGENT_ID 名下 ≠本 N 的在手认领 = 身份被借用的信号
// （gh issue list --label ai-claimed-by-<id> --label in-progress 已按身份收敛，
// 进来的一切都属本身份；合法流不会双持：--count 串行关单后才认领下一签，合并
// 交付的次 issue 走手工补标不经 claim.mjs）。
test('#50: conflictingActiveClaim 纯判定', async () => {
  const { conflictingActiveClaim } = await import('./claim.mjs')
  assert.deepEqual(conflictingActiveClaim([], 4613), [], '无在手认领 → 无冲突')
  assert.deepEqual(conflictingActiveClaim([4613], 4613), [], '只有本 issue → 无冲突')
  assert.deepEqual(conflictingActiveClaim([4613, 4611], 4613), [4611], '他 issue 在手 → 冲突点名')
  assert.deepEqual(conflictingActiveClaim([4611, 4612], 4613), [4611, 4612], '多冲突全列')
  // #73：调用点真实形态——activeNumbers 是 Number（Number(i.number)），
  // myN 是 String（claim.mjs 的 nArg.replace 未转数字）。严格 !== 下
  // '4613' !== 4613 恒真，同 issue 自排除失效、半途态重认领被误判双持
  // （2026-10-22 Action-GO run 实录）。宽松比较后字符串/数字同值即同 issue。
  assert.deepEqual(conflictingActiveClaim([4613], '4613'), [], 'string/number 同值 → 无冲突（#73）')
  assert.deepEqual(conflictingActiveClaim([4613, 4611], '4613'), [4611], 'string myN 他 issue 仍点名（#73）')
})

test('#50: claim.mjs 认领前双持检测接线（先于 gh issue edit claim）', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const src = readFileSync(fileURLToPath(new URL('./claim.mjs', import.meta.url)), 'utf8')
  assert.match(src, /conflictingActiveClaim/, 'claim.mjs 必须调用双持检测纯函数')
  const gateAt = src.indexOf('#50：认领前置双持检测')
  const claimEditAt = src.indexOf("['issue', 'edit', N, '--add-assignee'")
  assert.ok(gateAt > -1 && claimEditAt > -1, '关键锚点须在位')
  assert.ok(gateAt < claimEditAt, '双持检测必须先于 GitHub 认领打标——标签/assignee 是第一个共享状态变异点')
  const block = src.slice(gateAt, claimEditAt)
  assert.match(block, /conflictingActiveClaim\(activeNumbers, N\)/, '检测须走纯函数')
  assert.match(block, /ai-claimed-by-\$\{process\.env\.AGENT_ID\}/, '检测须按本身份标签收敛（gh issue list --label）')
  assert.match(block, /in-progress/, '只看在手认领（in-progress），已关闭的历史不算冲突')
  assert.match(block, /process\.exit\(1\)/, '冲突即 fail-fast，不继续认领')
  assert.match(block, /fail-open/, 'gh 读失败 fail-open 放行（不拿瞬时故障拦所有认领）并留 boot log')
})

test('#50: claim.mjs import 列表包含 conflictingActiveClaim 的依赖（ghJSONL/run 已在则跳过）', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const src = readFileSync(fileURLToPath(new URL('./claim.mjs', import.meta.url)), 'utf8')
  const importLine = src.split('\n').find((l) => l.startsWith('import') && l.includes('core/lib.mjs'))
  assert.ok(importLine, 'claim.mjs 缺 lib.mjs import')
})
