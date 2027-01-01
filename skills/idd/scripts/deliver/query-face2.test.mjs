// #1242(原 #1242) 回归测试：GraphQL 批量 timeline + pick-issue 池单次化/门控懒评估。
// node --test .agents/skills/idd/scripts/deliver/query-face2.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

// CI 无 gh 登录环境——REPO_FULL 走 env 覆盖逃生门（claimEventsBatch 内部 REPO_FULL.split）
process.env.IDD_REPO ||= 'octocat/demo'

// 共享测试工厂（避免逐用例重复）
const mk = (n, labels, createdAt) => ({ number: n, labels: (labels ?? []).map((name) => ({ name })), createdAt, assignees: [] })
const byCreated = (arr) => arr.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))

// ---- lib.parseLabeledEventsBatch：GraphQL alias 批量响应 → Map<number, {name,at}[]> ----

test('parseLabeledEventsBatch: alias 粒度解析，缺 issue/非目标事件/无 label 容错', async () => {
  const { parseLabeledEventsBatch } = await import('../core/lib.mjs')
  const resp = {
    data: {
      q0: { issue: { number: 11, timelineItems: { nodes: [
        { __typename: 'LabeledEvent', createdAt: '2026-08-29T01:00:00Z', label: { name: 'ai-claimed-by-a' } },
        { __typename: 'LabeledEvent', createdAt: '2026-08-29T02:00:00Z', label: { name: 'in-progress' } },
        { __typename: 'UnlabeledEvent', createdAt: '2026-08-29T03:00:00Z', label: { name: 'x' } },
      ] } } },
      q1: { issue: null }, // issue 不存在
      q2: { issue: { number: 13, timelineItems: { nodes: [] } } }, // 空 timeline
      q3: null, // alias 级失败（repository 解析失败）
    },
  }
  const m = parseLabeledEventsBatch(resp, [11, 12, 13])
  assert.deepEqual(m.get(11), [{ name: 'ai-claimed-by-a', at: '2026-08-29T01:00:00Z' }])
  assert.equal(m.has(12), false, 'issue null → 该 issue 视为失败（触发单 issue 回退）')
  assert.deepEqual(m.get(13), [], '空 timeline = 无认领事件（合法空）')
})

test('claimEventsBatch: 批量成功零回退；任一 alias 失败 → 仅失败项逐个回退', async () => {
  const { claimEventsBatch } = await import('../core/lib.mjs')
  // 全成功
  const okResp = { data: { q0: { issue: { number: 5, timelineItems: { nodes: [
    { __typename: 'LabeledEvent', createdAt: '2026-08-29T01:00:00Z', label: { name: 'ai-claimed-by-x' } },
  ] } } } } }
  let fallbacks = []
  let gql
  const io = { graphql: (q) => gql(q), fallback: async (n) => { fallbacks.push(n); return [{ name: 'ai-claimed-by-fb', at: '2026-08-29T00:00:00Z' }] } }
  gql = () => okResp
  let m = await claimEventsBatch([5], io)
  assert.deepEqual(m.get(5), [{ name: 'ai-claimed-by-x', at: '2026-08-29T01:00:00Z' }])
  assert.deepEqual(fallbacks, [], '批量成功零回退')
  // alias 级失败（q1 issue:null）→ 仅 12 回退
  gql = () => ({ data: { q0: { issue: { number: 5, timelineItems: { nodes: [] } } }, q1: { issue: null } } })
  m = await claimEventsBatch([5, 12], io)
  assert.deepEqual(fallbacks, [12], '只有失败项走逐个回退')
  assert.deepEqual(m.get(12), [{ name: 'ai-claimed-by-fb', at: '2026-08-29T00:00:00Z' }])
  // 批量调用整体失败 → 全量回退
  gql = () => { throw new Error('graphql down') }
  fallbacks = []
  m = await claimEventsBatch([5, 12], io)
  assert.deepEqual(fallbacks, [5, 12], '整体失败全量回退旧路径，不吞错误')
})

// ---- pick-issue.partitionTiers：单次 list 本地分区 ----

test('partitionTiers: p0/p1/p2 按标签分区，plain=全量；顺序无关', async () => {
  const { partitionTiers } = await import('../issue/pick-issue.mjs')
  const items = [
    mk(1, ['priority/p0', 'bug'], '2026-08-28T00:00:00Z'),
    mk(2, ['priority/p1'], '2026-08-27T00:00:00Z'),
    mk(3, ['enhancement'], '2026-08-26T00:00:00Z'),
    mk(4, ['priority/p0', 'priority/p1'], '2026-08-25T00:00:00Z'), // 双优先级 → 同时入两层（与旧服务端 --label 过滤等价）
  ]
  const t = partitionTiers(items)
  assert.deepEqual(t.p0.map((x) => x.number), [1, 4])
  assert.deepEqual(t.p1.map((x) => x.number), [2, 4])
  assert.deepEqual(t.p2, [])
  assert.deepEqual(t.plain.map((x) => x.number).sort(), [1, 2, 3, 4], 'plain = 全量（旧无 label 过滤等价）')
})

