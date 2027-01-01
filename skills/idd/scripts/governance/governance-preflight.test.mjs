// governance-preflight.mjs 抽取的纯函数单测（node:test，零依赖）。
// 运行：node --test .agents/skills/idd/scripts/governance/governance-preflight.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { utimesSync } from 'node:fs'
import { dayOfYearUTC, computeLens, pickGovernanceLens, parseLensFromText, lensesUsedToday, lensCoverageToday, parseLensScopeFromText, formatLensSummary, utcDateKey, findGovernancePrs, formatGovernanceBusy } from './governance-preflight.mjs'

// dayOfYearUTC：UTC 年内第几天（1-based，与 `date -u +%j` 等价）
// Date.UTC(year, 0, 0) = 上年 12 月 31 日 UTC 0 点 → 当前时刻差值正好是年内偏移 +1

test('dayOfYearUTC: Jan 1 UTC 00:00 → 1（与 date -u +%j 一致）', () => {
  assert.equal(dayOfYearUTC(new Date('2026-01-01T00:00:00Z')), 1)
})

test('dayOfYearUTC: Jan 1 UTC 23:59:59.999 → 1', () => {
  assert.equal(dayOfYearUTC(new Date('2026-01-01T23:59:59.999Z')), 1)
})

test('dayOfYearUTC: Jan 2 UTC 00:00 → 2', () => {
  assert.equal(dayOfYearUTC(new Date('2026-01-02T00:00:00Z')), 2)
})

test('dayOfYearUTC: Feb 1 UTC 00:00 → 32（非闰年）', () => {
  assert.equal(dayOfYearUTC(new Date('2026-02-01T00:00:00Z')), 32)
})

test('dayOfYearUTC: Feb 29 UTC 00:00 → 60（闰年 2024）', () => {
  assert.equal(dayOfYearUTC(new Date('2024-02-29T00:00:00Z')), 60)
})

test('dayOfYearUTC: Feb 28 UTC 23:59 → 59（非闰年 2026）', () => {
  assert.equal(dayOfYearUTC(new Date('2026-02-28T23:59:59Z')), 59)
})

test('dayOfYearUTC: Mar 1 UTC 00:00 → 60（非闰年 2026）', () => {
  assert.equal(dayOfYearUTC(new Date('2026-03-01T00:00:00Z')), 60)
})

test('dayOfYearUTC: Dec 31 UTC 23:59 → 365（平年 2026）', () => {
  assert.equal(dayOfYearUTC(new Date('2026-12-31T23:59:59Z')), 365)
})

test('dayOfYearUTC: Dec 31 UTC 23:59 → 366（闰年 2024）', () => {
  assert.equal(dayOfYearUTC(new Date('2024-12-31T23:59:59Z')), 366)
})

test('dayOfYearUTC: 非 UTC 时区输入仍按 UTC 年内天数计（LA 12/31 16:00 = UTC 1/1 00:00 → day 1）', () => {
  // 2025-12-31T16:00:00-08:00 = UTC 2026-01-01T00:00:00Z → day 1（不是 LA 当地 12/31 的 365）
  assert.equal(dayOfYearUTC(new Date('2025-12-31T16:00:00-08:00')), 1)
})

test('computeLens: 所有 7 个 lens 值都被覆盖（防模运算退化）', () => {
  // 找一年里前 7 天的 lens（覆盖所有残基）
  const seen = new Set()
  for (let d = 1; d <= 7; d++) {
    seen.add(computeLens(new Date(Date.UTC(2026, 0, d))))
  }
  assert.equal(seen.size, 7, `lens 0-6 应全覆盖，实际: ${[...seen].sort().join(',')}`)
})

test('computeLens: 同一日内 lens 不变（防 86_400_000 边界漂移）', () => {
  const morning = computeLens(new Date('2026-06-15T06:00:00Z'))
  const evening = computeLens(new Date('2026-06-15T23:30:00Z'))
  assert.equal(morning, evening)
})

test('computeLens: 跨日 23:59→次日 00:01 lens 必然不同（首尾日除外）', () => {
  // 找一个 dayOfYear % 7 边界附近的两天
  const a = computeLens(new Date('2026-06-15T23:59:59Z'))
  const b = computeLens(new Date('2026-06-16T00:00:01Z'))
  // 大概率不同；用 dayOfYear 校验绝对成立
  assert.notEqual(a, b)
})

