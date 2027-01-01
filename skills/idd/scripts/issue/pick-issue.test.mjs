// pick-issue.mjs 抽取的纯函数单测（node:test，零依赖）。
// 运行：node --test .agents/skills/idd/scripts/issue/pick-issue.test.mjs
// 重点回归 #511：pick-issue 在父 umbrella 含 active step:N 子 issue 时应跳过，
// 抽取纯函数 isUmbrellaGated 供本测试与 pickFromPool 复用。
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'

// #550 修复：CI runner 上 `gh repo view` 在无 GH_TOKEN 时 rc=4（pick-issue.mjs:127 经 lib.mjs repoFull() 抛错）。
// 顶层 await import 会触发模块级 REPO_FULL 访问——必须确保 env 注入先于 import。
// 防御性改写：把 env 注入与 await import 都搬进 before()，让动态 import 真正在 env 已设后才执行；
// 同时兼容 Node 22 `node --test` 任何对顶层 await 时序的假设。
// - CI（GitHub Actions）自带 GITHUB_REPOSITORY；本地与其它 runner 回退到本仓全名。
// - after() 还原原值——避免污染同进程后续测试对 process.env 的快照。
const DEFAULT_REPO = 'A-W-C-J/Aideo-Hub'
const SAVED_REPO = process.env.IDD_REPO
let isUmbrellaGated
let ownershipBlocked
let evaluateSiblingGates
let claimable
let POOL_SKIP_LABELS
let splitDeferred
before(async () => {
  process.env.IDD_REPO = process.env.GITHUB_REPOSITORY ?? DEFAULT_REPO
  ;({ isUmbrellaGated, ownershipBlocked, evaluateSiblingGates, claimable, POOL_SKIP_LABELS, splitDeferred } = await import('./pick-issue.mjs'))
})
after(() => {
  if (SAVED_REPO === undefined) delete process.env.IDD_REPO
  else process.env.IDD_REPO = SAVED_REPO
})

// helpers —— GraphQL subIssues.nodes 形态的简化版
const sib = (state, labels) => ({ state, labels: { nodes: labels.map((name) => ({ name })) } })
const stepLabel = (n) => `step:${n}`

test('isUmbrellaGated: 子 issues 缺省（null/undefined/空数组）→ 不 gate', () => {
  assert.equal(isUmbrellaGated(null), false, 'null（父无 sub-issues）放行')
  assert.equal(isUmbrellaGated(undefined), false, 'undefined 放行')
  assert.equal(isUmbrellaGated([]), false, '空数组放行')
})

test('isUmbrellaGated: 子 issues 全无 step:N 标签 → 不 gate（规划性子任务，父可正常认领）', () => {
  const subs = [
    sib('OPEN', ['planning']),
    sib('CLOSED', ['meta']),
  ]
  assert.equal(isUmbrellaGated(subs), false)
})

test('isUmbrellaGated: 全 step:N 子 issue 已 CLOSED → 不 gate（系列完成）', () => {
  const subs = [
    sib('CLOSED', [stepLabel(1)]),
    sib('CLOSED', [stepLabel(2)]),
    sib('CLOSED', [stepLabel(3)]),
  ]
  assert.equal(isUmbrellaGated(subs), false)
})

test('isUmbrellaGated: 任一 step:N 子 issue OPEN → gate（核心 #511 复现场景）', () => {
  const subs = [
    sib('CLOSED', [stepLabel(1)]),  // step:1 已交付
    sib('OPEN', [stepLabel(2)]),    // step:2 仍 OPEN → 父不应入池
  ]
  assert.equal(isUmbrellaGated(subs), true)
})

test('isUmbrellaGated: 多 step:N 子 issue 含一个 OPEN → gate', () => {
  const subs = [
    sib('OPEN', [stepLabel(2)]),
    sib('OPEN', [stepLabel(3)]),
    sib('CLOSED', [stepLabel(1)]),
  ]
  assert.equal(isUmbrellaGated(subs), true)
})

