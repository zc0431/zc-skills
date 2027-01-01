// finalize.mjs CI 红灯判定的纯函数单测（node --test，零依赖）。
// 运行：node --test .agents/skills/idd/scripts/deliver/finalize.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { anyCheckFailed, formatFailedChecks, parseFinalizeArgs, formatMentions, parsePrView, parseHeadSha, parsePrState, parseCheckRunCount, staleChecksDecision, healConflict, nudgeStalePr, resolveFinalizeWait, isBlockedStuck } from './finalize.mjs'

test('anyCheckFailed: 任一 bucket=fail 即红灯', () => {
  const json = JSON.stringify([
    { name: 'lint', state: 'SUCCESS', bucket: 'pass', link: 'https://example.com/1' },
    { name: 'changes', state: 'FAILURE', bucket: 'fail', link: 'https://example.com/2' },
  ])
  assert.equal(anyCheckFailed(json), true)
})

test('anyCheckFailed: 全 pass / pending 不红灯', () => {
  assert.equal(anyCheckFailed(JSON.stringify([
    { name: 'lint', state: 'SUCCESS', bucket: 'pass' },
    { name: 'build', state: 'PENDING', bucket: 'pending' },
  ])), false)
})

test('anyCheckFailed: 空 checks / 空数组不红灯', () => {
  assert.equal(anyCheckFailed(''), false)
  assert.equal(anyCheckFailed('[]'), false)
})

test('anyCheckFailed: 非法 JSON（查询失败兜底）不误报红灯', () => {
  assert.equal(anyCheckFailed('some error output'), false)
})

test('anyCheckFailed: state=FAILURE 但缺 bucket 也红灯', () => {
  assert.equal(anyCheckFailed(JSON.stringify([
    { name: 'ci', state: 'FAILURE', link: 'https://example.com/3' },
  ])), true)
})

test('formatFailedChecks: 只列失败项，含链接', () => {
  const out = formatFailedChecks(JSON.stringify([
    { name: 'lint', state: 'SUCCESS', bucket: 'pass', link: 'https://example.com/1' },
    { name: 'changes', state: 'FAILURE', bucket: 'fail', link: 'https://example.com/2' },
  ]))
  assert.equal(out, '- changes — https://example.com/2')
})

test('formatFailedChecks: 无失败返回空串', () => {
  assert.equal(formatFailedChecks('[]'), '')
})

// ---- #587：等待与终局动作解耦——遗留裁决路径需要可用入口 ----

test('parseFinalizeArgs: 不带 --delivered 时位置参数原样保留', () => {
  const r = parseFinalizeArgs(['578', '584', 'log.md', 'AC 全绿', 'owner', 'author'])
  assert.deepEqual(r.positional, ['578', '584', 'log.md', 'AC 全绿', 'owner', 'author'])
  assert.equal(r.delivered, false)
  assert.equal(r.notes, null)
})

test('parseFinalizeArgs: --delivered 后紧跟遗留清单，且不污染位置参数', () => {
  const r = parseFinalizeArgs(['578', '584', 'log.md', 'AC 7/8', 'owner', 'author', '--delivered', 'LegalPage 措辞待裁决'])
  assert.deepEqual(r.positional, ['578', '584', 'log.md', 'AC 7/8', 'owner', 'author'])
  assert.equal(r.delivered, true)
  assert.equal(r.notes, 'LegalPage 措辞待裁决')
})

test('parseFinalizeArgs: --delivered 可出现在位置参数中间', () => {
  const r = parseFinalizeArgs(['578', '584', '--delivered', '遗留一条', 'log.md', 'AC 7/8'])
  assert.deepEqual(r.positional, ['578', '584', 'log.md', 'AC 7/8'])
  assert.equal(r.delivered, true)
  assert.equal(r.notes, '遗留一条')
})

test('parseFinalizeArgs: --delivered 缺清单 → notes 为空（调用方须 fail-fast）', () => {
  const r = parseFinalizeArgs(['578', '584', 'log.md', 'AC 7/8', '--delivered'])
  assert.equal(r.delivered, true)
  assert.equal(r.notes, null)
})

test('parseFinalizeArgs: --delivered 清单为空白串 → 视同缺失', () => {
  const r = parseFinalizeArgs(['578', '584', 'log.md', 'AC 7/8', '--delivered', '   '])
  assert.equal(r.delivered, true)
  assert.equal(r.notes, null, '空白清单不算裁决依据，须与缺失同等对待')
})

