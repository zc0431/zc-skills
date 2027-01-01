// finalize-log.mjs #512 buildBatchLine 纯函数单测（node --test，零依赖）。
// 运行：node --test .agents/skills/idd/scripts/deliver/finalize-log.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBatchLine, countPRLines, classifyOutcome, extractClosingRefs, deliverPlaceholderState, leftoverState, testSectionState, researchSectionState, buildMetricRecord } from './finalize-log.mjs'

test('buildBatchLine: BOTH 设且 i≥1/n≥2/i≤n 输出 batch 行', () => {
  assert.equal(buildBatchLine('2', '3'), '- batch: 2/3\n')
  assert.equal(buildBatchLine('1', '2'), '- batch: 1/2\n')
  assert.equal(buildBatchLine('5', '5'), '- batch: 5/5\n')
})

test('buildBatchLine: N=1 / 单 issue 不输出（backward compat）', () => {
  assert.equal(buildBatchLine('1', '1'), '')
})

test('buildBatchLine: 未设 I 或未设 N 不输出', () => {
  assert.equal(buildBatchLine('', '3'), '')
  assert.equal(buildBatchLine('2', ''), '')
  assert.equal(buildBatchLine(undefined, '3'), '')
  assert.equal(buildBatchLine('2', undefined), '')
})

test('buildBatchLine: 非整数不输出（防 agent 误传 "abc"）', () => {
  assert.equal(buildBatchLine('abc', '3'), '')
  assert.equal(buildBatchLine('2', 'xyz'), '')
  assert.equal(buildBatchLine('2.5', '3'), '') // 浮点
  assert.equal(buildBatchLine('2', '3.5'), '')
})

test('buildBatchLine: i=0 或 i>n 不输出（防 agent 越界）', () => {
  assert.equal(buildBatchLine('0', '3'), '')
  assert.equal(buildBatchLine('-1', '3'), '')
  assert.equal(buildBatchLine('4', '3'), '') // i > n
  assert.equal(buildBatchLine('2', '0'), '') // n = 0
})

// #489 宽容 PR 行识别（markdown 加粗/斜体/代码标记变体）—— 见 finalize-log.mjs countPRLines
test('countPRLines: 基础 `- PR: https?://...` 形态（向后兼容）', () => {
  assert.equal(countPRLines('- PR: https://github.com/foo/bar/pull/123'), 1)
})
test('countPRLines: 加粗 `- **PR**: ...` 形态', () => {
  assert.equal(countPRLines('- **PR**: https://github.com/foo/bar/pull/123'), 1)
})
test('countPRLines: 斜体 `- *PR*: ...` 形态', () => {
  assert.equal(countPRLines('- *PR*: https://github.com/foo/bar/pull/123'), 1)
})
test('countPRLines: 代码标记 `` - `PR`: ... `` 形态', () => {
  assert.equal(countPRLines('- `PR`: https://github.com/foo/bar/pull/123'), 1)
})
test('countPRLines: 无冒号 `- PR https?://...` 形态', () => {
  assert.equal(countPRLines('- PR https://github.com/foo/bar/pull/123'), 1)
})
test('countPRLines: 缩进 `  - PR: ...` 形态', () => {
  assert.equal(countPRLines('  - PR: https://github.com/foo/bar/pull/123'), 1)
})
test('countPRLines: 星号列表 `* PR: ...` 形态', () => {
  assert.equal(countPRLines('* PR: https://github.com/foo/bar/pull/123'), 1)
})
test('countPRLines: 空文本 / null / undefined 返回 0', () => {
  assert.equal(countPRLines(''), 0)
  assert.equal(countPRLines(null), 0)
  assert.equal(countPRLines(undefined), 0)
})
test('countPRLines: 多行日志只数真 PR 行（忽略占位）', () => {
  const log = [
    '## 交付',
    '- PR: https://github.com/foo/bar/pull/123',
    '- PR: 无（#308 备份分支 run）',
    '- 验收: 3/3 green',
    '',
  ].join('\n')
  assert.equal(countPRLines(log), 1)
})
test('countPRLines: 多 PR 行计数正确', () => {
  const log = [
    '## 交付',
    '- PR: https://github.com/foo/bar/pull/1',
    '- **PR**: https://github.com/foo/bar/pull/2',
    '- *PR*: https://github.com/foo/bar/pull/3',
  ].join('\n')
  assert.equal(countPRLines(log), 3)
})