test('isUmbrellaGated: step:N 子 issue 标签大小写/格式不规整不影响判定（stepOf 仅匹配 ^step:数字$）', () => {
  const subs = [sib('OPEN', ['Step:1'])] // 大写 S —— stepOf 不匹配
  assert.equal(isUmbrellaGated(subs), false, '大小写不规范 = 非 step:N，放行')
})

test('isUmbrellaGated: 子 issue 缺 labels 字段 → 不 gate（fail-open：返回 false）', () => {
  const subs = [{ state: 'OPEN' }] // 极端降级：缺 labels 节点
  assert.equal(isUmbrellaGated(subs), false, '缺 labels 视为未知，放行不拦')
})

test('isUmbrellaGated: 非 OPEN/CLOSED state（MERGED 等异常态）视为非活跃，不 gate', () => {
  const subs = [sib('MERGED', [stepLabel(1)])]
  assert.equal(isUmbrellaGated(subs), false)
})

// ---- #1924 readme-backlog 不进领取池 ----

const issue = (labels, assignees = []) => ({
  assignees,
  labels: labels.map((name) => ({ name })),
})

test('POOL_SKIP_LABELS 含 readme-backlog，不含 deferred（主管 2026-09-08：储备项可领）', () => {
  assert.ok(POOL_SKIP_LABELS.includes('readme-backlog'))
  assert.equal(POOL_SKIP_LABELS.includes('deferred'), false)
  assert.ok(POOL_SKIP_LABELS.includes('review-required'))
})

test('claimable: readme-backlog 积攒单不入池；deferred 可入池', () => {
  assert.equal(claimable(issue(['readme-backlog', 'origin/ai'])), false)
  assert.equal(claimable(issue(['deferred', 'enhancement'])), true)
  assert.equal(claimable(issue(['enhancement'])), true)
  assert.equal(claimable(issue(['enhancement'], [{ login: 'me' }])), false)
})

test('splitDeferred: 主池与储备池分开，主池优先由 pickFromPool 消费', () => {
  const a = { number: 1, labels: [{ name: 'enhancement' }] }
  const d = { number: 2, labels: [{ name: 'deferred' }, { name: 'priority/p2' }] }
  const { active, deferred } = splitDeferred([d, a])
  assert.deepEqual(active.map((x) => x.number), [1])
  assert.deepEqual(deferred.map((x) => x.number), [2])
})

// ---- #731 归属门控 ----

test('ownershipBlocked: creator 锁 / claim 点名不匹配 → 阻塞；无限制与 fail-open 放行', () => {
  assert.equal(ownershipBlocked(['creator:a'], 'b'), true, '他人建者锁阻塞')
  assert.equal(ownershipBlocked(['creator:me'], 'me'), false, '本人建者放行')
  assert.equal(ownershipBlocked(['creator:a', 'claim:any'], 'b'), false, 'claim:any 放开所有人')
  assert.equal(ownershipBlocked(['creator:a', 'claim:b'], 'c'), true, '点名他人时无名者阻塞')
  assert.equal(ownershipBlocked(['claim:b'], 'c'), true, '有点名无名者一律阻塞')
  assert.equal(ownershipBlocked(['enhancement'], 'b'), false, '无归属标签全开放（现状保持）')
  assert.equal(ownershipBlocked(['creator:a'], ''), false, '本机无 DEV_ID fail-open 放行')
})

test('evaluateSiblingGates: 更低 step 兄句未全部 closed → stepGated（既有 #门控行为回归）', () => {
  const g = evaluateSiblingGates([sib('OPEN', [stepLabel(1)])], 2, 'me')
  assert.equal(g.stepGated, true)
  assert.equal(g.seriesLocked, false)
})

test('evaluateSiblingGates: 兄句全部 closed 且无 holder → 双不 gate', () => {
  const g = evaluateSiblingGates([sib('CLOSED', [stepLabel(1)])], 2, 'me')
  assert.equal(g.stepGated, false)
  assert.equal(g.seriesLocked, false)
})