test('formatMentions: 去重且合一时只 @ 一次（#111）', () => {
  assert.equal(formatMentions('A-W-C-J', 'A-W-C-J'), '@A-W-C-J')
  assert.equal(formatMentions('owner', 'author'), '@owner @author')
  assert.equal(formatMentions('owner', ''), '@owner')
  assert.equal(formatMentions('', ''), '')
})

// ---- PR 冲突检测：CI 只跑 PR head，冲突 PR 可全绿却永远合不上——等待必须能提前退出 ----

test('parsePrView: state=MERGED 即终态', () => {
  const r = parsePrView(JSON.stringify({ state: 'MERGED', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }))
  assert.equal(r.merged, true)
  assert.equal(r.conflicted, false)
})

test('parsePrView: mergeable=CONFLICTING 即冲突', () => {
  const r = parsePrView(JSON.stringify({ state: 'OPEN', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }))
  assert.equal(r.merged, false)
  assert.equal(r.conflicted, true)
})

test('parsePrView: 仅 mergeStateStatus=DIRTY 也算冲突（字段冗余互备）', () => {
  const r = parsePrView(JSON.stringify({ state: 'OPEN', mergeStateStatus: 'DIRTY' }))
  assert.equal(r.conflicted, true)
})

test('parsePrView: UNKNOWN 是 GitHub 计算合并度中——不误报冲突，继续等待', () => {
  const r = parsePrView(JSON.stringify({ state: 'OPEN', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }))
  assert.equal(r.merged, false)
  assert.equal(r.conflicted, false)
})

test('parsePrView: OPEN + MERGEABLE/CLEAN/BLOCKED/BEHIND 均非冲突（BEHIND 只欠 rebase）', () => {
  for (const status of ['CLEAN', 'BLOCKED', 'BEHIND', 'UNSTABLE']) {
    const r = parsePrView(JSON.stringify({ state: 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: status }))
    assert.equal(r.conflicted, false, `mergeStateStatus=${status} 不算冲突`)
  }
})

test('parsePrView: 非法 JSON / 空输出（查询失败兜底）不误报', () => {
  assert.deepEqual(parsePrView('some error output'), { merged: false, conflicted: false })
  assert.deepEqual(parsePrView(''), { merged: false, conflicted: false })
})

// ---- #754：stale-checks watchdog——PR head 零 check-run 连续 3 轮判定与 close+reopen 兜底 ----

test('parseHeadSha: 提取 headRefOid；缺失/非法/空输出返回空串', () => {
  assert.equal(parseHeadSha(JSON.stringify({ headRefOid: 'abc123deadbeef' })), 'abc123deadbeef')
  assert.equal(parseHeadSha(JSON.stringify({ state: 'OPEN' })), '')
  assert.equal(parseHeadSha('garbage'), '')
  assert.equal(parseHeadSha(''), '')
})

test('parsePrState: 提取 state；非法/空输出返回空串（nudge 只对 OPEN）', () => {
  assert.equal(parsePrState(JSON.stringify({ state: 'OPEN' })), 'OPEN')
  assert.equal(parsePrState(JSON.stringify({ state: 'CLOSED' })), 'CLOSED')
  assert.equal(parsePrState('garbage'), '')
  assert.equal(parsePrState(''), '')
})

test('parseCheckRunCount: total_count 解析；空/非数字/负数返回 -1（查询失败不参与判定）', () => {
  assert.equal(parseCheckRunCount('0'), 0)
  assert.equal(parseCheckRunCount('12\n'), 12)
  assert.equal(parseCheckRunCount(''), -1)
  assert.equal(parseCheckRunCount(null), -1)
  assert.equal(parseCheckRunCount('abc'), -1)
  assert.equal(parseCheckRunCount('-3'), -1)
})

test('staleChecksDecision: count>0 / 查询失败均复位累计', () => {
  assert.deepEqual(staleChecksDecision({ count: 5, stalePolls: 2, nudged: false }), { nudge: false, stalePolls: 0, nudged: false })
  const s = staleChecksDecision({ count: -1, stalePolls: 2, nudged: false })
  assert.equal(s.nudge, false); assert.equal(s.stalePolls, 0)
})