// #489 段外守门——classifyOutcome 只认「## 交付」段内的 PR 行；「## 拦截」/「## 任务」段内同形态不算交付
test('classifyOutcome: 段内加粗 PR 行应判为 delivered（#489 主修复）', () => {
  const log = [
    '## 目标',
    'fix xxx',
    '## 任务',
    'xxx',
    '## 交付',
    '- **PR**: https://github.com/foo/bar/pull/487',
    '- 验收: 3/3 green',
    '## 拦截',
    'none',
  ].join('\n')
  assert.equal(classifyOutcome(log), 'delivered')
})
test('classifyOutcome: 段内加粗 PR 行 prs_opened 计数正确', () => {
  // 通过 classifyOutcome 间接验证 prCount 路径——后者复用 countPRLines
  const log = [
    '## 交付',
    '- **PR**: https://github.com/foo/bar/pull/487',
    '- *PR*: https://github.com/foo/bar/pull/488',
    '## 拦截',
    'none',
  ].join('\n')
  assert.equal(classifyOutcome(log), 'delivered')
  assert.equal(countPRLines(log), 2)
})
test('classifyOutcome: PR 行只在「## 拦截」段（无「## 交付」）仍判 intercepted', () => {
  const log = [
    '## 拦截',
    '- **PR**: https://github.com/foo/bar/pull/487',
  ].join('\n')
  assert.equal(classifyOutcome(log), 'intercepted')
})
test('classifyOutcome: 任务段提了 PR url 但无「## 交付」段 → 任务段 PR 不翻案交付标记', () => {
  // 任务段出现的 PR url（如「见 PR #487」历史引用）不构成交付标记——
  // countPRLines 仍会数到该行，但 classifyOutcome 的 inDeliver 守门让 交付段 deliverBody 为空，
  // 无 PR 标记 + 「## 拦截 none」 → 按既有契约判 delivered（无拦截 = 交付完结）
  const log = [
    '## 任务',
    '- Issue: #489 (见 PR #487)',
    '## 拦截',
    'none',
  ].join('\n')
  assert.equal(classifyOutcome(log), 'delivered')
})
test('classifyOutcome: 任务段 PR url + 真拦截 → intercepted（任务段 PR 不翻案）', () => {
  const log = [
    '## 任务',
    '- Issue: #489 (见 PR #487)',
    '## 拦截',
    'verify 三连红，详见 log',
  ].join('\n')
  assert.equal(classifyOutcome(log), 'intercepted')
})
// ===== #764：占位 PR 行误判 outcome=intercepted / prs_opened=0 修复 =====
// 全行关闭关键字（deliver.mjs 成功开 PR 后追加的锚点）提取
test('extractClosingRefs: 提取全行 Closes/Fixes/Resolves 号并去重', () => {
  const log = [
    '## 交付',
    '- PR: 待 deliver 后回填',
    '',
    'Closes #764',
    'Closes #764',
    'Fixes #12',
    'Resolves #999',
  ].join('\n')
  assert.deepEqual(extractClosingRefs(log), [764, 12, 999])
})
test('extractClosingRefs: 行内提及/Refs 不算交付锚点（#350 纯提及教训）', () => {
  const log = [
    '- 见 PR #487，Refs #123，Fixes:前缀变体行内 (#9)',
    'Resolved #5', // 非 Resolves 拼写
    'closes #77', // 小写整行也命中
  ].join('\n')
  assert.deepEqual(extractClosingRefs(log), [77])
})
test('extractClosingRefs: 空输入返回空数组', () => {
  assert.deepEqual(extractClosingRefs(''), [])
  assert.deepEqual(extractClosingRefs(null), [])
})

