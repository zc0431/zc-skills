// §2 文本形态无匹配时：从目标文本新建 issue（enhancement 桩）并输出 issue 号（纯数字）。
// 用法: node create-issue.mjs "<target text>" "<一句收敛标题>"   标题无 type: 前缀时自动补 "feat: "
import { realpathSync } from 'node:fs'
import { ensureLabel, run, REPO_FULL, RUN_BRANCH_TYPES } from '../core/lib.mjs'
// creator:<dev> 建者锁来源见 lib.mjs ownershipAllows
import { pathToFileURL } from 'node:url'

// 抽取：标题归一化（缺 type(scope): 前缀时补 feat:）。pure——无 gh/IO 接缝测试。
export function normalizeTitle(titleArg) {
  return new RegExp(`^(${RUN_BRANCH_TYPES.join('|')})(\\([^)]*\\))?:`).test(titleArg) ? titleArg : `feat: ${titleArg}`
}

// 抽取：从 gh issue create 的 stdout URL 末尾提取 issue 号。pure。
// 容忍尾空白（gh stdout 常见带 \n）与 null/undefined——抽取后 caller 不再有 .trim() 兜底，
// 必须把边界保护内化到函数里（#529/#531 教训：抽取易丢边界）。
export function extractIssueNumber(url) {
  if (url == null) return ''
  return String(url).match(/(\d+)\s*$/)?.[1] ?? ''
}

// argv[1] 必须 realpath 归一后再比：经软链（~/.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 CLI 主流程被静默跳过。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
const isCli = process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href

if (isCli) {
  const [body, titleArg] = process.argv.slice(2)
  if (!body || !titleArg) { console.error('用法: create-issue.mjs <target text> <title>'); process.exit(1) }
  const title = normalizeTitle(titleArg)

  ensureLabel('origin/ai', 'AI 提出（agent 自审 + 通知仓库 author）', 'D93F0B')
  ensureLabel('enhancement', '新功能', 'A2EEEF')
  // #730 建者锁（默认谁建谁接）：DEV_ID 缺失则不打标 = 全开放
  if (process.env.DEV_ID) {
    run('gh', ['label', 'create', `creator:${process.env.DEV_ID}`, '--description', `建者默认自接（dev=${process.env.DEV_ID}；claim:any/claim:<dev> 可覆盖）`, '--color', 'F9D0C4'], { allowFail: true })
  }

  const url = run('gh', ['issue', 'create', '--repo', REPO_FULL, '--title', title, '--body', [
    '## 目标',
    body,
    '',
    '## 背景',
    '由 `/idd —target` 直接下发——用户指定功能目标。执行 agent 在自拟 PRD 环节',
    '补全验收标准后回填本 issue。',
    '',
    '## 验收',
    '- [ ] <agent 按 PRD 与代码现状自拟，可数、可测>',
  ].join('\n'), '--label', 'enhancement', '--label', 'origin/ai', ...(process.env.DEV_ID ? ['--label', `creator:${process.env.DEV_ID}`] : [])]).stdout.trim()
  console.log(extractIssueNumber(url))
}