test('staleChecksDecision: count=0 逐轮累计，第 3 轮触发 nudge 且整个等待期仅一次', () => {
  let s = { nudge: false, stalePolls: 0, nudged: false }
  s = staleChecksDecision({ count: 0, ...s })
  assert.equal(s.nudge, false); assert.equal(s.stalePolls, 1)
  s = staleChecksDecision({ count: 0, ...s })
  assert.equal(s.nudge, false); assert.equal(s.stalePolls, 2)
  s = staleChecksDecision({ count: 0, ...s })
  assert.equal(s.nudge, true); assert.equal(s.nudged, true); assert.equal(s.stalePolls, 0)
  const t = staleChecksDecision({ count: 0, stalePolls: 5, nudged: true })
  assert.equal(t.nudge, false, '已 nudge 过不再触发')
})

// ---- #1161：PR 冲突同 run 自愈——fetch → rebase（机械解）→ pushWithLease 重推，序列任一环失败即止 ----

test('#1161 healConflict：fetch → revParse expectSha → rebase → push 按序执行，成功返回 ok', () => {
  const calls = []
  const res = healConflict({
    branch: 'fix/2026-08-28-demo-aa1100',
    fetch: () => { calls.push('fetch'); return { ok: true } },
    revParse: (ref) => { calls.push(`revParse:${ref}`); return { ok: true, stdout: 'abc123def456\n' } },
    rebase: () => { calls.push('rebase'); return { ok: true } },
    push: (expectSha) => { calls.push(`push:${expectSha}`); return { ok: true } },
  })
  assert.equal(res.ok, true, `自愈应成功：${res.error?.message ?? ''}`)
  assert.deepEqual(calls, [
    'fetch',
    'revParse:refs/remotes/upstream/fix/2026-08-28-demo-aa1100',
    'rebase',
    'push:abc123def456',
  ], '序列必须 fetch → 取期望 sha → rebase → lease 推送')
})

test('#1161 healConflict：fetch 失败即止，不 rebase 不 push', () => {
  const res = healConflict({
    branch: 'b',
    fetch: () => ({ ok: false, stderr: 'network down' }),
    revParse: () => { throw new Error('不应调用') },
    rebase: () => { throw new Error('不应调用') },
    push: () => { throw new Error('不应调用') },
  })
  assert.equal(res.ok, false)
  assert.equal(res.step, 'fetch')
})

test('#1161 healConflict：rebase 失败（非机械冲突）→ 标记 manual 留给 agent 手工解', () => {
  const res = healConflict({
    branch: 'b',
    fetch: () => ({ ok: true }),
    revParse: () => ({ ok: true, stdout: 'sha1\n' }),
    rebase: () => ({ ok: false, stderr: 'manual resolution required' }),
    push: () => ({ ok: true }),
  })
  assert.equal(res.ok, false)
  assert.equal(res.step, 'rebase')
  assert.equal(res.manual, true, 'rebase 失败应置 manual——agent 同 run 手工解冲突路径')
})

test('#1161 healConflict：push（lease）失败 → ok=false 不误报成功', () => {
  const res = healConflict({
    branch: 'b',
    fetch: () => ({ ok: true }),
    revParse: () => ({ ok: true, stdout: 'sha1\n' }),
    rebase: () => ({ ok: true }),
    push: () => ({ ok: false, stderr: 'stale info' }),
  })
  assert.equal(res.ok, false)
  assert.equal(res.step, 'push')
  assert.notEqual(res.manual, true, 'push 失败不是冲突语义——不引导手工解')
})


// ---- #1214：watchdog close+reopen 的 reopen 重试与终态校验 ----
test('nudgeStalePr: reopen 一次成功 → reopened（close 已调用）', () => {
  let closed = 0, reopened = 0
  const r = nudgeStalePr({ close: () => { closed++; return true }, reopen: () => { reopened++; return true }, view: () => 'OPEN' })
  assert.equal(r.reopened, true); assert.equal(r.tries, 1)
  assert.equal(closed, 1); assert.equal(reopened, 1)
})

test('nudgeStalePr: reopen 失败后第 3 次成功 → 带重试次数返回（含退避 sleep）', () => {
  const sleeps = []
  let n = 0
  const r = nudgeStalePr({
    close: () => true, reopen: () => { n++; return true }, view: () => (n >= 3 ? 'OPEN' : 'CLOSED'),
    sleep: (i) => sleeps.push(i), attempts: 3,
  })
  assert.equal(r.reopened, true); assert.equal(r.tries, 3)
  assert.deepEqual(sleeps, [1, 2])
})

