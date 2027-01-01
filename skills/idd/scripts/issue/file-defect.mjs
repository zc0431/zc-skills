// §9 缺陷落账唯一入口（#450）：同缺陷多 run 各开一 issue 的洪水治理。
// 用法（需 AGENT_ID/RUN_ID 已导出，LOG 不必需）：
//   node file-defect.mjs "<标题>" "<关键词，空格分隔，≥2 个区分性词>" "<正文>"
//     → 查 open issue：标题命中 ≥2 关键词 = 同缺陷 → 追加「复现+1」评论（含本 run 证据摘要），stdout "duplicate: #N"
//     → 无命中 → 创建（--label enhancement --label origin/ai），stdout "created: #N"
//   node file-defect.mjs --sweep <已修复的 issue 号> "<关键词，空格分隔>"
//     → 修复 PR 落地后调用：关闭标题命中的其余 open 同缺陷 issue（评论引用 #N），stdout "swept: #N,#M,…"
// 匹配规则（#621）：路径不对称——
//   file（去重评论，误判代价低）→ fuzzy 模式：关键词与标题的 token 交集 ≥ min(3, 关键词 token 数)
//     ——各 agent 对同一 bug 给的关键词集不同，every 全命中语义必然漏去重（#450 七连胞胎复现根因）
//   --sweep（关 live issue，误判代价高）→ strict 模式不变：全部关键词子串命中 + dry-run 先行
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { gh, ghJSON, REPO_FULL, run, loadEnvStateFile } from '../core/lib.mjs'

/** 标题/关键词 → 小写 token 序列（[a-z0-9] 连续段 + CJK 连续段，≥2 字符；过滤纯数字防 issue 号噪音）。
 * #1841：旧实现按 /[^a-z0-9]+/ 切分，CJK 全部沦为大写分隔符——中文标题 token 集为空，
 * fuzzy 去重 100% 失效，中文缺陷 issue 七连胞胎（#450）原样复发。补 Han 段后中文关键词
 * （≥2 字）与中文标题正常求交。 */
export function titleTokens(text) {
  return (String(text).toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fff]+/g) ?? [])
    .filter((w) => w.length >= 2 && !/^\d+$/.test(w))
}

const hasCJK = (w) => /[\u4e00-\u9fff]/.test(w)

/**
 * 返回与关键词簇匹配的标题下标。strict（默认，--sweep 用）：全部关键词都命中才算同缺陷
 * （review #450：≥2 子集规则会让 `--sweep "idd worktree"` 这类泛词关掉不同缺陷的
 * live issue）。fuzzy（file 去重用，#621）：关键词 token 与标题 token 交集 ≥ 阈值即判同缺陷，
 * 阈值 min(3, 关键词 token 数)——跨措辞容忍关键词集漂移，且最多多容 1 词偏差。
 * #1841：CJK token 无词边界（「摘标签不摘」是一整个 Han 串），切词不可靠 → fuzzy 下 CJK
 * token 回落子串命中（与 strict 同语义），英文 token 仍走集合交集。
 * 纯函数——vitest 覆盖 apps/api/test/skills-idd-filedefect.test.ts。
 */
export function matchIssues(titles, keywords, mode = 'strict') {
  const kws = (keywords ?? []).map((k) => String(k).toLowerCase()).filter(Boolean)
  if (kws.length < 2) return []
  const kwTokens = [...new Set(kws.flatMap(titleTokens))]
  if (mode === 'fuzzy') {
    if (kwTokens.length < 2) return []
    const need = Math.min(3, kwTokens.length)
    return (titles ?? [])
      .map((t, i) => ({ i, toks: new Set(titleTokens(t)), low: String(t).toLowerCase() }))
      .filter(({ toks, low }) => kwTokens.filter((k) => (hasCJK(k) ? low.includes(k) : toks.has(k))).length >= need)
      .map(({ i }) => i)
  }
  return (titles ?? [])
    .map((t, i) => ({ i, low: String(t).toLowerCase() }))
    .filter(({ low }) => kws.every((k) => low.includes(k)))
    .map(({ i }) => i)
}

const openIssues = () => ghJSON('issue', 'list', '--repo', REPO_FULL, '--state', 'open', '--limit', '200', '--json', 'number,title')

