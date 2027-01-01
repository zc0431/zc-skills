// #1235 回归测试：机级同步游标（append-only 日志 + max 单调）+ 增量拉取（饱和守卫）+ 补关配对纯函数。
// node --test .agents/skills/idd/scripts/recover/cursor.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ---- 可注入 IO：readMax 取 max，append 追加；beforeAppend 模拟并发写者交错 ----
const makeIo = (files = {}, hooks = {}) => ({
  files,
  writes: 0,
  readMax(p, section) {
    const v = files[p]
    if (v == null) return null
    let max = null
    for (const e of v) {
      if (e.section === section && (max === null || Date.parse(e.cursor) > Date.parse(max))) max = e.cursor
    }
    return max
  },
  append(p, entry) { hooks.beforeAppend?.(p, entry); files.writes = (files.writes ?? 0) + 1; (files[p] ??= []).push(entry) },
  ...hooks,
})

test('readSyncCursor: 无文件 → now−7d 引导值；有记录 → max', async () => {
  const { readSyncCursor } = await import('../core/lib.mjs')
  const now = new Date('2026-08-29T12:00:00Z').getTime()
  const dir = mkdtempSync(join(tmpdir(), 'cur-'))
  try {
    const boot = readSyncCursor(dir, 'mergedPrs', { now })
    assert.equal(boot, '2026-08-22T12:00:00.000Z', '引导回溯 7 天')
    writeFileSync(join(dir, 'gh-sync-cursor.jsonl'), [
      JSON.stringify({ section: 'mergedPrs', cursor: '2026-08-28T00:00:00Z' }),
      JSON.stringify({ section: 'mergedPrs', cursor: '2026-08-27T00:00:00Z' }), // 乱序旧行
      JSON.stringify({ section: 'other', cursor: '2026-08-30T00:00:00Z' }),    // 其他 section 不串
    ].join('\n') + '\n')
    assert.equal(readSyncCursor(dir, 'mergedPrs', { now }), '2026-08-28T00:00:00Z')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('advanceSyncCursor: 当前 max 更新 → 跳过；更旧 → 追加推进', async () => {
  const { advanceSyncCursor } = await import('../core/lib.mjs')
  const io = makeIo({ 'c.jsonl': [{ section: 'mergedPrs', cursor: '2026-08-29T10:00:00Z' }] })
  let r = advanceSyncCursor('c.jsonl', 'mergedPrs', '2026-08-29T09:00:00Z', 'run-a', { io })
  assert.equal(r.advanced, false, '已有 10:00 ≥ 提议 09:00 → 跳过')
  r = advanceSyncCursor('c.jsonl', 'mergedPrs', '2026-08-29T11:00:00Z', 'run-a', { io })
  assert.equal(r.advanced, true)
  assert.equal(io.readMax('c.jsonl', 'mergedPrs'), '2026-08-29T11:00:00Z')
  assert.equal(io.files['c.jsonl'].at(-1).by, 'run-a', '审计字段：谁推进的')
})

test('advanceSyncCursor: 并发交错（append 前他者先落更大值）→ 两记录并存，max 收敛无丢更新', async () => {
  const { advanceSyncCursor } = await import('../core/lib.mjs')
  const io = makeIo(
    { 'c.jsonl': [{ section: 'mergedPrs', cursor: '2026-08-29T10:00:00Z' }] },
    {
      // A 读到 10:00 → append 11:00 前，B 的 12:00 先落盘（经典交错窗口）
      beforeAppend(p, entry) {
        if (entry.cursor === '2026-08-29T11:00:00Z') {
          io.files[p].push({ section: 'mergedPrs', cursor: '2026-08-29T12:00:00Z', by: 'run-b' })
        }
      },
    },
  )
  const r = advanceSyncCursor('c.jsonl', 'mergedPrs', '2026-08-29T11:00:00Z', 'run-a', { io })
  assert.equal(r.advanced, true, '本提议已追加成功（advanced 只表述本提议入账）')
  assert.equal(r.cursor, '2026-08-29T12:00:00Z', '读侧 max = 12:00——append-only 无互覆，B 的值不丢')
  assert.equal(io.readMax('c.jsonl', 'mergedPrs'), '2026-08-29T12:00:00Z', '最终恒为写者 max——单调性由构造保证')
})

test('fetchMergedPrsSince: 查询区间含 120s 安全边际；正常量 → 游标推进到 t0−margin', async () => {
  const { fetchMergedPrsSince } = await import('../core/lib.mjs')
  const now = new Date('2026-08-29T12:00:00Z').getTime()
  const io = makeIo()
  let query = ''
  const { prs, advanced } = fetchMergedPrsSince('c.jsonl', {
    advance: true, runId: 'run-a', now, io,
    fetcher: (sinceIso) => { query = sinceIso; return [{ number: 1, body: 'Closes #9', mergedAt: '2026-08-29T11:50:00Z' }] },
  })
  assert.equal(prs.length, 1)
  assert.equal(advanced, true)
  assert.equal(query, '2026-08-22T11:58:00.000Z', '引导游标 now−7d 再减 120s 边际')
  assert.equal(io.readMax('c.jsonl', 'mergedPrs'), '2026-08-29T11:58:00.000Z', '推进到 fetch 起点 − 120s（吸收 search 索引延迟）')
})

test('fetchMergedPrsSince: 命中 limit（窗口饱和）→ 不推进游标，下轮重拉同区间', async () => {
  const { fetchMergedPrsSince } = await import('../core/lib.mjs')
  const io = makeIo({ 'c.jsonl': [{ section: 'mergedPrs', cursor: '2026-08-29T10:00:00Z' }] })
  const prs = Array.from({ length: 200 }, (_, i) => ({ number: i + 1, body: '', mergedAt: '2026-08-29T11:00:00Z' }))
  const out = fetchMergedPrsSince('c.jsonl', {
    advance: true, runId: 'run-a', io,
    limit: 200, // #1248 起 CURSOR_FETCH_LIMIT=1000——饱和语义必须显式传 limit，否则 200<1000 不饱和
    fetcher: () => prs,
  })
  assert.equal(out.prs.length, 200)
  assert.equal(out.advanced, false)
  assert.equal(io.readMax('c.jsonl', 'mergedPrs'), '2026-08-29T10:00:00Z', '饱和 → 不推进，下轮重拉（幂等安全）')
  assert.equal(io.writes ?? 0, 0, '饱和 → 零写入')
})

test('fetchMergedPrsSince: advance:false（只读者）绝不写文件', async () => {
  const { fetchMergedPrsSince } = await import('../core/lib.mjs')
  const io = makeIo()
  fetchMergedPrsSince('c.jsonl', {
    advance: false, runId: 'run-a', io,
    fetcher: () => [{ number: 1, body: '', mergedAt: '2026-08-29T11:00:00Z' }],
  })
  assert.equal(io.writes ?? 0, 0, '只读者绝不写文件')
})

// ---- §1.2 join 反转配对纯函数（recovery-sweep 导出）----

test('pairCloseCandidates: body 关键字配对；多 PR 关同 issue 取 mergedAt 最新；无关键字不算', async () => {
  const { pairCloseCandidates } = await import('./recovery-sweep.mjs')
  const merged = [
    { number: 101, body: 'Closes #55', mergedAt: '2026-08-28T10:00:00Z' },
    { number: 102, body: 'Fixes #55', mergedAt: '2026-08-29T10:00:00Z' }, // 重开交付取代更早尝试
    { number: 103, body: '见 #56 映射表', mergedAt: '2026-08-29T11:00:00Z' }, // 纯提及不算（#350①）
    { number: 104, body: 'Resolves #57', mergedAt: '2026-08-29T09:00:00Z' },
  ]
  const out = pairCloseCandidates([55, 57, 58], merged)
  assert.deepEqual(out, [
    { issue: 55, pr: 102 },
    { issue: 57, pr: 104 },
  ], '#58 无合并交付；#55 取最新 102；#56 不在 in-progress 集')
})

// ---- §1.1 updatedAt 前置过滤纯函数 ----

test('pickQuietClaims: updatedAt ≥ 截止线（活跃）跳过 timeline；静默者放行', async () => {
  const { pickQuietClaims } = await import('./recovery-sweep.mjs')
  const deadline = '2026-08-29T11:00:00Z'
  const issues = [
    { number: 1, updatedAt: '2026-08-29T11:30:00Z' }, // 活跃（60min 内有事件——新鲜认领必然刷新）
    { number: 2, updatedAt: '2026-08-28T08:00:00Z' }, // 静默 >60min
  ]
  assert.deepEqual(pickQuietClaims(issues, deadline).map((i) => i.number), [2])
})

// ---- #1246：真饱和 → 时间分片分页拉全区间后再推进；分页超上限 → 不推进 + 警告留痕 ----

test('fetchMergedPrsSince: 真饱和（首页满 limit）→ 按 merged:<上页最老 分片续拉，全区间拉全后推进', async () => {
  const { fetchMergedPrsSince, CURSOR_FETCH_LIMIT } = await import('../core/lib.mjs')
  const now = new Date('2026-08-29T12:00:00Z').getTime()
  const io = makeIo({ 'c.jsonl': [{ section: 'mergedPrs', cursor: '2026-08-29T10:00:00Z' }] })
  const queries = []
  // 首页：满 limit（最新→最老），最老 mergedAt=11:00；次页：2 条不满 → 区间拉全
  const page1 = Array.from({ length: 10 }, (_, i) => ({ number: 1000 - i, body: '', mergedAt: `2026-08-29T11:${String(59 - i).padStart(2, '0')}:00Z` }))
  const page2 = [{ number: 900, body: '', mergedAt: '2026-08-29T10:30:00Z' }, { number: 899, body: '', mergedAt: '2026-08-29T10:20:00Z' }]
  const { prs, advanced } = fetchMergedPrsSince('c.jsonl', {
    advance: true, runId: 'run-a', now, io, limit: 10,
    fetcher: (sinceIso, untilIso) => { queries.push([sinceIso, untilIso]); return queries.length === 1 ? page1 : page2 },
  })
  assert.equal(prs.length, 12, '两页并集去重')
  assert.equal(advanced, true, '分页拉全后正常推进')
  assert.ok(queries[1][1], '次页带 merged:< 上界（分片锚点 = 首页最老 mergedAt）')
  assert.equal(io.readMax('c.jsonl', 'mergedPrs'), '2026-08-29T11:58:00.000Z')
})

test('fetchMergedPrsSince: 分页超上限（页页满）→ 不推进 + 返回 saturated 警告标记', async () => {
  const { fetchMergedPrsSince } = await import('../core/lib.mjs')
  const now = new Date('2026-08-29T12:00:00Z').getTime()
  const io = makeIo({ 'c.jsonl': [{ section: 'mergedPrs', cursor: '2026-08-29T10:00:00Z' }] })
  const full = () => Array.from({ length: 5 }, (_, i) => ({ number: i, body: '', mergedAt: '2026-08-29T11:00:00Z' }))
  const r = fetchMergedPrsSince('c.jsonl', {
    advance: true, runId: 'run-a', now, io, limit: 5, maxPages: 2,
    fetcher: () => full(),
  })
  assert.equal(r.advanced, false, '页页满=分页超上限 → 不推进（绝不丢区间）')
  assert.equal(r.saturated, true, '饱和标记供调用方 boot log 留痕')
  assert.equal(io.readMax('c.jsonl', 'mergedPrs'), '2026-08-29T10:00:00Z', '游标不动')
})