test('nudgeStalePr: 重试耗尽仍 CLOSED → reopened=false（调用方须告警退出，不得静默）', () => {
  let n = 0
  const r = nudgeStalePr({ close: () => true, reopen: () => { n++; return true }, view: () => 'CLOSED', attempts: 3, sleep: () => {} })
  assert.equal(r.reopened, false); assert.equal(r.tries, 3); assert.equal(n, 3)
})

test('nudgeStalePr: 中途 MERGED → 停止重试按 merged 返回', () => {
  let n = 0
  const r = nudgeStalePr({ close: () => true, reopen: () => { n++; return true }, view: () => (n >= 2 ? 'MERGED' : 'CLOSED'), attempts: 3, sleep: () => {} })
  assert.equal(r.reopened, false); assert.equal(r.merged, true); assert.equal(r.tries, 2)
})


// ---- #1878：finalize 等待可配 + BLOCKED 提前退出 ----
test('#1878 resolveFinalizeWait：默认 20min/20 轮；env 覆盖；非法回退', () => {
  assert.equal(resolveFinalizeWait({}).ms, 20 * 60_000)
  assert.equal(resolveFinalizeWait({}).polls, 20)
  assert.equal(resolveFinalizeWait({ IDD_FINALIZE_WAIT_MS: '300000' }).polls, 5)
  assert.equal(resolveFinalizeWait({ IDD_FINALIZE_WAIT_MS: '0' }).ms, 20 * 60_000)
  assert.equal(resolveFinalizeWait({ IDD_FINALIZE_WAIT_MS: 'x' }).ms, 20 * 60_000)
})

test('#1878 isBlockedStuck：仅 BLOCKED；DIRTY/UNSTABLE/CLEAN 各有既有路径不判', () => {
  assert.equal(isBlockedStuck('BLOCKED'), true)
  assert.equal(isBlockedStuck('DIRTY'), false)
  assert.equal(isBlockedStuck('UNSTABLE'), false)
  assert.equal(isBlockedStuck('CLEAN'), false)
})

test('#1878 parsePrView 携带 blocked 标志', () => {
  assert.equal(parsePrView('{"state":"OPEN","mergeStateStatus":"BLOCKED"}').blocked, true)
  assert.equal(parsePrView('{"state":"OPEN","mergeStateStatus":"CLEAN"}').blocked, false)
})

// ---- #30：exit handler 删 run 分支前锚定主检出根 ----
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

test('#30 静态契约：exit handler 先锚定主检出根，deleteRunBranch 显式传 cwd', () => {
  const src = readFileSync(fileURLToPath(new URL('./finalize.mjs', import.meta.url)), 'utf8')
  const iRoot = src.indexOf('mainCheckoutRoot(process.cwd())')
  const iRemove = src.indexOf('removeWorktree(wt)')
  assert.ok(iRoot > -1, 'exit handler 必须计算主检出根（#30）')
  assert.ok(iRemove > -1 && iRoot < iRemove, '主检出根必须在 removeWorktree 之前锚定——此后 cwd 可能已消失')
  assert.ok(src.includes('deleteRunBranch(br, { cwd: repoRoot || undefined })'), 'deleteRunBranch 必须显式传 cwd（#30）')
  assert.ok(src.includes('run branch 回收 skipped'), 'skip 必须留痕——静默吞是 #30 长期无人察觉的根源')
})

// ---- #76：--no-wait 登记模式（不等合并）----
// 背景：finalize 20min 有界等待超 harness 单命令时限（10min）必被杀；
// auto-merge 是 GitHub 侧 workflow_run 机制不依赖本进程。

test('parseFinalizeArgs: --no-wait 剥离且不入位置参数（#76）', () => {
  const r = parseFinalizeArgs(['76', '5854', '/log.md', 'AC 3/3', '--no-wait'])
  assert.equal(r.noWait, true)
  assert.deepEqual(r.positional, ['76', '5854', '/log.md', 'AC 3/3'])
})

test('parseFinalizeArgs: --no-wait 与 --delivered 共存、位置任意（#76）', () => {
  const r = parseFinalizeArgs(['--no-wait', '76', '99', '/l.md', 'AC', '--delivered', '遗留：x'])
  assert.equal(r.noWait, true)
  assert.equal(r.delivered, true)
  assert.equal(r.notes, '遗留：x')
  assert.deepEqual(r.positional, ['76', '99', '/l.md', 'AC'])
})

test('parseFinalizeArgs: 无 --no-wait 时 false（向后兼容）', () => {
  const r = parseFinalizeArgs(['76', '99', '/l.md', 'AC'])
  assert.equal(r.noWait, false)
})
