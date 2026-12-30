// #1263 worktree 进出原子化：进入/退出本 run worktree 只允许经本脚本——
// 路径一律取 per-run env 权威源（WORKTREE_DIR / MAIN_STATE_FILE），禁止 agent
// 用通配符、字典序、目录名猜测等任何方式自行推导（实证事故：2026-09-12 glob
// `cd <repo>-run-<date>-*` 命中两个并行 run worktree，误写他人工作树 + 误删
// 主检出已跟踪文件）。
//
// 用法（stdout 输出 eval-able 单行 cd，失败无 stdout、stderr 说明 + 非零退出）：
//   eval "$(node enter-worktree.mjs)"          # 进入：校验 WORKTREE_DIR 归属/装配/注册后输出 cd
//   eval "$(node enter-worktree.mjs --exit)"   # 退出：校验后输出回主检出的 cd（幂等）
//
// 需先 source per-run env（dump-sh.mjs）——LOG_ROOT/RUN_ID/WORKTREE_DIR/MAIN_STATE_FILE。

import { existsSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// ---- 纯函数（单测锚点） ----

/** 主检出根 = LOG_ROOT 去掉尾部 `.agents/logs`。非该形态 → null（fail loud）。 */
export function resolveMainRoot(logRoot) {
  if (!logRoot) return null
  const norm = String(logRoot).replace(/[\\/]+$/, '')
  const suffix = '.agents/logs'
  if (!norm.endsWith(suffix)) return null
  const main = norm.slice(0, -suffix.length).replace(/[\\/]+$/, '')
  return main || null
}

/** 单引号 shell 字面量（'→'"'"'"），保证 eval 注入安全。 */
export function shellQuote(path) {
  return `'${String(path).replaceAll("'", `'\\''`)}'`
}

/** cd 命令构造：仅接受绝对路径。 */
export function buildCd(path) {
  if (!path || !isAbsolute(path)) return null
  return `cd ${shellQuote(path)}`
}

/** worktree 装配校验：路径存在 + .git 文件/目录在位（claim §3.5 装配出口自检同款语义）。 */
export function isAssembledWorktree(path) {
  if (!path || !isAbsolute(path)) return false
  try {
    return statSync(join(path, '.git')).isFile() || statSync(join(path, '.git')).isDirectory()
  } catch {
    return false
  }
}

/** worktree 注册校验：路径出现在 `git worktree list --porcelain` 输出首列。 */
export function isRegisteredWorktree(path, porcelainOutput) {
  if (!path || !porcelainOutput) return false
  const target = resolve(path)
  return porcelainOutput
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .some((l) => resolve(l.slice('worktree '.length).trim()) === target)
}

// ---- CLI ----

function isCli() {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return false
  }
}

function fail(msg) {
  console.error(`enter-worktree.mjs: ${msg}`)
  process.exit(1)
}

async function main() {
  const exitMode = process.argv[2] === '--exit'
  if (exitMode && process.argv.length > 3) fail('未知参数：仅支持 --exit')
  const { LOG_ROOT, RUN_ID, WORKTREE_DIR, MAIN_STATE_FILE } = process.env
  if (!LOG_ROOT || !RUN_ID) fail('缺 LOG_ROOT/RUN_ID——先 source per-run env（dump-sh.mjs）')
  if (exitMode) {
    const mainState = MAIN_STATE_FILE
    let mainRoot = resolveMainRoot(LOG_ROOT)
    if (!mainRoot) fail(`LOG_ROOT 形态非 '<主检出>/.agents/logs'（${LOG_ROOT}）——拒绝猜测主检出路径`)
    if (!existsSync(mainState ?? '')) fail(`MAIN_STATE_FILE 缺失（${mainState ?? 'unset'}）——per-run env 不完整`)
    if (!isAssembledWorktree(mainRoot)) fail(`主检出 ${mainRoot} 不是装配完好的 git 工作树`)
    process.stdout.write(buildCd(mainRoot) + '\n')
    return
  }
  if (!WORKTREE_DIR) fail('缺 WORKTREE_DIR——本 run 未建 worktree（干净树直用主检出形态）')
  if (!isAbsolute(WORKTREE_DIR)) fail(`WORKTREE_DIR 非绝对路径（${WORKTREE_DIR}）——per-run env 被污染`)
  if (!existsSync(WORKTREE_DIR)) fail(`WORKTREE_DIR 不存在（${WORKTREE_DIR}）——疑似已被回收，勿手猜路径，重跑 init-run/claim`)
  if (!isAssembledWorktree(WORKTREE_DIR)) fail(`WORKTREE_DIR 装配不完整（缺 .git，${WORKTREE_DIR}）——#892 陈尸判定，走 claim 自愈`)
  const { execFileSync } = await import('node:child_process')
  let porcelain = ''
  try {
    porcelain = execFileSync('git', ['-C', WORKTREE_DIR, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
  } catch (e) {
    fail(`git worktree list 失败（${e?.message?.split('\n')[0]}）`)
  }
  if (!isRegisteredWorktree(WORKTREE_DIR, porcelain)) {
    fail(`WORKTREE_DIR 未注册于 git worktree list（${WORKTREE_DIR}）——拒绝进入来历不明的目录`)
  }
  process.stdout.write(buildCd(WORKTREE_DIR) + '\n')
}

if (isCli()) await main()
