// §5.1 业务文档一致性检查（最小集）——LENS=6 与功能 PR 自审都跑。CWD 为仓库根。
// 用法: node prod-consistency.mjs   输出发现清单（无发现则静默退出 0）
// 自动查：① prd.md 状态标记 ② README 表链接有效性。
// 手动抽查（agent 执行）：③ 代码锚点（tech.md 表/字段在代码与迁移中仍存在）
//                        ④ reject 复辟（reject 功能关键词在近期 diff 出现 → 开 issue 提请重裁决）
import {existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { readdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

// 抽取：prd.md 内容是否含「- 状态: <状态>」标记。pure——状态枚举锚定行尾，
// 仅容忍行尾全角括号明细「done（…）」（仓库既有约定，landing/media 等域皆此形态）；
// 逗号式尾注（done, see #123）、空 status、非列表行不命中。
// 冒号全角/半角双收：仓库 prd.md 一律全角「状态：」，旧正则只认半角致 27 域假阳
// （2026-09-23 实测无一域可命中）。
export function hasPrdStatus(content) {
  return /^- 状态[:：]\s*(done|wip|todo|reject)\s*(?:（[^）]*）)?\s*$/m.test(content ?? '')
}

// 抽取：README 中指向业务三件套的相对链接（./<biz>/(prd|spec|tech).md）。pure。
// 允许可选 #anchor（section ref 是 README 表格常用语法）。原正则要求 .md) 紧贴会漏 #section——#529/#531 教训。
export function extractReadmeDocLinks(content) {
  return [...(content ?? '').matchAll(/\]\((\.\/[^)/]+\/(?:prd|spec|tech)\.md)(?:#[^)]*)?\)/g)].map((m) => m[1])
}

// ---- 场景 ID ↔ 测试标记对账（#1751）----
// 场景 ID 形态：<SEG>-<SEG>[-<SEG>...]-NN（全大写段 + 两位数字尾段），如 PAY-NOTIFY-01。
// ID 一经分配不可复用/重排；删行即删 ID，悬空标记由 reconcileScenarioCoverage 报出。
export function extractScenarioIds(content) {
  const out = []
  for (const m of (content ?? '').matchAll(/\b[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)+-\d{2}\b/g)) {
    if (!out.includes(m[0])) out.push(m[0])
  }
  return out
}

// 测试文件内行注释标记 // spec:<ID>（容忍 // 与 spec: 间空格）；先剥块注释防误报。
export function extractSpecMarkers(content) {
  const stripped = (content ?? '').replace(/\/\*[\s\S]*?\*\//g, '')
  const out = []
  for (const m of stripped.matchAll(/\/\/\s*spec:([A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)+-\d{2})/g)) {
    if (!out.includes(m[1])) out.push(m[1])
  }
  return out
}

// 双向对账（pure）：docs 有 ID 测试无标记 = missingTests（LENS=6 攒批补课，不挡 CI）；
// 测试有标记 docs 无 ID = dangling（悬空，强制红）。双向均只报差异，交集静默。
export function reconcileScenarioCoverage(docIds, markerIds) {
  const docs = new Set(docIds ?? [])
  const marks = new Set(markerIds ?? [])
  return {
    missingTests: [...docs].filter((id) => !marks.has(id)),
    dangling: [...marks].filter((id) => !docs.has(id)),
  }
}

// argv[1] 必须 realpath 归一后再比：经软链（~/.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 CLI 主流程被静默跳过。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
const isCli = process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href

if (isCli) {
  const findings = []
  const PROD = 'docs/prod'

  if (existsSync(PROD)) {
    for (const entry of readdirSync(PROD, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const prd = join(PROD, entry.name, 'prd.md')
      if (!existsSync(prd)) continue
      if (!hasPrdStatus(readFileSync(prd, 'utf8'))) findings.push(`prd.md 缺状态标记: ${prd}`)
    }
    const readme = join(PROD, 'README.md')
    if (existsSync(readme)) {
      for (const m of extractReadmeDocLinks(readFileSync(readme, 'utf8'))) {
        if (!existsSync(join(PROD, m.slice(2)))) findings.push(`README 链接失效: ${m}`)
      }
    }
  }

  // ⑤ 场景 ID ↔ 测试标记双向对账（#1751，增量强制）：dangling 悬空即红；missingTests 仅计数不挡 CI。
  const testFiles = []
  const walkTests = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walkTests(p)
      else if (e.isFile() && /\.test\.(ts|mjs|tsx)$/.test(e.name)) testFiles.push(p)
    }
  }
  // #1841：docs/prod 缺失（skill 声称仓库通用）时对账段 readdirSync 裸崩——与首段扫描同款 existsSync 守卫
  let docIds = []
  for (const entry of existsSync(PROD) ? readdirSync(PROD, { withFileTypes: true }) : []) {
    if (!entry.isDirectory()) continue
    const spec = join(PROD, entry.name, 'spec.md')
    if (existsSync(spec)) docIds = docIds.concat(extractScenarioIds(readFileSync(spec, 'utf8')))
  }
  for (const root of ['apps', 'packages', '.agents/skills']) {
    if (existsSync(root)) walkTests(root)
  }
  const markerIds = testFiles.flatMap((f) => extractSpecMarkers(readFileSync(f, 'utf8')))
  const cov = reconcileScenarioCoverage(docIds, markerIds)
  findings.push(...cov.dangling.map((id) => `场景标记悬空（测试有 spec:<ID> 但文档矩阵无此 ID）: ${id}`))
  if (cov.missingTests.length > 0) {
    console.log(`[info] 场景 ID 待补测试标记（LENS=6 攒批，不挡 CI）: ${cov.missingTests.length} 个 — ${cov.missingTests.join(', ')}`)
  }

  if (findings.length > 0) { console.log(findings.join('\n')); process.exit(1) }
}
