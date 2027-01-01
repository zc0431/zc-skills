// §8 运行日志收尾：单行总结 → 必需小节校验 → 结构化指标块（按此确切顺序）。
// 用法: node finalize-log.mjs <log-file> <issue-number> <summary-line>   （单行总结必须 agent 亲写）
// #350③ 契约：校验失败绝不写文件（历史缺陷曾把错误行写进日志冒充小节，且二次调用被其蒙混通过）；
// 小节判定用精确标题行（^## 名$）而非子串；对已含 metric 的日志拒绝重复收尾（幂等防污染）。
// #379：outcome 判定抽为纯函数 classifyOutcome（none 前缀容忍 + 交付标记优先）并加直跑守卫供 vitest import。
import { dirname, join } from 'node:path'
import {appendFileSync, readFileSync, existsSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const REQUIRED = ['## 目标', '## 任务', '## 自定 PRD', '## 交付', '## 拦截', '## 单行总结']
// 小节存在性：精确标题行；「## 拦截」额外兼容脚本写入的 `## 拦截: <原因>` 形态（guard/deliver 的落账格式）
const hasSection = (text, name) => new RegExp(`^${name}(\\s*:.*)?\\s*$`, 'm').test(text)

/**
 * #489 宽容 PR 行识别（markdown 加粗/斜体/代码标记变体）。
 * 接受：
 *   - `- PR: https?://...`     基础（向后兼容）
 *   - `- **PR**: https?://...` 加粗
 *   - `- *PR*: https?://...`   斜体
 *   - `- \`PR\`: https?://...`  代码标记
 *   - `- PR https?://...`      无冒号
 *   - 任意前导缩进 / `*` 列表符
 * 段外守门由调用方 classifyOutcome 的 inDeliver 标志负责；本函数假定输入已是「## 交付」段。
 * 返回：匹配的 PR 行数（与 prCount 旧实现的 `.length` 语义一致）。
 */
export function countPRLines(text) {
  if (text == null || text === '') return 0
  const re = /^\s*[-*]\s+(?:\*?\*?|`+)?PR(?:\*?\*?|`+)?[:\s]\s*https?:\/\//gim
  return (text.match(re) ?? []).length
}

/**
 * #379 outcome 判定（纯函数，vitest 覆盖 skills-idd-finlog-outcome.test.ts）：
 * - 裸「## 拦截」小节正文：`none` 前缀（含 `none（补充说明…）` 自然写法）= 无拦截；非 none = 拦截
 * - 脚本写入的 `## 拦截: …` 行（guard verify 三连红等瞬态落账）本身算拦截——
 *   但**交付标记优先**：日志含真 PR url（`- PR: https://…`）即 delivered——瞬态故障修复后
 *   照常交付的 run 不被历史拦截行翻案（wenen-34008 实况：PR #402 已合并仍误记 intercepted）。
 *   「- PR: 无（…）」不算交付标记（#308 备份分支 run 形态）。
 * - #489：交付标记识别走 countPRLines，兼容 markdown 加粗/斜体/代码标记变体。
 */
export function classifyOutcome(logText) {
  let bare = '', deliverBody = '', scriptLine = false, inBare = false, inDeliver = false
  for (const line of (logText ?? '').split('\n')) {
    if (/^## /.test(line)) {
      inBare = /^## 拦截\s*$/.test(line)
      inDeliver = /^## 交付/.test(line) // 含治理 run 的 `## 交付: none — exit clean` 形态
      if (/^## 拦截:/.test(line)) scriptLine = true
      continue
    }
    if (inBare) bare += `${line}\n`
    if (inDeliver) deliverBody += `${line}\n`
  }
  const body = bare.trim()
  // 交付标记只认「## 交付」小节内的真 PR 行——任务/评审小节引用的 PR url 不翻案（review b2）
  if (countPRLines(deliverBody) > 0) return 'delivered'
  // #764：deliver.mjs 成功开 PR 后追加的全行 `Closes/Fixes/Resolves #N` 是可恢复的交付事实——
  // 即使「## 交付」段仍为占位行（「待 deliver 后回填」），也不得误判 intercepted。
  if (extractClosingRefs(logText).length > 0) return 'delivered'
  // 无拦截标记：英文 none（#379 起）或中文「无」（skill 契约 §8：无拦截写「无」或
  // 环境项说明）。中文「无」非 \w 字符、\b 不适用——用前瞻收口：「无」+ 行尾 /
  // 括号补充说明 / 「拦截」二字；「无法获取凭证」等真拦截描述不以「无」独立成义。
  const noIntercept = /^none\b/i.test(body) || /^无(?=[（(]|$|拦截)/.test(body)
  return (body && !noIntercept) || scriptLine ? 'intercepted' : 'delivered'
}

/**
 * #764：关闭关键字提取（纯函数）。deliver.mjs 开 PR 成功后向 $LOG 追加
 * 独立一行 `Closes #<N>`（见 deliver.mjs #116 教训路径）——这是日志内可信的交付锚点。
 * **行首**为 `Closes|Fixes|Resolves`（大小写不敏感）的行才计入，同号去重、保持首次出现序；
 * 一行可挂多个 ref（合并交付 PR body 的 `Closes #主N, Closes #次M` 形态，#5645 实录：
 * 此前只认单行单 ref，多 issue 合并交付被漏提取 → prs_opened=0 / outcome 误判 intercepted）。
 * Refs / 行内提及 / 「Fixes: xx (#9)」等变体一律不算（#350：纯提及不构成交付关系）——
 * 关键词后必须紧跟 `#<数字>`，描述性文字不产生 ref。
 * 返回：去重后的 issue 号数组。
 */
export function extractClosingRefs(text) {
  if (text == null || text === '') return []
  const nums = []
  const lineRe = /^[^\S\n]*(?:closes|fixes|resolves)\b[^\n]*/gim
  for (const line of (text.match(lineRe) ?? [])) {
    for (const m of line.matchAll(/(?:closes|fixes|resolves)\s+#(\d+)/gi)) {
      const n = Number(m[1])
      if (!nums.includes(n)) nums.push(n)
    }
  }
  return nums
}

// 占位字样：agent 先写好交付小节、PR url 留待 deliver 后回填的常见写法（含中英文间距变体）
import { hasDeliveryPlaceholder } from '../core/lib.mjs'

/**
 * #764 占位误判检测（纯函数）：当日志无法证明真实 PR 事实时的状态分类——
 * - 'clean'       无占位字样或已有真 PR 行（正常收尾）
 * - 'recovered'   有占位字样但日志含全行 Closes/Fixes/Resolves 锚点，可恢复 delivered + prs 数量
 * - 'intercepted' 有占位字样且日志确有拦截内容（真拦截——不应触发非零退出提示，维持原判定）
 * - 'misjudged'   有占位字样、无任何 PR 证据、也无拦截内容 → CLI 必须 stderr 提示并非零退出，
 *                  杜绝 outcome=delivered / prs_opened=0 的静默误判
 */
export function deliverPlaceholderState(logText, explicitPr = null) {
  const text = logText ?? ''
  if (!hasDeliveryPlaceholder(text)) return 'clean'
  // 已有真 PR 行或显式 --pr——占位字样只是历史叙述，不构成误判风险
  if (countPRLines(text) > 0 || explicitPr != null) return 'clean'
  // 真拦截判定与 classifyOutcome 同款扫描：裸「## 拦截」正文非 none，或脚本写入的「## 拦截: …」行
  const lines = text.split('\n')
  let inBare = false, body = '', scriptLine = false
  for (const line of lines) {
    if (/^## /.test(line)) {
      inBare = /^## 拦截\s*$/.test(line)
      if (/^## 拦截:/.test(line)) scriptLine = true
      continue
    }
    if (inBare) body += `${line}\n`
  }
  const b = body.trim()
  if ((b && !/^none\b/i.test(b)) || scriptLine) return 'intercepted'
  return extractClosingRefs(text).length > 0 || explicitPr != null ? 'recovered' : 'misjudged'
}

/**
 * #1849：交付 run 的「## 测试」小节机检（纯函数）。交付段有真 PR 行（countPRLines>0）时，
 * 日志必须含非占位的「## 测试」段且段内引用 ≥1 个场景 ID（#XXX-ID 形态或「场景」字样）——
 * 用例活体闭环的落账锚点；治理 run（无 PR 行）不要求。
 * 返回 {required, present, ok}。
 */
/** #1852：run 级度量记录（纯函数）——结构化 JSONL 行对象，供机级聚合（治理周报：
 * 一次通过率/拦截率/域分布）。零工具假设：字段全部来自既有日志/ env 事实。 */
export function buildMetricRecord({ logText, explicitPr = null, now = Date.now() } = {}) {
  return {
    at: new Date(now).toISOString(),
    run_id: process.env.RUN_ID ?? 'unknown',
    agent_id: process.env.AGENT_ID ?? 'unknown',
    issue: process.env.ISSUE_N ?? null,
    outcome: explicitPr != null ? 'delivered' : classifyOutcome(logText ?? ''),
    prs_opened: countPRLines(logText ?? '') > 0 ? countPRLines(logText ?? '') : explicitPr ?? extractClosingRefs(logText ?? '').length,
    intercepted: deliverPlaceholderState(logText ?? '') === 'intercepted',
    leftover_left: leftoverState(logText ?? '').left,
  }
}

export function testSectionState(logText) {
  const text = logText ?? ''
  const required = countPRLines(text) > 0
  let inTest = false, body = ''
  for (const line of text.split(/\r?\n/)) {
    if (/^## /.test(line)) {
      if (inTest) break
      inTest = /^## 测试(\s*:.*)?\s*$/.test(line)
      continue
    }
    if (inTest) body += `${line}\n`
  }
  const present = body.trim().length > 0 && !/^n\/a$/i.test(body.trim())
  const hasScenarioRef = /#[A-Z0-9]+-[A-Z0-9-]*\d/.test(body) || /场景/.test(body)
  return { required, present, ok: !required || (present && hasScenarioRef) }
}

/**
 * 方案调研小节机检（纯函数，EXEC §4.0 契约）：自拟 PRD（「## 自定 PRD」正文非 n/a 前缀 =
 * 4.B run）必须含「方案调研」小节；小节内容要么有实质调研结论，要么 `n/a（理由）`——
 * 缺小节 / 裸 n/a 均不通过（不需要调研也必须给出说明，否定调研优先方案必须留痕）。
 * spec-driven / 治理 run（整段 n/a 前缀）不适用。返回 {required, present, ok}。
 */
export function researchSectionState(logText) {
  const text = logText ?? ''
  let inPrd = false, body = ''
  for (const line of text.split(/\r?\n/)) {
    if (/^## /.test(line)) {
      if (inPrd) break
      inPrd = /^## 自定 PRD(\s*:.*)?\s*$/.test(line)
      continue
    }
    if (inPrd) body += `${line}\n`
  }
  const prdBody = body.trim()
  const required = prdBody.length > 0 && !/^n\/a/i.test(prdBody)
  if (!required) return { required, present: false, ok: true }
  // 小节标记：标题/加粗/列表行开头的「方案调研」——行中随意提及不算（防假绿）
  const MARK_RE = /^\s*(?:#{1,6}\s+|\*\*|[-*]\s+)\s*\**方案调研\**/
  const lines = prdBody.split('\n')
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (MARK_RE.test(lines[i])) { start = i; break }
  }
  const present = start >= 0
  let seg = ''
  if (present) {
    const inline = lines[start].replace(MARK_RE, '').replace(/^[：:\s]+/, '')
    const parts = inline ? [inline] : []
    // 段止于下一个小节级标记（标题/加粗）；正文里的列表项是调研内容，不截断
    for (let j = start + 1; j < lines.length; j++) {
      if (/^\s*(?:#{1,6}\s|\*\*)/.test(lines[j])) break
      parts.push(lines[j])
    }
    seg = parts.join('\n').trim()
  }
  // 实质内容 OK；n/a 必须带括注理由（裸 n/a / 空括注拒绝）
  const contentOk = seg.length > 0 && (/^n\/a\s*[（(][^（）()]+[）)]/.test(seg) || !/^n\/a/i.test(seg))
  return { required, present, ok: present && contentOk }
}

/**
 * #873：遗留项落账机检（纯函数）。提取「## 遗留」段（精确标题，含 `## 遗留: …` 形态），返回：
 * - left: 真实遗留条目数（非空、非 无/none 占位 的列表行/正文行）
 * - refs: 段内 `#N` issue 引用（去重，保持首现序）——遗留项落账（deferred 双轨 / 普通 issue）的机检锚点
 * 无该段 / 占位遗留 → { left: 0, refs: [] }；段止于下一个 `## ` 标题。
 */
export function leftoverState(logText) {
  const text = logText ?? ''
  let inLeftover = false, body = ''
  for (const line of text.split('\n')) {
    if (/^## /.test(line)) {
      if (inLeftover) break
      inLeftover = /^## 遗留(\s*:.*)?\s*$/.test(line)
      continue
    }
    if (inLeftover) body += `${line}\n`
  }
  const items = body.split('\n')
    .map((l) => l.replace(/^\s*[-*]\s+/, '').trim())
    .filter((l) => l && !/^无$|^none$/i.test(l))
  const refs = []
  for (const m of body.matchAll(/#(\d+)/g)) {
    const n = Number(m[1])
    if (!refs.includes(n)) refs.push(n)
  }
  return { left: items.length, refs }
}

/**
 * #512 batch 模式 metric 行构造（纯函数）：当且仅当 I/N 都设且 i≥1/n≥2/i≤n 时输出 `- batch: i/N\n`。
 * N=1（默认）/ 未设 / 仅 I 或仅 N / 非整数 / i>n —— 均返回空串以保持 backward compat。
 */
export function buildBatchLine(batchI, batchN) {
  if (!batchI || !batchN) return ''
  const i = Number(batchI), n = Number(batchN)
  if (!Number.isInteger(i) || !Number.isInteger(n)) return ''
  if (i < 1 || n < 2 || i > n) return ''
  return `- batch: ${i}/${n}\n`
}

// argv[1] 必须 realpath 归一后再比：经软链（~/.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 CLI 主流程被静默跳过。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
const isCli = process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href
if (isCli) {
  // #764：支持可选 `--pr <N>` / `--pr=<N>`（位置无关）——显式 PR 号覆盖 classifyOutcome 的推断
  const rawArgs = process.argv.slice(2)
  let explicitPr = null
  const pos = []
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]
    if (a === '--pr') explicitPr = Number(rawArgs[++i])
    else if (a.startsWith('--pr=')) explicitPr = Number(a.slice(5))
    else pos.push(a)
  }
  const [LOG, nArg, summary] = pos
  if (!LOG || !nArg || !summary) { console.error('用法: finalize-log.mjs <log-file> <issue-number> <summary-line> [--pr <N>]'); process.exit(1) }
  if (summary.includes('\n')) { console.error('finalize-log: summary 必须单行'); process.exit(1) }
  if (!existsSync(LOG)) { console.error(`finalize-log: 日志不存在 ${LOG}`); process.exit(1) }
  if (explicitPr != null && (!Number.isInteger(explicitPr) || explicitPr < 1)) { console.error(`finalize-log: --pr 需为正整数，收到 ${rawArgs.join(' ')}`); process.exit(1) }

  const original = readFileSync(LOG, 'utf8')
  if (hasSection(original, '## metric')) { console.error('finalize-log: 日志已收尾（含 metric）——拒绝重复写入'); process.exit(1) }

  // 校验在前、落盘在后：任何缺失只报 stderr，文件保持原样
  const summaryBlock = hasSection(original, '## 单行总结') ? '' : `## 单行总结\n${summary}\n`
  const withSummary = original + summaryBlock
  // #18：缺失章节附填写模板——机检契约（SKILL.md §8）此前未显式化，agent 连续被拒三次才凑齐格式
  const FILL_HINT = {
    '## 自定 PRD': 'spec-driven 也必须写，一行即可：n/a（spec-driven）',
    '## 拦截': '必须存在；无拦截写一行：无（或逐条环境项说明）',
    '## 测试': '逐条「场景 ID→用例位置→结论」；无场景矩阵的域写「n/a: 无场景矩阵+回填遗留 #N」——段内须含「场景」字样或 #X-N 形态引用（#1849）',
    '## 交付': '写 PR url + AC 清单（逐条 ✅/❌）',
    '## 遗留': '写「无」或逐条遗留 + #N issue 引用（#873）',
  }
  for (const section of REQUIRED) {
    if (!hasSection(withSummary, section)) {
      console.error(`finalize-log: required section missing: ${section}（日志未改动）${FILL_HINT[section] ? `——填写：${FILL_HINT[section]}` : ''}`)
      process.exit(1)
    }
  }

  // #764：占位字样且无任何可恢复 PR 事实 → 非零退出提示（日志未改动），不许静默误判
  if (deliverPlaceholderState(withSummary, explicitPr) === 'misjudged') {
    console.error('finalize-log: 「## 交付」段含占位 PR 行且无任何可恢复的 PR 事实——请回填 PR url、确认 deliver.mjs 已追加 Closes #N 行、或用 --pr <N> 显式覆盖后重试')
    process.exit(1)
  }

  // #873：遗留项强制落账机检——「## 遗留」非空且无任何 #N issue 引用 → 非零退出（日志未改动）。
  // 防止 #849 形态的静默丢失：run 自定 AC 全绿正常关闭 issue，遗留项只躺在日志/PR 描述里悬空。
  const leftover = leftoverState(withSummary)
  if (leftover.left > 0 && leftover.refs.length === 0) {
    console.error('finalize-log: 「## 遗留」段非空但未引用任何 issue（#N）——遗留项必须落账（deferred 双轨 / 缺陷或风险类普通 issue）后重试；确无落账项请将「## 遗留」改为「无」')
    process.exit(1)
  }
  // #1849：交付 run 的「## 测试」小节机检——有真 PR 行就必须落「场景 ID→用例→结论」，
  // 用例活体闭环的落账锚点；治理 run（交付 none）不要求
  const testSection = testSectionState(withSummary)
  if (!testSection.ok) {
    console.error(`finalize-log: 交付 run 缺「## 测试」小节或段内无场景引用（#1849）——${FILL_HINT['## 测试']}，后重试`)
    process.exit(1)
  }

  // 方案调研小节机检（EXEC §4.0）：自拟 PRD（## 自定 PRD 非 n/a 前缀）必须含「方案调研」小节；
  // 不需要调研也必须写 n/a（理由）——杜绝「无调研也无说明」与「否定调研优先方案无记录」
  const research = researchSectionState(withSummary)
  if (!research.ok) {
    console.error('finalize-log: 自拟 PRD 缺「方案调研」小节或为裸 n/a（EXEC §4.0）——需要调研写结论（取证日期+适用版本；行业标准/官方规范 > 社区最佳实践 > 自拟；否定调研优先方案必须写明理由与证据），不需要写 n/a（理由）后重试')
    process.exit(1)
  }

  const outcome = explicitPr != null ? 'delivered' : classifyOutcome(withSummary) // #764：显式 --pr 覆盖推断
  // §6.3 真 PR 行计数；#764 回退链：真 PR 行 > 显式 --pr > 全行 Closes 去重数
  const prsOpened = countPRLines(withSummary) > 0
    ? countPRLines(withSummary)
    : explicitPr ?? extractClosingRefs(withSummary).length

  // #512 batch 模式 metric 字段（详见 buildBatchLine）：仅 N>1 时输出 `batch: i/N`
  const batchLine = buildBatchLine(process.env.IDD_BATCH_I, process.env.IDD_BATCH_N)

  appendFileSync(LOG, summaryBlock + [
    '', '## metric',
    `- agent_id: ${process.env.AGENT_ID ?? 'unknown'}`,
    `- run_id: ${process.env.RUN_ID ?? 'unknown'}`,
    `- duration_s: ${Math.floor(Date.now() / 1000) - (Number(process.env.START_TIME) || Math.floor(Date.now() / 1000))}`,
    `- prs_opened: ${prsOpened}`,
    `- outcome: ${outcome}`,
    batchLine,
    '',
  ].join('\n'))
  // #1852：机级度量 JSONL——append-only,治理 run 聚合;失败不影响收尾
  try {
    const rec = buildMetricRecord({ logText: withSummary, explicitPr, now: Date.now() })
    appendFileSync(join(dirname(LOG), 'run-metrics.jsonl'), JSON.stringify(rec) + String.fromCharCode(10))
  } catch { /* 度量非关键路径 */ }
  console.log(`log finalized: ${LOG} (outcome=${outcome}, prs=${prsOpened})`)
}