test('evaluateSiblingGates（#918）：已 closed 兄弟的残留 holder 不再锁系列', () => {
  const g = evaluateSiblingGates([sib('CLOSED', [stepLabel(1), 'holder:other'])], 2, 'me')
  assert.equal(g.stepGated, false)
  assert.equal(g.seriesLocked, false)
})

test('evaluateSiblingGates（#918）：OPEN 但无活跃认领的幽灵 holder 不锁系列', () => {
  const g = evaluateSiblingGates([sib('OPEN', ['enhancement', 'holder:other'])], 0, 'me')
  assert.equal(g.seriesLocked, false)
})

test('evaluateSiblingGates: 自己持有的兄弟不自锁；未交付仍按 step 门控', () => {
  const g = evaluateSiblingGates([sib('OPEN', [stepLabel(1), 'holder:me', 'in-progress'])], 2, 'me')
  assert.equal(g.stepGated, true, '自己持有的兄句未交仍按 step 门控')
  assert.equal(g.seriesLocked, false, '自持不自锁')
})

test('evaluateSiblingGates: 系列锁不看兄弟 step 标签——活跃持有兄弟异 dev 即锁', () => {
  const g = evaluateSiblingGates([sib('OPEN', ['enhancement', 'holder:other', 'ai-claimed-by-j-1'])], 0, 'me')
  assert.equal(g.stepGated, false, 'step=0 不做 step 门控')
  assert.equal(g.seriesLocked, true)
})

test('evaluateSiblingGates: 空 DEV_ID fail-open 双放行', () => {
  const g = evaluateSiblingGates([sib('CLOSED', [stepLabel(1), 'holder:other'])], 2, '')
  assert.equal(g.stepGated, false)
  assert.equal(g.seriesLocked, false)
})

test('lib.claimGateReason: 空串=放行；理由包含锁来源与冲突 dev', async () => {
  const { claimGateReason } = await import('../core/lib.mjs')
  const lockedSib = (holder) => [{ state: 'OPEN', labels: [holder, 'ai-claimed-by-x-1'] }]
  assert.equal(claimGateReason(['creator:a'], [], 'a'), '', '本人建者放行')
  const r1 = claimGateReason(['creator:a'], [], 'b')
  assert.match(r1, /creator:a/, '说明被谁锁住')
  assert.match(r1, /dev=b/)
  const r2 = claimGateReason([], lockedSib('holder:x'), 'me')
  assert.match(r2, /holder|x/, '系列锁理由')
  assert.equal(claimGateReason([], [], 'me'), '', '无限制放行')
  assert.equal(claimGateReason(['creator:a'], lockedSib('holder:x'), ''), '', 'DEV_ID 缺失 fail-open 放行')
  assert.equal(claimGateReason(['claim:any'], [], 'anyone'), '', 'claim:any 放开所有人')
  const r3 = claimGateReason(['creator:a', 'claim:bob', 'claim:carl'], [], 'me')
  assert.match(r3, /claim:bob\/claim:carl/, '点名列表完整入理由')
  const r4 = claimGateReason([], [lockedSib('holder:a')[0], lockedSib('holder:b')[0]], 'me')
  assert.match(r4, /dev=a,b/, '多异 dev 持有去重列举')
})

test('lib.claimGateReason（#918）：claim 点名最高优先——短路系列锁（SKILL.md §3 契约）', async () => {
  const { claimGateReason } = await import('../core/lib.mjs')
  const locked = [{ state: 'OPEN', labels: ['holder:zc', 'ai-claimed-by-zc-1'] }]
  assert.equal(claimGateReason(['claim:me'], locked, 'me'), '', '点名本机：异 dev 活跃持有兄弟也放行')
  assert.equal(claimGateReason(['claim:any'], locked, 'anyone'), '', 'claim:any 放开：同样短路系列锁')
  assert.equal(claimGateReason(['claim:bob'], locked, 'bob'), '', '点名他人为本机：放行（可点他人）')
  assert.notEqual(claimGateReason([], locked, 'me'), '', '无点名时系列锁照常拦截')
  assert.notEqual(claimGateReason(['claim:other'], locked, 'me'), '', '点名他人才拦归属，不放行本机')
})