// classifyOutcome 恢复路径：交付段占位 + 全行 Closes → delivered
test('classifyOutcome: 交付段占位 + 日志含全行 Closes → delivered（#764 主场景）', () => {
  const log = [
    '## 目标',
    'fix finalize-log',
    '## 任务',
    '- Issue: #764',
    '## 交付',
    '- PR: 待 deliver 后回填',
    '- 验收: 3/3 green',
    '',
    'Closes #764',
    '## 拦截',
    'none',
  ].join('\n')
  assert.equal(classifyOutcome(log), 'delivered')
})
test('classifyOutcome: 占位 + 真「## 拦截」内容 → intercepted（占位不翻案真拦截）', () => {
  const log = [
    '## 交付',
    '- PR: 待 deliver 后回填',
    '## 拦截',
    'verify 三连红',
  ].join('\n')
  assert.equal(classifyOutcome(log), 'intercepted')
})

// 占位误判检测（纯函数）：交付段含占位 + 无 PR 事实 + 无拦截内容 → CLI 非零退出
test('deliverPlaceholderState: 占位 + 无 Closes/--pr 且未判拦截 → misjudged', () => {
  const log = [
    '## 交付',
    '- PR: 待 deliver 后回填',
    '- 验收: 3/3 green',
    '## 拦截',
    'none',
  ].join('\n')
  assert.equal(deliverPlaceholderState(log), 'misjudged')
})
test('deliverPlaceholderState: 占位 + 真拦截 → intercepted（不触发非零退出提示）', () => {
  const log = [
    '## 交付',
    '- PR: 待 deliver 后回填',
    '## 拦截',
    'body-scan 命中',
  ].join('\n')
  assert.equal(deliverPlaceholderState(log), 'intercepted')
})
test('deliverPlaceholderState: 占位 + 全行 Closes 可恢复 → recovered', () => {
  const log = [
    '## 交付',
    '- PR: 待 deliver 后回填',
    '',
    'Closes #764',
  ].join('\n')
  assert.equal(deliverPlaceholderState(log), 'recovered')
})
test('deliverPlaceholderState: 无占位正常日志 → clean', () => {
  const log = [
    '## 交付',
    '- PR: https://github.com/foo/bar/pull/1',
    '## 拦截',
    'none',
  ].join('\n')
  assert.equal(deliverPlaceholderState(log), 'clean')
})

// ===== #873：遗留项强制落账机检——「## 遗留」非空时必须含 #N issue 引用 =====
test('leftoverState: 无「## 遗留」段 → left=0（治理/拦截 run 不受影响）', () => {
  const log = ['## 目标', 'x', '## 拦截', 'none'].join('\n')
  assert.deepEqual(leftoverState(log), { left: 0, refs: [] })
})
test('leftoverState: 「遗留: 无」/ none 占位 → left=0', () => {
  assert.deepEqual(leftoverState('## 遗留\n无'), { left: 0, refs: [] })
  assert.deepEqual(leftoverState('## 遗留\nnone'), { left: 0, refs: [] })
  assert.deepEqual(leftoverState('## 遗留: none'), { left: 0, refs: [] })
})
test('leftoverState: 真实遗留条目含 #N 引用 → left 计数 + refs 提取去重', () => {
  const log = ['## 遗留', '- KMS 迁移未做，见 #871', '- 另一个遗留 #871 与 #872'].join('\n')
  assert.deepEqual(leftoverState(log), { left: 2, refs: [871, 872] })
})
test('leftoverState: 真实遗留条目无 #N 引用 → refs 为空（CLI 应拦截）', () => {
  const log = ['## 遗留', '- KMS 迁移仅写在 PR 描述里', '- 另一个遗留项'].join('\n')
  assert.deepEqual(leftoverState(log), { left: 2, refs: [] })
})
test('leftoverState: 段止于下一个 ## 标题（不吞后续小节）', () => {
  const log = ['## 遗留', '- 遗留甲 #801', '## 单行总结', '📋 done'].join('\n')
  assert.deepEqual(leftoverState(log), { left: 1, refs: [801] })
})
test('leftoverState: null/空输入安全', () => {
  assert.deepEqual(leftoverState(''), { left: 0, refs: [] })
  assert.deepEqual(leftoverState(null), { left: 0, refs: [] })
})


// ---- #1849：交付 run 的「## 测试」小节机检 ----
test('#1849 有 PR 行则要求 ## 测试 段且含场景引用', () => {
  const log = ['## 交付', '- PR: https://github.com/x/y/pull/1', '## 测试', '- #TOPIC-01 → apps/web/test/topic.test.mjs 绿', ''].join('\n')
  const r = testSectionState(log)
  assert.equal(r.required, true)
  assert.equal(r.present, true)
  assert.equal(r.ok, true)
})