test('computeLens: 返回值 ∈ [0, 6]', () => {
  for (let d = 1; d <= 366; d++) {
    const lens = computeLens(new Date(Date.UTC(2024, 0, d))) // 2024 闰年覆盖 366 天
    assert.ok(lens >= 0 && lens <= 6, `day ${d} → lens ${lens} 越界`)
  }
})

// ---- #1087：同日多次治理 run 的 LENS 轮换感知 ----

test('computeLens: 无已用透镜时 = base（向后兼容单参调用）', () => {
  const now = new Date('2026-06-15T06:00:00Z')
  const base = dayOfYearUTC(now) % 7
  assert.equal(computeLens(now), base)
  assert.equal(computeLens(now, []), base)
})

test('computeLens: base 已用 → 轮换到下一个未用透镜', () => {
  const now = new Date('2026-06-15T06:00:00Z')
  const base = dayOfYearUTC(now) % 7
  assert.equal(computeLens(now, [base]), (base + 1) % 7)
})

test('computeLens: base 与后续连续已用 → 跳到首个未用', () => {
  const now = new Date('2026-06-15T06:00:00Z')
  const base = dayOfYearUTC(now) % 7
  assert.equal(computeLens(now, [base, (base + 1) % 7, (base + 2) % 7]), (base + 3) % 7)
})

test('computeLens: 环绕轮换（base 附近 6 个已用 → 唯一剩余）', () => {
  const now = new Date('2026-06-15T06:00:00Z')
  const base = dayOfYearUTC(now) % 7
  const used = Array.from({ length: 7 }, (_, i) => i).filter((l) => l !== (base + 6) % 7)
  assert.equal(computeLens(now, used), (base + 6) % 7)
})

test('computeLens: 全部 7 个已用 → 回落 base', () => {
  const now = new Date('2026-06-15T06:00:00Z')
  const base = dayOfYearUTC(now) % 7
  assert.equal(computeLens(now, [0, 1, 2, 3, 4, 5, 6]), base)
})

test('computeLens: 接受 Set 与数组两种形态', () => {
  const now = new Date('2026-06-15T06:00:00Z')
  const base = dayOfYearUTC(now) % 7
  assert.equal(computeLens(now, new Set([base])), (base + 1) % 7)
})

test('utcDateKey: 输出 UTC 日期 YYYY-MM-DD（非 UTC 时区输入按 UTC 归日）', () => {
  assert.equal(utcDateKey(new Date('2026-08-28T23:30:00Z')), '2026-08-28')
  // UTC 2026-01-01T00:30 = LA 2025-12-31 16:30 → 按 UTC 归 2026-01-01
  assert.equal(utcDateKey(new Date('2026-01-01T00:30:00-08:00')), '2026-01-01')
})

test('parseLensFromText: 三种记录格式（LENS N / LENS=N / LENS: N）', () => {
  assert.equal(parseLensFromText('# 治理 run — LENS 2（架构）'), 2)
  assert.equal(parseLensFromText('领取池空 → 治理模式。LENS=5 美工透镜'), 5)
  assert.equal(parseLensFromText('- LENS: 0（PM）'), 0)
})

test('parseLensFromText: 无 LENS 记录 → null', () => {
  assert.equal(parseLensFromText('# 治理 run\n今日全绿，无 finding。'), null)
  assert.equal(parseLensFromText(''), null)
})

test('parseLensFromText: 取首个命中（标题行优先于正文引用）', () => {
  const text = '# 治理 run — LENS 3（工程）\n正文提到 LENS=6 双向回顾契约。'
  assert.equal(parseLensFromText(text), 3)
})

test('parseLensFromText: 多位数尾随数字不误匹配（LENS=12 ≠ 1）', () => {
  assert.equal(parseLensFromText('LENS=12 架构'), null)
})

test('parseLensFromText: 值域钳制 [0-6]，7-9 不匹配', () => {
  assert.equal(parseLensFromText('LENS=7'), null)
  assert.equal(parseLensFromText('LENS=9'), null)
  assert.equal(parseLensFromText('LENS=6'), 6)
})