async function file(title, keywords, body) {
  const kws = keywords.split(/\s+/).filter(Boolean)
  if (kws.length < 2) { console.error('file-defect: 关键词至少 2 个（防误并）'); process.exit(1) }
  const issues = await openIssues()
  const hits = matchIssues(issues.map((x) => x.title), kws, 'fuzzy')
  if (hits.length > 0) {
    // 去重目标取最老（号最小）命中——新重复评论归到同一条主线程，避免证据碎片化
    const n = hits.map((i) => issues[i].number).sort((a, b) => a - b)[0]
    const evidence = body.split('\n').filter(Boolean).slice(0, 2).join(' / ').slice(0, 160)
    run('gh', ['issue', 'comment', String(n), '--repo', REPO_FULL, '-b',
      `🤖 复现+1（agent=${process.env.AGENT_ID ?? 'unknown'}，run=${process.env.RUN_ID ?? 'unknown'}）：本 run 命中同一缺陷（file-defect 去重，关键词 ${kws.length}/${kws.length} 全命中）。证据摘要：${evidence}`], { allowFail: true })
    console.log(`duplicate: #${n}`)
    return
  }
  // #730 建者锁：DEV_ID 存在则打 creator:<dev>（label 缺失时 gh create 会失败——先 ensure）
  const creatorArgs = []
  if (process.env.DEV_ID) {
    run('gh', ['label', 'create', `creator:${process.env.DEV_ID}`, '--description', `建者默认自接（dev=${process.env.DEV_ID}）`, '--color', 'F9D0C4'], { allowFail: true })
    creatorArgs.push('--label', `creator:${process.env.DEV_ID}`)
  }
  const url = run('gh', ['issue', 'create', '--repo', REPO_FULL, '--title', title, '--body', body,
    '--label', 'enhancement', '--label', 'origin/ai', ...creatorArgs], { allowFail: true }).stdout.trim()
  const m = url.match(/issues\/(\d+)/)
  if (!m) { console.error('file-defect: 创建失败'); process.exit(1) }
  console.log(`created: #${m[1]}`)
}

async function sweep(fixedN, keywords, confirm) {
  const kws = keywords.split(/\s+/).filter(Boolean)
  if (kws.length < 2) { console.error('file-defect: --sweep 关键词至少 2 个'); process.exit(1) }
  const issues = await openIssues()
  const dupes = matchIssues(issues.map((x) => x.title), kws)
    .map((i) => issues[i].number)
    .filter((n) => String(n) !== String(fixedN))
  if (!confirm) {
    // 默认 dry-run：误关 live issue 的代价远高于手动补关（review #450 阻塞项）
    console.log(`would close: ${dupes.length ? dupes.map((n) => `#${n}`).join(',') : 'none'}（加 --confirm 执行关闭）`)
    return
  }
  for (const n of dupes) {
    run('gh', ['issue', 'close', String(n), '--repo', REPO_FULL, '--comment',
      `🤖 关闭为 #${fixedN} 的同缺陷重复（file-defect --sweep：修复 PR 已落地，关键词全命中）。`], { allowFail: true })
  }
  console.log(`swept: ${dupes.length ? dupes.map((n) => `#${n}`).join(',') : 'none'}`)
}

// argv[1] 必须 realpath 归一后再比：经软链（~/.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 CLI 主流程被静默跳过。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
const isCli = process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href
if (isCli) {
  // #471：caller pollution 防御——以 per-run env 文件为权威源；失败不阻断
  if (process.env.LOG_ROOT) loadEnvStateFile(process.env.LOG_ROOT)
  const argv = process.argv.slice(2)
  const confirm = argv.includes('--confirm')
  const rest = argv.filter((x) => x !== '--confirm')
  const [a, b, c] = rest
  if (a === '--sweep' && b && c) await sweep(b, c, confirm)
  else if (a && a !== '--sweep' && b && c) await file(a, b, c)
  else { console.error('用法: file-defect.mjs "<标题>" "<关键词 ≥2，全部须命中>" "<正文>" | file-defect.mjs --sweep <issue号> "<关键词>" [--confirm]'); process.exit(1) }
}