// ---- pick-issue.pickFirstEligible：门控懒评估 ----

test('pickFirstEligible: tier 顺序 + 排序后逐个门控，首个全通过者中选；门控零多余求值', async () => {
  const { pickFirstEligible } = await import('../issue/pick-issue.mjs')
  const evals = []
  const step = async (it) => { evals.push(`s${it.number}`); return it.number === 1 } // #1 被 step 门控
  const umb = async (it) => { evals.push(`u${it.number}`); return false }
  const delivered = (n) => n === 4 // #4 已交付
  const pick = await pickFirstEligible({
    tiers: [[mk(1, ['priority/p0', 'bug'], '2026-08-28T00:00:00Z'), mk(4, ['priority/p0'], '2026-08-25T00:00:00Z'), mk(5, ['priority/p0'], '2026-08-24T00:00:00Z')], [mk(9, ['priority/p1'], '2026-08-20T00:00:00Z')]],
    plain: [mk(30, ['enhancement'], '2026-08-01T00:00:00Z')],
    isDelivered: delivered, stepGated: step, umbrellaGated: umb, sortTier: byCreated,
  })
  // p0 排序后 5(最早),4,1：5 通过即中选——#1/#4 的门控不求值（懒评估）
  assert.equal(pick, 5)
  assert.deepEqual(evals, ['s5', 'u5'], '只有差点被选中的项才花 GraphQL 求值')
})

test('pickFirstEligible: 高层全灭 → 落 plain；全灭 → null', async () => {
  const { pickFirstEligible } = await import('../issue/pick-issue.mjs')
  const pick = await pickFirstEligible({
    tiers: [[mk(1, [], '2026-08-28T00:00:00Z')]],
    plain: [mk(30, [], '2026-08-01T00:00:00Z'), mk(31, [], '2026-08-02T00:00:00Z')],
    isDelivered: () => false,
    stepGated: async (it) => it.number === 1, // tier 内全门控，plain 放行
    umbrellaGated: async () => false,
    sortTier: byCreated,
  })
  assert.equal(pick, 30, 'tier 全灭落 plain 取最旧')
  const none = await pickFirstEligible({ tiers: [[]], plain: [], isDelivered: () => false, stepGated: async () => false, umbrellaGated: async () => false, sortTier: (a) => a })
  assert.equal(none, null)
})

// ---- recovery-sweep §1.1 批量接线（纯测试：批量优先/回退语义由 claimEventsBatch 测试覆盖，此处验证 sweep 使用注入）----

test('pickQuietClaims 仍为 §1.1 前置过滤（#1235 一期行为不回退）', async () => {
  const { pickQuietClaims } = await import('../recover/recovery-sweep.mjs')
  assert.deepEqual(pickQuietClaims([{ number: 1, updatedAt: '2026-08-29T11:30:00Z' }, { number: 2, updatedAt: '2026-08-28T08:00:00Z' }], '2026-08-29T11:00:00Z').map((i) => i.number), [2])
})


test('claimEventsBatch: GraphQL 模板含 alias/LABELED_EVENT/orderBy ASC，-F 参数按 issue 注入', async () => {
  const { claimEventsBatch } = await import('../core/lib.mjs')
  let captured
  await claimEventsBatch([7, 8], {
    graphql: async (args) => { captured = args; return { data: {} } },
    fallback: async () => [],
  })
  const q = captured.find((x) => typeof x === 'string' && x.startsWith('query=')).slice('query='.length)
  assert.match(q, /q0: repository\(owner:\$o,name:\$r\)\{issue\(number:\$n0\)/, 'alias 逐 issue')
  assert.match(q, /q1: repository.*issue\(number:\$n1\)/)
  assert.match(q, /itemTypes:LABELED_EVENT/, '只取 labeled 事件')
  assert.match(q, /orderBy:\{field:CREATED_AT,direction:ASC\}/, 'ASC——陈锁判定依赖早期事件（#1242 review 修复）')
  assert.match(q, /\$n0:Int!.*\$n1:Int!/, '变量声明')
  const f = captured.filter((x) => typeof x === 'string' && /^n\d+=/.test(x))
  assert.deepEqual(f.sort(), ['n0=7', 'n1=8'], '-F 数字参数注入')
})