test('#1849 缺 ## 测试 段 → ok=false', () => {
  const log = ['## 交付', '- PR: https://github.com/x/y/pull/1', ''].join('\n')
  assert.equal(testSectionState(log).ok, false)
})

// #66/M7 回归：finalize-log 自己建议的 n/a 文案必须过自己机检——旧建议
// 「n/a: 无矩阵+回填遗留 #N」既无 #X-N 形态引用也无「场景」字样，agent 照建议
// 写仍被拒（死循环）；新建议含「场景」字样方可通过
test('#66 测试段 n/a 文案机检自洽：旧建议文案被拒、新建议文案通过', () => {
  const oldAdvice = ['## 交付', '- PR: https://github.com/x/y/pull/1', '## 测试', 'n/a: 无矩阵+回填遗留 #12', ''].join('\n')
  assert.equal(testSectionState(oldAdvice).ok, false, '旧建议文案（无「场景」字样）应被拒——这正是 M7 死循环根因')
  const newAdvice = ['## 交付', '- PR: https://github.com/x/y/pull/1', '## 测试', 'n/a: 无场景矩阵+回填遗留 #12', ''].join('\n')
  assert.equal(testSectionState(newAdvice).ok, true, '新建议文案（含「场景」）应通过')
})

test('#1849 治理 run（无 PR 行）不要求', () => {
  const r = testSectionState('## 交付: none — exit clean\n')
  assert.equal(r.required, false)
  assert.equal(r.ok, true)
})

// ---- 方案调研小节机检（EXEC §4.0：不调研也要说明，否定调研优先方案必须留痕）----
test('researchSectionState: spec-driven / 治理 run（n/a 前缀整段）不要求', () => {
  assert.deepEqual(researchSectionState('## 自定 PRD\nn/a（spec-driven）'), { required: false, present: false, ok: true })
  assert.deepEqual(researchSectionState('## 自定 PRD\nn/a（治理）'), { required: false, present: false, ok: true })
  assert.deepEqual(researchSectionState('## 自定 PRD\n'), { required: false, present: false, ok: true })
})

test('researchSectionState: 自拟 PRD 含 ### 方案调研 + 实质结论 → ok', () => {
  const log = ['## 自定 PRD', '背景：…', '### 方案调研', '- 官方文档 v7（取证 2026-09-14）：标准形态 X', '- 否定理由：本仓约束 Y 不适配，采自拟方案 Z', ''].join('\n')
  const r = researchSectionState(log)
  assert.equal(r.required, true)
  assert.equal(r.present, true)
  assert.equal(r.ok, true)
})

test('researchSectionState: 列表行单行形态 `- 方案调研：n/a（理由）` → ok', () => {
  const log = ['## 自定 PRD', '背景：…', '- 方案调研：n/a（纯文案修改，无选型面）', ''].join('\n')
  assert.equal(researchSectionState(log).ok, true)
})

test('researchSectionState: n/a（理由）单行小节 → ok', () => {
  const log = ['## 自定 PRD', '### 方案调研', 'n/a（纯文案修改，无选型面）', ''].join('\n')
  assert.equal(researchSectionState(log).ok, true)
})

test('researchSectionState: 缺小节 → 拦截（不调研也无说明）', () => {
  const log = ['## 自定 PRD', '背景：…', '目标：…', ''].join('\n')
  const r = researchSectionState(log)
  assert.equal(r.required, true)
  assert.equal(r.present, false)
  assert.equal(r.ok, false)
})

test('researchSectionState: 裸 n/a 无理由 → 拦截', () => {
  const log = ['## 自定 PRD', '### 方案调研', 'n/a', ''].join('\n')
  assert.equal(researchSectionState(log).ok, false)
})

test('researchSectionState: 行中随意提及「方案调研」不算小节（防假绿）→ 拦截', () => {
  const log = ['## 自定 PRD', '详见方案调研章节（外部文档）。', ''].join('\n')
  assert.equal(researchSectionState(log).ok, false)
})

