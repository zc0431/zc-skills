// #1849 测试用例活体闭环——场景矩阵解析/切片/变更对账（纯函数层 + CLI IO 分离）。
// 用例活体化的三个消费点载体：scenario-query（切片）、scenario-slice（送货进 $LOG）、
// scenario-gate（基线变更对账）。解析对象 = docs/prod/<biz>/spec.md 的「场景行为矩阵」
// （#1751 已定义 ID 规则与用例映射列，本模块只消费不重复定义）。
// 通用性：路径约定 docs/prod + 测试后缀可用 env 覆盖；约定缺失一律 fail-open 返回空，
// 不拦截主流程（#899 铁律 5——skill 不绑定任何项目结构）。
import { existsSync, readdirSync, readFileSync, appendFileSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { run, noGitEnv, loadEnvStateFile, verifyRunOwnership, ghJSON, REPO_FULL } from '../core/lib.mjs'
import { loadPolicy, classifyChangedPaths, routeDecision } from './riskpolicy.mjs'

// ── 纯函数层（scenario.test.mjs 覆盖）────────────────────────────

/** 解析 markdown 中的场景行为矩阵表。识别规则：表头含「ID」与「用例映射」单元格。
 * 返回行数组 {id, title, expect, anchors[], caseRef, line}——anchors 来自「路径锚点」列
 * （缺列时空数组，消费方回落用 caseRef）。列序无关，按表头名映射。 */
export function parseScenarioMatrix(md) {
  const lines = String(md ?? '').split(/\r?\n/)
  const rows = []
  let header = null
  lines.forEach((line, i) => {
    const cells = line.split('|').map((c) => c.trim())
    const isRow = line.trim().startsWith('|') && cells.length > 2
    if (!isRow) { header = null; return }
    if (/^[-\s:|]+$/.test(line)) return // 分隔行
    if (header === null) {
      if (cells.includes('ID') && cells.includes('用例映射')) header = cells
      return
    }
    const col = (name) => { const idx = header.indexOf(name); return idx >= 0 ? (cells[idx] ?? '') : '' }
    const anchorCell = col('路径锚点')
    rows.push({
      id: col('ID'),
      title: col('场景'),
      expect: col('预期行为'),
      anchors: anchorCell ? anchorCell.split(/[\s,，;；]+/).filter(Boolean) : [],
      caseRef: col('用例映射'),
      line: i + 1,
    })
  })
  return rows.filter((r) => r.id && !r.id.startsWith('<')) // 模板占位行（<BIZ>-01 等）不算
}

/** 切片：patterns 与行的 anchors/caseRef/id/title 求交（包含匹配，大小写不敏感）。
 * patterns 为空 → 返回空（不切片 = 不读，防全量灌上下文）。 */
export function sliceScenarioRows(rows, patterns) {
  const pats = (patterns ?? []).map((p) => String(p).toLowerCase()).filter(Boolean)
  if (pats.length === 0) return []
  return (rows ?? []).filter((r) => {
    const hay = [r.id, r.title, r.caseRef, ...r.anchors].join('\n').toLowerCase()
    return pats.some((p) => hay.includes(p))
  })
}

/** 基线 diff：按 ID 对齐两侧矩阵。返回 {removedIds, changed}——changed 只比语义列
 * （title/expect/anchors/caseRef），行序/格式变化不算。 */
export function diffSpecRows(baseRows, headRows) {
  const base = new Map((baseRows ?? []).map((r) => [r.id, r]))
  const head = new Map((headRows ?? []).map((r) => [r.id, r]))
  const removedIds = [...base.keys()].filter((id) => !head.has(id))
  const changed = []
  for (const [id, hb] of head) {
    const bb = base.get(id)
    if (!bb) continue
    for (const field of ['title', 'expect', 'caseRef']) {
      if (bb[field] !== hb[field]) changed.push({ id, field, from: bb[field], to: hb[field] })
    }
    const ba = [...bb.anchors].sort().join('|')
    const ha = [...hb.anchors].sort().join('|')
    if (ba !== ha) changed.push({ id, field: 'anchors', from: ba, to: ha })
  }
  return { removedIds, changed }
}

/** 从测试文件 diff 提取被移除的用例名（- 行的 it/test 首参）。放宽断言（expect 改弱）
 * 静态不可靠判定，不在机检面（#1849 讨论定稿：机检拦无心，审计抓故意）。 */
export function extractRemovedTests(diffText) {
  const out = []
  let file = ''
  for (const line of String(diffText ?? '').split(/\r?\n/)) {
    if (line.startsWith('+++ ')) file = line.slice(4).trim()
    const m = /^-\s*(?:it|test)\(\s*['"`](.+?)['"`]/.exec(line)
    if (m) out.push({ file, name: m[1] })
  }
  return out
}

/** gate 判定（纯）：机器重算的基线变更 ∩ 行为变更声明。声明认「#ID」「it/test 用例名」
 * 与契约路径关键词（'shared' 等）。无变更 → 放行；spec 缺失/解析失败由调用方 fail-open。 */
export function gateDecision({ specDiff, removedTests, declaration, contractTouched, contractDeclared }) {
  const declared = String(declaration ?? '')
  const violations = []
  for (const id of specDiff?.removedIds ?? []) {
    if (!declared.includes(`#${id}`)) violations.push(`spec 行删除未声明: ${id}`)
  }
  for (const c of specDiff?.changed ?? []) {
    if (!declared.includes(`#${c.id}`)) violations.push(`spec 行变更未声明: #${c.id} ${c.field}: "${c.from}" → "${c.to}"`)
  }
  for (const t of removedTests ?? []) {
    if (!declared.includes(t.name)) violations.push(`测试用例移除未声明: ${t.name} (${t.file})`)
  }
  if (contractTouched && !contractDeclared) violations.push('契约面(shared 等)变更未声明——契约三处同一 PR')
  return { ok: violations.length === 0, violations }
}

// ── IO 层（CLI 消费）────────────────────────────────────────────

const REPO_ROOT = () => resolveRepoRoot()
/**
 * 仓库根解析（#60）：原实现「脚本相对走 4 层」只在项目安装态
 * （<repo>/.agents/skills/idd/scripts → repo root）成立——全局分发态
 * （~/.agents/skills 软链 → 全局分发的 skill 实体 clone，目录名随安装方式而变，
 * #63：不写死任何名字）会解析到各 repo 的父目录，
 * 子目录 cwd（app-scoped verify-loop 跑在 frontend/ 下）经调用方传参也扫描不到
 * 矩阵：两者都让 docs/prod 收集恒空、场景切片静默 fail-open（矩阵明明存在）。
 * 解析链：
 *   ① per-run env WORKTREE_DIR——claim/init-run 落账的权威工作区，.git 在场即采纳
 *   ② git rev-parse --show-toplevel——cwd 任意子目录、任意分发态都正确
 *   ③ 向上找最近 .git 祖先——项目安装态落 repo 根（与原 4 层等价），全局态落
 *      skill 实体根；全无 .git 祖先才回落历史 4 层
 * env/cwd 可注入供单测（scenario.test.mjs #60 四态覆盖）。
 */
export function resolveRepoRoot(env = process.env, cwd = process.cwd()) {
  const wt = env.WORKTREE_DIR
  if (wt && existsSync(join(wt, '.git'))) return wt
  const top = run('git', ['rev-parse', '--show-toplevel'], { allowFail: true, env: noGitEnv(), cwd })
  if (top.ok && top.stdout.trim()) return top.stdout.trim()
  const scriptsDir = fileURLToPath(new URL('.', import.meta.url))
  return resolveRepo(scriptsDir)
}
function resolveRepo(scriptsDir) {
  // 向上找最近带 .git 的祖先：项目安装态（<repo>/.agents/skills/idd/scripts）
  // 落在 repo 根——与原「4 层上行」等价；全局分发态（share--skills/idd/scripts）
  // 落在 skill 实体根，不落「repo 父目录」这类无意义位置。8 层上限防异常深
  // 目录链；全无 .git 祖先时回落历史 4 层行为。
  let dir = scriptsDir
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, '.git'))) return dir
    const parent = join(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  // scripts → idd → skills → .agents → repo root（历史行为）
  return join(scriptsDir, '..', '..', '..', '..', '..')
}

/** 收集 docs/prod 下全部 spec.md（约定路径；缺失返回空——fail-open） */
export function collectSpecFiles(repoRoot = REPO_ROOT()) {
  const prod = join(repoRoot, 'docs', 'prod')
  if (!existsSync(prod)) return []
  const out = []
  for (const biz of readdirSync(prod, { withFileTypes: true })) {
    if (!biz.isDirectory()) continue
    const spec = join(prod, biz.name, 'spec.md')
    if (existsSync(spec)) out.push(spec)
  }
  return out
}

function git(args, cwd) {
  return run('git', args, { allowFail: true, env: noGitEnv(), cwd })
}

/** 基线取 merge-base——直接 diff upstream/main 会把 main 上的前移反向算成「本分支删除」
 * （假阳性：spec 行误判 removed）。拿不到（无 upstream/main）→ 回退原 ref（fail-open）。 */
export function resolveGateBase(repoRoot = REPO_ROOT(), upstream = 'upstream/main') {
  const mb = git(['merge-base', upstream, 'HEAD'], repoRoot)
  return mb.ok && mb.stdout.trim() ? mb.stdout.trim() : upstream
}

/** 本 run 变更路径清单（rel, posix）——切片 patterns 的默认来源。 */
export function changedPathsFromGit(repoRoot = REPO_ROOT(), baseRef = 'upstream/main') {
  const r = git(['diff', '--name-only', baseRef], repoRoot)
  return r.ok ? r.stdout.split(/\r?\n/).map((x) => x.trim().replaceAll('\\', '/')).filter(Boolean) : []
}

/** 变更面采集：vs baseRef 的 spec.md 增删、测试用例移除、契约面触碰。 */
export function collectBaselineChanges(repoRoot = REPO_ROOT(), baseRef = 'upstream/main', contractPaths = []) {
  const specFiles = collectSpecFiles(repoRoot)
  const relSpecs = specFiles.map((f) => relative(repoRoot, f).replaceAll('\\', '/'))
  const changedSpecs = []
  for (const rel of relSpecs) {
    const r = git(['diff', '--name-only', baseRef, '--', rel], repoRoot)
    if (r.ok && r.stdout.trim()) changedSpecs.push(rel)
  }
  const specDiff = { removedIds: [], changed: [] }
  for (const rel of changedSpecs) {
    const base = git(['show', `${baseRef}:${rel}`], repoRoot)
    const head = readFileSync(join(repoRoot, rel), 'utf8')
    const d = diffSpecRows(parseScenarioMatrix(base.ok ? base.stdout : ''), parseScenarioMatrix(head))
    specDiff.removedIds.push(...d.removedIds)
    specDiff.changed.push(...d.changed)
  }
  // 测试用例移除：diff 只取测试后缀文件的 - 行（通配在 git 侧做，避免全仓 diff）
  const testDiff = git(['diff', baseRef, '--unified=0', '--', '*.test.ts', '*.test.mjs', '*.test.tsx'], repoRoot)
  const removedTests = testDiff.ok ? extractRemovedTests(testDiff.stdout) : []
  // 契约面：路径默认 packages/shared/src（#1808 教训面），可 env 覆盖
  const touched = contractPaths.filter((p) => {
    const r = git(['diff', '--name-only', baseRef, '--', p], repoRoot)
    return r.ok && r.stdout.trim()
  })
  return { specDiff, removedTests, contractTouched: touched.length > 0, changedSpecs }
}

/** 切片送货：把 patterns 匹配的场景行写进 $LOG『## 场景切片』小节。 */
export function writeScenarioSlice(logFile, patterns, repoRoot = REPO_ROOT()) {
  const all = collectSpecFiles(repoRoot).flatMap((f) => parseScenarioMatrix(readFileSync(f, 'utf8')))
  const slice = sliceScenarioRows(all, patterns)
  const lines = ['\n## 场景切片', `patterns: ${patterns.join(' ') || '(none)'}（#1849 scenario-query 语义——模型只读切片）`, '']
  if (all.length === 0) {
    lines.push('> docs/prod 无场景矩阵——fail-open 不拦截；本域如属本 diff 主战场，按「触达即回填」从代码事实补齐（#1849）。')
  } else if (slice.length === 0) {
    lines.push('> 无匹配场景行——影响面为空或锚点未覆盖；若 diff 触及业务行为，回填对应场景行。')
  } else {
    for (const r of slice) lines.push(`- #${r.id} | ${r.title} | 预期: ${r.expect} | 用例: ${r.caseRef || '待补'}${r.anchors.length ? ` | 锚点: ${r.anchors.join(' ')}` : ''}`)
    const pending = slice.filter((r) => /待补/.test(r.caseRef))
    if (pending.length) lines.push(`> 回填义务: ${pending.map((r) => `#${r.id}`).join(' ')} 用例待补（触及范围必须补齐，其余 [待] 走 deferred）。`)
  }
  try { appendFileSync(logFile, lines.join('\n') + '\n') } catch { /* 日志失败不影响主流程 */ }
  return lines
}

// ── CLI ─────────────────────────────────────────────────────────
let _argvHref = ''
if (process.argv[1]) { try { _argvHref = pathToFileURL(realpathSync(process.argv[1])).href } catch { _argvHref = pathToFileURL(process.argv[1]).href } }
const isCli = process.argv[1] && import.meta.url === _argvHref
if (isCli) {
  const repoRoot = REPO_ROOT()
  const argv = process.argv.slice(2)
  const cmd = argv[0]
  if (cmd === 'scenario-query') {
    const patterns = argv.slice(1)
    const all = collectSpecFiles(repoRoot).flatMap((f) => parseScenarioMatrix(readFileSync(f, 'utf8')))
    const slice = sliceScenarioRows(all, patterns)
    if (all.length === 0) console.log('(docs/prod 无场景矩阵——fail-open；主战场域按触达即回填补齐 #1849)')
    else if (slice.length === 0) console.log('(无匹配场景行——影响面为空或锚点未覆盖)')
    else for (const r of slice) console.log(`#${r.id} | ${r.title} | 预期: ${r.expect} | 用例: ${r.caseRef || '待补'}${r.anchors.length ? ` | 锚点: ${r.anchors.join(' ')}` : ''}`)
  } else if (cmd === 'scenario-gate') {
    if (process.env.LOG_ROOT) loadEnvStateFile(process.env.LOG_ROOT)
    const own = verifyRunOwnership(process.env.LOG_ROOT)
    if (!own.ok) { console.error(`scenario-gate: ${own.error}`); process.exit(1) }
    const contractPaths = String(process.env.IDD_CONTRACT_PATHS ?? 'packages/shared/src').split(',').map((x) => x.trim()).filter(Boolean)
    const base = resolveGateBase(repoRoot, process.env.IDD_GATE_UPSTREAM ?? 'upstream/main')
    const changes = collectBaselineChanges(repoRoot, base, contractPaths)
    let declaration = ''
    try { declaration = readFileSync(process.env.LOG ?? '', 'utf8') } catch { /* 无日志=无声明 */ }
    const contractDeclared = /行为变更声明[\s\S]*shared|shared[\s\S]*行为变更声明/i.test(declaration)
    const verdict = gateDecision({ specDiff: changes.specDiff, removedTests: changes.removedTests, declaration, contractTouched: changes.contractTouched, contractDeclared })
    // #1850 风险分级路由（双闸之交付闸）：policy denyByDefault 类命中而 issue 无
    // review-required → 拦截（无人值守 run 不得触重大变更）；declare 类 → 提醒声明义务
    let routeViolations = []
    try {
      const policy = loadPolicy(repoRoot, { path: process.env.IDD_RISK_POLICY })
      if (policy && process.env.ISSUE_N) {
        const cls = classifyChangedPaths(changedPathsFromGit(repoRoot, base), policy)
        let labels = []
        try { labels = ghJSON('issue', 'view', process.env.ISSUE_N, '--repo', REPO_FULL, '--json', 'labels').labels.map((l) => l.name) } catch { /* 读取失败 fail-open */ }
        const route = routeDecision(cls, labels)
        routeViolations = route.violations
        if (cls.declare.length > 0 && route.ok) console.log(`scenario-gate: declareByDefault 命中 [${cls.declare.join(', ')}]——确认「## 行为变更声明」已覆盖`)
      }
    } catch { /* 路由检查失败 fail-open */ }
    if (verdict.ok && routeViolations.length === 0) { console.log('scenario-gate: pass'); process.exit(0) }
    console.error('scenario-gate: 拦截——基线变更未在行为变更声明中对账（#1849）:')
    for (const v of [...verdict.violations, ...routeViolations]) console.error(`  - ${v}`)
    for (const v of verdict.violations) console.error(`  - ${v}`)
    console.error('补正：在 $LOG 与 PR 描述的「## 行为变更声明」段逐条列出 #场景ID / 被移除用例名 / shared 变更。')
    process.exit(1)
  } else {
    console.error('用法: node scenario.mjs <scenario-query <patterns...> | scenario-gate>')
    process.exit(1)
  }
}