// lensesUsedToday：fixture 临时目录
function makeLogFixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'gov-preflight-'))
  const dayDir = join(root, '2026-08-28')
  mkdirSync(dayDir, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dayDir, name), content, 'utf8')
  }
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, dayDir }
}

test('lensesUsedToday: 多文件多格式提取已用透镜集合', (t) => {
  const { root } = makeLogFixture(t, {
    'gov-aaa.md': '# 治理 run — LENS 2（架构）\n',
    'gov-bbb.md': 'LENS=2 架构透镜\n',
    'gov-ccc.md': '- LENS: 5（美工）\n',
    'gov-ddd.md': '无透镜记录的日志\n',
  })
  const used = lensesUsedToday(root, '2026-08-28')
  assert.ok(used instanceof Set)
  assert.deepEqual([...used].sort(), [2, 5])
})

test('lensesUsedToday: 排除当前 RUN_ID 自身日志', (t) => {
  const { root } = makeLogFixture(t, {
    'gov-aaa-xyz-123.md': '# 治理 run — LENS 2（架构）\n',
    'gov-bbb-xyz-456.md': 'LENS=5\n',
  })
  const used = lensesUsedToday(root, '2026-08-28', { excludeRunId: 'bbb-xyz-456' })
  assert.deepEqual([...used].sort(), [2])
})

test('lensesUsedToday: 只认 gov-*.md，忽略 boot/claim/worktree 脚本等杂项', (t) => {
  const { root } = makeLogFixture(t, {
    'gov-aaa.md': 'LENS=1\n',
    'boot-xyz.md': 'LENS=4\n',
    'claim-xyz.md': 'LENS=5\n',
    'gov-worktree-xyz.mjs': 'LENS=6\n',
  })
  const used = lensesUsedToday(root, '2026-08-28')
  assert.deepEqual([...used].sort(), [1])
})

test('lensesUsedToday: 目录不存在 → 空 Set（fail-open）', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gov-preflight-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const used = lensesUsedToday(root, '2099-01-01')
  assert.ok(used instanceof Set)
  assert.equal(used.size, 0)
})

test('lensesUsedToday: logRoot 缺失/非法 → 空 Set（fail-open）', () => {
  const used = lensesUsedToday('', '2026-08-28')
  assert.equal(used.size, 0)
})

// ---- #1094：治理 run 互斥守卫——open 治理 PR 探测（head 前缀 chore/docs-）----

test('findGovernancePrs: head 前缀 chore/docs- 命中', () => {
  const prs = [
    { number: 1088, title: 'chore(docs): 治理第十二巡', headRefName: 'chore/docs-20260828-lens2-gov-abc', url: 'https://example/pr/1088' },
  ]
  const hit = findGovernancePrs(prs)
  assert.equal(hit.length, 1)
  assert.equal(hit[0].number, 1088)
})

test('findGovernancePrs: 非治理分支不误伤（feat/fix/chore-其他/chore-docs 无尾横线）', () => {
  const prs = [
    { number: 1, title: 'feat', headRefName: 'feat/2026-08-28-x-y' },
    { number: 2, title: 'fix', headRefName: 'fix/2026-08-28-x-y' },
    { number: 3, title: 'chore 非 docs', headRefName: 'chore/skills-20260828-x' },
    { number: 4, title: '前缀相近但非治理', headRefName: 'x/chore/docs-20260828' },
    { number: 5, title: '缺尾横线', headRefName: 'chore/docs' },
  ]
  assert.deepEqual(findGovernancePrs(prs).map((p) => p.number), [])
})

test('findGovernancePrs: 多个治理 PR 全部命中且保序', () => {
  const prs = [
    { number: 10, title: 'a', headRefName: 'chore/docs-20260827-a' },
    { number: 11, title: 'b', headRefName: 'feat/2026-08-27-b' },
    { number: 12, title: 'c', headRefName: 'chore/docs-20260828-c' },
  ]
  assert.deepEqual(findGovernancePrs(prs).map((p) => p.number), [10, 12])
})

test('findGovernancePrs: 非数组/数组含畸形元素容错（fail-closed 为空不抛）', () => {
  assert.deepEqual(findGovernancePrs(undefined), [])
  assert.deepEqual(findGovernancePrs(null), [])
  assert.deepEqual(findGovernancePrs('nope'), [])
  assert.deepEqual(findGovernancePrs([null, {}, { headRefName: 42 }, { headRefName: 'chore/docs-x' }]).length, 1)
})