test('researchSectionState: 小节内容止于下一个标题（不吞后续小节）', () => {
  const log = ['## 自定 PRD', '### 方案调研', 'n/a（bugfix 修复，无新选型）', '### 风险', '无', ''].join('\n')
  assert.equal(researchSectionState(log).ok, true)
  const empty = ['## 自定 PRD', '### 方案调研', '### 风险', '无', ''].join('\n')
  assert.equal(researchSectionState(empty).ok, false)
})

test('researchSectionState: null/空输入安全', () => {
  assert.deepEqual(researchSectionState(''), { required: false, present: false, ok: true })
  assert.deepEqual(researchSectionState(null), { required: false, present: false, ok: true })
})

// ---- #1852：run 级度量记录 ----
test('#1852 buildMetricRecord：outcome/prs/intercepted/leftover 结构化', () => {
  const log = ['## 交付', '- PR: https://github.com/x/y/pull/9', '## 测试', '- #TOPIC-01 绿', '## 遗留', '- 待办 #12', ''].join('\n')
  const rec = buildMetricRecord({ logText: log, now: 0 })
  assert.equal(rec.outcome, 'delivered')
  assert.equal(rec.prs_opened, 1)
  assert.equal(rec.intercepted, false)
  assert.equal(rec.leftover_left, 1)
  assert.equal(rec.at, new Date(0).toISOString())
})

// ===== 2026-10-22 Action-GO ai-review 收尾 run 实录修复 =====
// 缺陷①：拦截段按 skill 契约写中文「无」时 outcome 误判 intercepted
// （classifyOutcome 此前只认英文 none 前缀；skill 主册 §8 契约：「无」合法）
test('classifyOutcome: 拦截段中文「无」→ delivered（契约 §8：「无」合法）', () => {
  const log = [
    '## 交付',
    '- PR: https://github.com/foo/bar/pull/500',
    '## 拦截',
    '无',
  ].join('\n')
  assert.equal(classifyOutcome(log), 'delivered')
})
test('classifyOutcome: 拦截段「无（环境项说明）」→ delivered', () => {
  const log = ['## 拦截', '无（PG 容器为本 run 专属，无遗留）'].join('\n')
  assert.equal(classifyOutcome(log), 'delivered')
})
test('classifyOutcome: 拦截段「无拦截」→ delivered', () => {
  const log = ['## 拦截', '无拦截'].join('\n')
  assert.equal(classifyOutcome(log), 'delivered')
})
test('classifyOutcome: 真拦截描述「无法获取生产凭证」→ intercepted（「无」前缀不误放行）', () => {
  const log = ['## 拦截', '无法获取生产凭证，已退出'].join('\n')
  assert.equal(classifyOutcome(log), 'intercepted')
})
// 缺陷②：单行多 ref 的合并交付 Closes 行不全提取（此前只认单行单 ref）
test('extractClosingRefs: 单行多 ref（合并交付 Closes #主N, Closes #次M）全提取', () => {
  const log = ['Closes #5524, Closes #5481, Closes #5484, Closes #5459, Closes #5618'].join('\n')
  assert.deepEqual(extractClosingRefs(log), [5524, 5481, 5484, 5459, 5618])
})
test('extractClosingRefs: 行首多 ref 混小写/空格变体', () => {
  const log = ['  closes #11, fixes #22 , resolves #33'].join('\n')
  assert.deepEqual(extractClosingRefs(log), [11, 22, 33])
})
test('extractClosingRefs: 多 ref 行仍拒绝行内提及与 Refs', () => {
  const log = ['Closes #7，另见 Refs #8、PR #9 与 Fixes: 前缀 (#10)'].join('\n')
  assert.deepEqual(extractClosingRefs(log), [7])
})
// 端到端复现：合并交付 run 的日志形态（占位交付段 + 单行多 Closes + 中文无拦截）
test('classifyOutcome: 合并交付日志（单行多 Closes + 中文「无」）→ delivered', () => {
  const log = [
    '## 交付',
    '合并交付（§4.0.1）：',
    '',
    'Closes #5524, Closes #5481, Closes #5484, Closes #5459, Closes #5618',
    '## 拦截',
    '无',
  ].join('\n')
  assert.equal(classifyOutcome(log), 'delivered')
  assert.deepEqual(extractClosingRefs(log), [5524, 5481, 5484, 5459, 5618])
})