test('formatGovernanceBusy: busy 文案含标记词与 PR 清单行', () => {
  const hit = [
    { number: 1088, title: 'chore(docs): 治理第十二巡', headRefName: 'chore/docs-20260828-a', url: 'https://example/pr/1088' },
  ]
  const text = formatGovernanceBusy(hit)
  assert.match(text, /governance-busy/)
  assert.match(text, /#1088/)
  assert.match(text, /chore\(docs\): 治理第十二巡/)
  assert.match(text, /https:\/\/example\/pr\/1088/)
})

// ---- #1303：量别判定（全量/增量）+ 透镜全量结论覆盖 + 轻量化豁免前提 ----

// parseLensScopeFromText：LENS 记录行的显式量别词判定（行内优先于全文，歧义保守取增量）
test('parseLensScopeFromText: LENS 行含「全量」→ full', () => {
  assert.equal(parseLensScopeFromText('# 治理 run LENS=4（安全透镜，全量巡检）'), 'full')
  assert.equal(parseLensScopeFromText('本 run 为用户点名的全量透镜巡检（LENS=4 安全）'), 'full')
})

test('parseLensScopeFromText: LENS 行含「增量」或「轻量化」→ incremental', () => {
  assert.equal(parseLensScopeFromText('LENS=3（工程，轻量化增量巡）'), 'incremental')
  assert.equal(parseLensScopeFromText('# 治理 run LENS=5（美工透镜，轻量化）'), 'incremental')
  assert.equal(parseLensScopeFromText('LENS=0（PM 透镜，同日重复轻量化）'), 'incremental')
})

test('parseLensScopeFromText: LENS 行只有「全量」、正文他处引用「轻量化增量」→ full（行内优先，不受正文引用干扰）', () => {
  const text = [
    '# 治理 run — LENS=4（全量巡检）',
    '## 目标',
    '- 用户质疑当日治理循环退化（18 轮几乎全为轻量化增量、非工程透镜全天零产出）→ 本 run 全量',
  ].join('\n')
  assert.equal(parseLensScopeFromText(text), 'full')
})

test('parseLensScopeFromText: 首个 LENS 行引用他人「轻量化增量」+ 同行含「全量」→ incremental（2026-08-29 -fullscan 实证形态，歧义保守）', () => {
  const text = [
    '## 目标',
    '- 用户质疑当日治理循环退化（18 轮几乎全为 LENS=3 轻量化增量、非工程透镜全天零产出）→ 本 run 为用户点名的全量透镜巡检（LENS=4 安全）',
  ].join('\n')
  assert.equal(parseLensScopeFromText(text), 'incremental')
})

test('parseLensScopeFromText: LENS 行同含「全量」与「增量/轻量化」→ incremental（歧义保守，宁多跑不误豁免）', () => {
  assert.equal(parseLensScopeFromText('LENS=3 轻量化增量、对照全量结论复核'), 'incremental')
})

test('parseLensScopeFromText: LENS 行无量别词 → 全文回退（全文有全量且无增量词 → full）', () => {
  const text = '# 治理 run LENS=4（工程透镜）\n## 巡检结论\n全量扫描 CI 配置，无 finding。'
  assert.equal(parseLensScopeFromText(text), 'full')
})

test('parseLensScopeFromText: LENS 行与全文均无量别词 → incremental（存量无标记日志保守默认）', () => {
  assert.equal(parseLensScopeFromText('# 治理 run LENS=4（工程透镜）—— jackzz-39000\n## 交付: none'), 'incremental')
  assert.equal(parseLensScopeFromText('LENS=2\n'), 'incremental')
})

test('parseLensScopeFromText: 无 LENS 记录 → null', () => {
  assert.equal(parseLensScopeFromText('# 治理 run\n今日全绿。'), null)
  assert.equal(parseLensScopeFromText(''), null)
})

// lensCoverageToday：双集合（used=用过 / fullScan=有全量结论）
test('lensCoverageToday: 增量/全量日志分类入双集合', (t) => {
  const { root } = makeLogFixture(t, {
    'gov-aaa.md': '# 治理 run — LENS 2（架构，轻量化增量巡）\n',
    'gov-bbb.md': 'LENS=4（安全，全量巡检）\n',
    'gov-ccc.md': 'LENS=2（架构，全量）\n',
    'gov-ddd.md': '无透镜记录\n',
  })
  const { used, fullScan } = lensCoverageToday(root, '2026-08-28')
  assert.deepEqual([...used].sort(), [2, 4])
  assert.deepEqual([...fullScan].sort(), [2, 4])
})

test('lensCoverageToday: 增量用过不产生全量结论（缺陷①核心——全量项不豁免）', (t) => {
  const { root } = makeLogFixture(t, {
    'gov-aaa.md': 'LENS=3（工程，轻量化增量巡）\n',
    'gov-bbb.md': 'LENS=3 工程透镜，增量扫描\n',
  })
  const { used, fullScan } = lensCoverageToday(root, '2026-08-28')
  assert.deepEqual([...used], [3])
  assert.equal(fullScan.size, 0)
})

test('lensCoverageToday: 排除当前 RUN_ID + 非 gov 文件忽略 + 目录缺失 fail-open', (t) => {
  const { root } = makeLogFixture(t, {
    'gov-aaa-xyz-123.md': 'LENS=2（全量）\n',
    'gov-bbb-xyz-456.md': 'LENS=5（增量）\n',
    'boot-xyz.md': 'LENS=6（全量）\n',
  })
  const cov = lensCoverageToday(root, '2026-08-28', { excludeRunId: 'bbb-xyz-456' })
  assert.deepEqual([...cov.used], [2])
  assert.deepEqual([...cov.fullScan], [2])
  const missing = lensCoverageToday(root, '2099-01-01')
  assert.equal(missing.used.size, 0)
  assert.equal(missing.fullScan.size, 0)
})

// formatLensSummary：--lens-used-today JSON 形态（repeat := 7 透镜全量结论齐备）
test('formatLensSummary: repeat=true 当且仅当日 7 透镜均有全量结论', () => {
  const all = formatLensSummary('2026-08-29', new Set([0, 1, 2]), new Set([0, 1, 2, 3, 4, 5, 6]), 3)
  // #1348：lastFullAt 缺席的饱和调用 stalest fail-safe 回落 baseLens
  assert.deepEqual(all, { date: '2026-08-29', used: [0, 1, 2], fullScan: [0, 1, 2, 3, 4, 5, 6], baseLens: 3, repeat: true, stalest: 3 })
  const part = formatLensSummary('2026-08-29', new Set([0, 1, 2, 3]), new Set([3]), 3)
  assert.equal(part.repeat, false)
  assert.equal(part.stalest, null)
  assert.deepEqual(part.fullScan, [3])
})

// computeLens 语义升级（#1303）：输入集 = 当日已有全量结论的透镜
test('computeLens(#1303): 当日 7 透镜全被增量用过但 fullScan 空 → 仍返回 base（本 run 须全量，不固定轻量增量）', (t) => {
  const { root } = makeLogFixture(t, {
    'gov-a1.md': 'LENS=0（增量）\n', 'gov-a2.md': 'LENS=1（增量）\n', 'gov-a3.md': 'LENS=2（增量）\n',
    'gov-a4.md': 'LENS=3（增量）\n', 'gov-a5.md': 'LENS=4（增量）\n', 'gov-a6.md': 'LENS=5（增量）\n',
    'gov-a7.md': 'LENS=6（增量）\n',
  })
  const { fullScan } = lensCoverageToday(root, '2026-08-28')
  assert.equal(fullScan.size, 0)
  const now = new Date('2026-08-28T06:00:00Z')
  const base = dayOfYearUTC(now) % 7
  assert.equal(computeLens(now, fullScan), base)
})

test('computeLens(#1303): 仅一透镜有全量结论 → 轮到首个无全量结论的透镜做全量（透镜号用过不算数）', (t) => {
  const now = new Date('2026-08-28T06:00:00Z')
  const base = dayOfYearUTC(now) % 7
  const { root } = makeLogFixture(t, {
    'gov-a1.md': `LENS=${base}（全量）\n`,
    'gov-a2.md': `LENS=${(base + 1) % 7}（增量）\n`,
  })
  const { used, fullScan } = lensCoverageToday(root, '2026-08-28')
  assert.deepEqual([...used].sort(), [base, (base + 1) % 7].sort((a, b) => a - b))
  assert.deepEqual([...fullScan], [base])
  // base+1 虽被增量用过，但无全量结论 → 轮到它做全量
  assert.equal(computeLens(now, fullScan), (base + 1) % 7)
})

// #1348：找事做义务不可跳过——7 透镜全量结论齐备（饱和）后回落 stalest（距上次全量最久）
// 而非固定 base；增量窗口空时治理 run 仍有具透镜可巡，exit clean 须本 run 巡检证据支撑。
test('pickGovernanceLens: 未饱和时与 computeLens 首个未覆盖一致', () => {
  const now = new Date('2026-08-29T12:00:00Z')
  const base = dayOfYearUTC(now) % 7
  const fullScan = new Set([base, (base + 1) % 7])
  const lastFullAt = new Map([[base, 1000], [(base + 1) % 7, 2000]])
  assert.equal(pickGovernanceLens(base, fullScan, lastFullAt), (base + 2) % 7)
})

test('pickGovernanceLens: 饱和时回落 stalest（lastFullAt 最旧）', () => {
  const base = 3
  const fullScan = new Set([0, 1, 2, 3, 4, 5, 6])
  const lastFullAt = new Map([[0, 5000], [1, 3000], [2, 9000], [3, 1000], [4, 7000], [5, 8000], [6, 6000]])
  assert.equal(pickGovernanceLens(base, fullScan, lastFullAt), 3) // 1000 最旧
})

test('pickGovernanceLens: 饱和且 mtime 并列时取较小透镜号（确定性）', () => {
  const base = 5
  const fullScan = new Set([0, 1, 2, 3, 4, 5, 6])
  const lastFullAt = new Map([[2, 4000], [4, 4000], [0, 9000], [1, 8000], [3, 7000], [5, 6000], [6, 5000]])
  assert.equal(pickGovernanceLens(base, fullScan, lastFullAt), 2)
})

test('pickGovernanceLens: 饱和但 lastFullAt 缺数据时回落 base（fail-safe）', () => {
  const base = 4
  const fullScan = new Set([0, 1, 2, 3, 4, 5, 6])
  assert.equal(pickGovernanceLens(base, fullScan, new Map()), 4)
  assert.equal(pickGovernanceLens(base, fullScan, undefined), 4)
})

test('lensCoverageToday: lastFullAt 取该透镜全量日志的最新 mtime，增量不入账', (t) => {
  const { root, dayDir } = makeLogFixture(t, {
    'gov-a1.md': 'LENS 2（架构，全量巡检）\n',
    'gov-a2.md': 'LENS 2（架构，全量）\n',
    'gov-a3.md': 'LENS 2（架构，轻量化增量）\n',
    'gov-b1.md': 'LENS 4（安全，全量巡检）\n',
  })
  const T = (h) => new Date(Date.UTC(2026, 7, 28, h, 0, 0))
  utimesSync(join(dayDir, 'gov-a1.md'), T(1), T(1))
  utimesSync(join(dayDir, 'gov-a2.md'), T(9), T(9)) // LENS 2 的最新全量
  utimesSync(join(dayDir, 'gov-a3.md'), T(23), T(23)) // 增量最新但不入账
  utimesSync(join(dayDir, 'gov-b1.md'), T(5), T(5))
  const { lastFullAt } = lensCoverageToday(root, '2026-08-28')
  assert.equal(lastFullAt.get(2), T(9).getTime())
  assert.equal(lastFullAt.get(4), T(5).getTime())
  assert.equal(lastFullAt.size, 2)
})

test('formatLensSummary: stalest 字段——未饱和为 null，饱和为 stalest 透镜', () => {
  const unsat = formatLensSummary('2026-08-28', new Set([0, 1]), new Set([0]), 3, new Map([[0, 1000]]))
  assert.equal(unsat.stalest, null)
  const sat = formatLensSummary('2026-08-28', new Set([0, 1, 2, 3, 4, 5, 6]), new Set([0, 1, 2, 3, 4, 5, 6]), 3,
    new Map([[0, 5000], [1, 3000], [2, 9000], [3, 1000], [4, 7000], [5, 8000], [6, 6000]]))
  assert.equal(sat.stalest, 3)
  assert.equal(sat.repeat, true)
})
