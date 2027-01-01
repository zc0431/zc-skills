// §6.1 rebase 封装（#384 + #393）：追加型 docs 冲突 / pnpm-lock.yaml 两类机械冲突自动解。
// 用法（worktree 根目录，需 LOG 已导出）：node rebase.mjs [upstream-ref，默认 upstream/main]
//   - 干净 rebase → exit 0
//   - 冲突仅在 docs/prod/README.md 且本方 diff 为**纯变更日志条目新增**（无删改、无其他行）→
//     机械解：取上游版内容 + 本方条目重插「## 变更日志」顶部 → add → rebase --continue（双侧均纯新增，不可能丢内容，
//     机械安全性等价于锁文件重新生成）；结论写 $LOG，agent 照常进入 deliver
//   - 冲突在 docs/prod/ 下其他 .md 且**双侧 diff 均纯新增**（#393：spec.md 决策记录等追加锚点）→
//     机械解：git merge-file --union keep-both + 三重 multiset 在位验证（base/本方/上游），不过即 abort
//   - 冲突含 pnpm-lock.yaml（git-workflow §2⑤ 锁文件不手合）→ 机械解：checkout 上游锁文件 +
//     pnpm install 重生成（合并后的 package.json 为准）→ add → rebase --continue；install 失败 → abort + 拦截
//   - 例外④：冲突在 apps/web/package.json 且三版除 "test" 行外逐字节相同、两侧链均以 base 链为**子序列**（insert-only，
//     #776 run 内发现、#903 泛化中间插入）→ 机械解：按锚点保序合并（不丢任何一侧命令）
//     → add → continue；任一侧有删除/重排/其他行差异 → abort + 拦截
//   - 其余任何冲突形态 → git rebase --abort 还原 + $LOG 记拦截 + exit 1（SKILL §6.1 原语义）
// 不变量：脚本退出时 rebase 要么已完成（exit 0）要么已还原（exit 1）——agent 永远不落在半途 rebase。
// #462：全部 git 调用剥 GIT_* 管道变量（noGitEnv，#293 先例）——继承的 GIT_INDEX_FILE/GIT_DIR/GIT_WORK_TREE
// 会把 git diff --diff-filter=U / git rebase 劫持到别的 index/worktree（冲突文件误报、例外③漏命中）。
// 纯函数（changelogEntriesFromDiff / insertChangelogEntries / isPureAdditionDiff / verifyUnionResolved / unionMerge / foreignUnmerged）
// 由本仓 rebase.test.mjs 与宿主仓 apps/api/test/skills-idd-rebase{,-union,-scopedenv}.test.ts 覆盖。
import {mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { appendLog, noGitEnv, run, loadEnvStateFile, verifyRunOwnership } from '../core/lib.mjs'

export const READ_ME = 'docs/prod/README.md'
export const LOCKFILE = 'pnpm-lock.yaml'
const ENTRY_RE = /^- \d{4}-\d{2}-\d{2}：/
const CHANGELOG_HEADING = '## 变更日志'

/**
 * 本方对 README 的 diff 是否**纯变更日志条目新增**。
 * @returns {ok:true, entries:string[]} 或 {ok:false, reason}
 */
export function changelogEntriesFromDiff(diffText) {
  const added = []
  let deleted = 0
  for (const raw of (diffText ?? '').split('\n')) {
    if (raw.startsWith('@@') || raw.startsWith('diff ') || raw.startsWith('index ') || raw.startsWith('--- ') || raw.startsWith('+++ ')) continue
    if (raw.startsWith('-')) { deleted++; continue }
    if (raw.startsWith('+')) added.push(raw.slice(1))
  }
  if (deleted > 0) return { ok: false, reason: `含 ${deleted} 行删除——非纯新增，机械解不安全` }
  if (added.length === 0) return { ok: false, reason: '无新增行' }
  const bad = added.filter((l) => !ENTRY_RE.test(l))
  if (bad.length > 0) return { ok: false, reason: `新增含 ${bad.length} 行非变更日志条目（${bad[0].slice(0, 40)}…）` }
  return { ok: true, entries: added }
}

/** 上游版 README 内容 + 本方条目 → 重插「## 变更日志」标题行之后；已存在条目跳过（幂等）。无标题返回 null。 */
export function insertChangelogEntries(upstreamContent, entries) {
  const lines = upstreamContent.split('\n')
  const i = lines.indexOf(CHANGELOG_HEADING)
  if (i < 0) return null
  const fresh = entries.filter((e) => !upstreamContent.includes(e))
  lines.splice(i + 1, 0, ...fresh)
  return lines.join('\n')
}

// ---- #393：docs/prod 下追加型 .md 冲突的 union 机械解 ----

/** diff 是否**纯新增**（零删除行；不约束行格式——供 spec.md 决策记录等任意追加锚点）。 */
export function isPureAdditionDiff(diffText) {
  const added = []
  let deleted = 0
  for (const raw of (diffText ?? '').split('\n')) {
    if (raw.startsWith('@@') || raw.startsWith('diff ') || raw.startsWith('index ') || raw.startsWith('--- ') || raw.startsWith('+++ ')) continue
    if (raw.startsWith('-')) { deleted++; continue }
    if (raw.startsWith('+')) added.push(raw.slice(1))
  }
  if (deleted > 0) return { ok: false, reason: `含 ${deleted} 行删除——非纯新增，机械解不安全` }
  if (added.length === 0) return { ok: false, reason: '无新增行' }
  return { ok: true, added }
}

const countMultiset = (lines) => {
  const m = new Map()
  for (const l of lines) m.set(l, (m.get(l) ?? 0) + 1)
  return m
}
const containsMultiset = (whole, part) => {
  const w = countMultiset(whole), p = countMultiset(part)
  for (const [k, v] of p) if ((w.get(k) ?? 0) < v) return false
  return true
}

/**
 * union 解的三重在位验证：base 每行、本方新增每行、上游新增每行都必须在结果中（multiset 容器语义，
 * 两侧新增相同行时 union 收敛为一行——计数天然覆盖）。任一侧丢失 → 不 ok。
 */
export function verifyUnionResolved(base, ours, theirs, resolved) {
  const bl = base.split('\n'), ol = ours.split('\n'), tl = theirs.split('\n'), rl = resolved.split('\n')
  const reasons = []
  if (!containsMultiset(rl, bl)) reasons.push('base 行丢失')
  const oursAdded = [...countMultiset(ol)].flatMap(([l, n]) => {
    const b = countMultiset(bl).get(l) ?? 0
    return Array(Math.max(0, n - b)).fill(l)
  })
  const theirsAdded = [...countMultiset(tl)].flatMap(([l, n]) => {
    const b = countMultiset(bl).get(l) ?? 0
    return Array(Math.max(0, n - b)).fill(l)
  })
  if (!containsMultiset(rl, oursAdded)) reasons.push('本方新增行丢失')
  if (!containsMultiset(rl, theirsAdded)) reasons.push('上游新增行丢失')
  return reasons.length ? { ok: false, reason: reasons.join('；') } : { ok: true }
}

/** git merge-file --union keep-both（内容字符串进出；临时文件中转）。子进程剥 GIT_* 管道 env（#293 教训，noGitEnv 统一收口）。 */
export function unionMerge(ours, base, theirs) {
  const dir = mkdtempSync(join(tmpdir(), 'io-union-'))
  try {
    const p = (n, c) => { const f = join(dir, n); writeFileSync(f, c); return f }
    const r = spawnSync('git', ['merge-file', '--union', '-p', p('ours', ours), p('base', base), p('theirs', theirs)],
      { encoding: 'utf8', env: noGitEnv() })
    if (r.status !== 0 || r.stdout.includes('<<<<<<<')) return { ok: false, reason: `merge-file rc=${r.status}：${(r.stderr || '').split('\n')[0] ?? ''}` }
    return { ok: true, content: r.stdout }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** #462：unmerged 列表中不属于本分支改动集的文件（越界 = 列表被污染——GIT_* 劫持/跨 worktree 串扰）。 */
export function foreignUnmerged(unmerged, ourFiles) {
  const ours = new Set(ourFiles ?? [])
  return (unmerged ?? []).filter((f) => !ours.has(f))
}

// ---- 例外④：apps/web/package.json "test" 检查链 insert-only 冲突（#776 run 内发现，#903 泛化）----
// check-*.mjs 回归脚本持续累加，多个 PR 往同一行加命令是高频冲突形态（尾追加与中间插入皆常见）。
// 判定保守：三版除 "test" 行外逐字节相同，且两侧链均以 base 链为**子序列**（只增不删不重排，插入位置不限）才解；
// 结果 = 按锚点保序合并（各自条目插回其 base 前驱之后，同锚点本方在前），安全性等价于 docs union（不丢任何一侧命令）。

export const WEB_PKG = process.env.IDD_WEB_PKG || 'apps/web/package.json'

/** 从 package.json 文本提取 "test" 脚本的 && 命令链；无该字段返回 null。 */
export function extractTestChain(pkgText) {
  const m = (pkgText ?? '').match(/"test":\s*"([^"]*)"/)
  if (!m) return null
  const chain = m[1].split('&&').map((s) => s.trim()).filter(Boolean)
  return chain.length ? chain : null
}

/**
 * 三版 package.json 的 test 链 insert-only 合并（#903 泛化：允许中间插入）。
 * @returns {{ ok: true, content: string, oursAdded: number, theirsAdded: number } | { ok: false, reason: string }}
 */
export function mergeTestChainAppend(basePkg, oursPkg, theirsPkg) {
  const splitAtTest = (text) => {
    const i = text.indexOf('"test":')
    if (i < 0) return null
    return [text.slice(0, i), text.slice(i)]
  }
  const b = splitAtTest(basePkg ?? ''), o = splitAtTest(oursPkg ?? ''), t = splitAtTest(theirsPkg ?? '')
  if (!b || !o || !t) return { ok: false, reason: '缺 "test": 字段' }
  if (b[0] !== o[0] || b[0] !== t[0]) return { ok: false, reason: '"test": 行之前的内容有差异——非链尾追加' }

  const tailOf = (s) => {
    const m = s[1].match(/^"test":\s*"([^"]*)"([\s\S]*)$/)
    if (!m) return null
    return [m[1], m[2]]
  }
  const bt = tailOf(b), ot = tailOf(o), tt = tailOf(t)
  if (!bt || !ot || !tt) return { ok: false, reason: 'test 脚本值解析失败' }
  if (bt[1] !== ot[1] || bt[1] !== tt[1]) return { ok: false, reason: '"test": 行之后的内容有差异——非链尾追加' }

  const bc = extractTestChain(`"test": "${bt[0]}"`)
  const oc = extractTestChain(`"test": "${ot[0]}"`)
  const tc = extractTestChain(`"test": "${tt[0]}"`)
  if (!bc || !oc || !tc) return { ok: false, reason: '命令链为空或不可解析' }
  // insert-only 判定：base 链必须是本方/上游链的子序列（只增不删不重排），并记录各新增条目的锚点（base 前驱）
  const insertionsOf = (side, label) => {
    const ins = []
    let i = 0
    let prev = null
    for (const c of side) {
      if (i < bc.length && c === bc[i]) {
        prev = c
        i++
      } else {
        ins.push([prev, c])
      }
    }
    if (i !== bc.length) return { ok: false, reason: `${label} 链相对 base 有删除/重排（非 insert-only）` }
    return { ok: true, ins }
  }
  const oIns = insertionsOf(oc, '本方')
  const tIns = insertionsOf(tc, '上游')
  if (!oIns.ok) return oIns
  if (!tIns.ok) return tIns
  // 按锚点分组合并：head 锚点插链首；同锚点本方在前、上游在后（保持 #776 尾追加语义的延续）
  const HEAD = '\u0000head'
  const gaps = new Map()
  for (const [label, { ins }] of [['o', oIns], ['t', tIns]]) {
    for (const [anchor, item] of ins) {
      const key = anchor ?? HEAD
      if (!gaps.has(key)) gaps.set(key, { o: [], t: [] })
      gaps.get(key)[label].push(item)
    }
  }
  const merged = []
  merged.push(...(gaps.get(HEAD)?.o ?? []), ...(gaps.get(HEAD)?.t ?? []))
  for (const c of bc) {
    merged.push(c)
    const g = gaps.get(c)
    if (g) merged.push(...g.o, ...g.t)
  }
  const content = `${o[0]}"test": "${merged.join(' && ')}"${ot[1]}`
  return { ok: true, content, oursAdded: oc.length - bc.length, theirsAdded: tc.length - bc.length }
}

// #1344：从目录向上探测最近 package.json 的 name——通用化替代原先硬编码的业务包名（#899 红线）。
// 损坏/无 name 的 package.json 视为该层无包名，继续向上；到根仍无则返回 null。
export function findNearestPkgName(startDir) {
  let dir = resolve(startDir)
  for (let i = 0; i < 8; i++) {
    const pkg = join(dir, 'package.json')
    if (existsSync(pkg)) {
      try {
        const name = JSON.parse(readFileSync(pkg, 'utf8')).name
        if (name) return name
      } catch { /* 损坏的 package.json 视为无包名 */ }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

// #1344：postinstall 目标包解析（纯函数）——env IDD_POSTINSTALL 覆盖优先，
// 否则从 changedPath 所在目录逐级向上探测 findPkgName；探测不到返回 null（跳过）。
export function resolvePostinstallTarget(changedPath, { env = process.env, findPkgName = findNearestPkgName } = {}) {
  const override = String(env.IDD_POSTINSTALL ?? '').trim()
  if (override) return override
  let dir = resolve(dirname(changedPath))
  for (let i = 0; i < 8; i++) {
    const name = findPkgName(dir)
    if (name) return name
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

// ---- CLI 编排（单 commit 分支为主；多 commit 逐次机械解，幂等防重插）。直跑守卫：被测试 import 时只加载纯函数 ----
import { pathToFileURL } from 'node:url'
// argv[1] 必须 realpath 归一后再比：经软链（~/.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 CLI 主流程被静默跳过。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
const isCli = process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href

if (isCli) {
  // #471：caller pollution 防御——以 per-run env 文件为权威源；失败不阻断（BRANCH 守卫兜底）
  if (process.env.LOG_ROOT) loadEnvStateFile(process.env.LOG_ROOT)
  const upstreamRef = process.argv[2] ?? 'upstream/main'
  const q = { allowFail: true }
  // #462：git 专用调用环境——剥 GIT_* 管道变量，强制以 cwd 解析所属仓（noGitEnv，#293/unionMerge 先例）。
  // q 只留给 pnpm 等非 git 子进程。
  const qg = { allowFail: true, env: noGitEnv() }
  // fetch 从 ref 推导（upstream/main → fetch upstream main），不写死
  const [remoteName, ...refRest] = upstreamRef.split('/')
  const branchName = refRest.join('/') || 'main'

  function bail(msg) {
    run('git', ['rebase', '--abort'], qg)
    const line = `## 拦截: rebase conflict — ${msg}`
    try { appendLog(line) } catch { /* LOG 未导出时仅 stderr */ }
    // 三件套纪律（写日志 + 非零退出 + stderr 人话说明）：appendLog 成功也必须
    // stderr 出声——曾因仅写日志静默 exit 1，agent 只看到 rc=1 无从诊断，
    // 把「冲突后 abort」误诊成「rebase 空转」（2026-10-22 Action-GO run 实录）。
    console.error(`rebase.mjs: ${line}——已 abort 还原，请手工解决冲突后重跑`)
    process.exit(1)
  }

  // #462 分支守卫：BRANCH 已导出（claim §3.5 的 env 状态文件）且与当前分支不符 → 大概率在错误目录/错误仓
  // 执行（多 run 交错驱动的典型症状）——拒绝 rebase，防止对别人的分支动手脚。
  if (process.env.BRANCH) {
    const cur = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], qg).stdout.trim()
    if (cur && cur !== process.env.BRANCH) {
      bail(`当前分支 ${cur} ≠ 本 run 分支 ${process.env.BRANCH}——疑似在错误目录/错误仓执行（cwd 劫持），拒绝 rebase`)
    }
  }

  // #695 归属守卫：RUN_ID/WORKTREE_DIR 必须属于本会话（per-run 权威源在 + cwd 落位正确）——
  // 并行会话误 source 共享指针后在这里 rebase 会动到别 run 的分支。不写 LOG：LOG 本身可能已串号。
  {
    const own = verifyRunOwnership(process.env.LOG_ROOT)
    if (!own.ok) { console.error(`rebase.mjs: ${own.error}`); process.exit(1) }
  }

  // fetch 刻意严格（无 allowFail）：失败即抛——网络问题不该被误诊为冲突；env 仍需剥 GIT_*
  run('git', ['fetch', remoteName || 'upstream', branchName], { env: noGitEnv() })
  const base = run('git', ['merge-base', 'HEAD', upstreamRef], qg).stdout.trim()
  const origHead = run('git', ['rev-parse', 'HEAD'], qg).stdout.trim()
  // 本方对 README 的完整 diff（rebase 前取——中途 HEAD 会移动）
  const ourDiff = run('git', ['diff', '--unified=0', base, origHead, '--', READ_ME], qg).stdout
  // #462 不变量素材：本分支 base..origHead 全部改动文件（--no-renames 防 rename 双名干扰）。
  // rebase 冲突只可能发生在被重放提交触碰的文件上——unmerged 列表越界即被污染。
  const ourFiles = run('git', ['diff', '--name-only', '--no-renames', base, origHead], qg).stdout
    .split('\n').map((s) => s.trim()).filter(Boolean)
  let didMechanical = 0

  // rebase 到含 schema 变更的新上游后，node_modules 里的 Prisma 生成 client 是旧的 → typecheck 必红
  // （本 run 实况：#386 series 合并后 verify 红，prisma generate 即绿）。检测到变更就地重生成。
  function regenPrismaClientIfNeeded() {
    const changedPath = run('git', ['diff', '--name-only', base, upstreamRef, '--', 'prisma/schema.prisma'], qg).stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0]
    if (!changedPath) return
    // #1344：#899 红线——包名零硬编码。IDD_POSTINSTALL 显式覆盖优先；
    // 否则从 schema 变更路径向上探测最近 package.json 的 name；探测不到则跳过（红灯交 verify-loop 呈现）。
    // 命令前缀经 IDD_RUN_PREFIX 配置（默认 pnpm）。
    const target = resolvePostinstallTarget(changedPath, { env: process.env })
    if (!target) {
      try { appendLog('## rebase: 上游 schema.prisma 有变更但未定位到 postinstall 目标包（探测无果且 IDD_POSTINSTALL 未设）——跳过重生成，红灯交 verify-loop 呈现') } catch { /* 静默 */ }
      return
    }
    const prefix = (String(process.env.IDD_RUN_PREFIX ?? 'pnpm').trim() || 'pnpm').split(/\s+/).filter(Boolean)
    const g = run(prefix[0], [...prefix.slice(1), '--filter', target, 'run', 'postinstall'], q)
    try {
      appendLog(`## rebase: 上游 schema.prisma 有变更——prisma client ${g.ok ? '已重生成' : `重生成失败（红灯交 verify-loop 呈现）：${(g.stderr || '').split('\n')[0] ?? ''}`}`)
    } catch { /* 静默 */ }
  }

  for (let round = 0; round < 10; round++) {
    const rebase = round === 0
      ? run('git', ['rebase', upstreamRef], qg)
      : run('git', ['-c', 'core.editor=true', 'rebase', '--continue'], qg)
    if (rebase.ok) {
      regenPrismaClientIfNeeded()
      const head = run('git', ['rev-parse', '--short', 'HEAD'], qg).stdout.trim()
      console.log(`✓ rebased onto ${upstreamRef} @ ${head}`)
      if (!didMechanical) {
        try { appendLog('## rebase: clean（无冲突）') } catch { /* LOG 未导出时静默 */ }
      }
      process.exit(0)
    }
    const conflicted = run('git', ['diff', '--name-only', '--diff-filter=U'], qg).stdout.split('\n').map((s) => s.trim()).filter(Boolean)
    // #462 纵深防御：unmerged ⊆ 本分支改动集。越界 = 列表被污染（GIT_* 劫持残余/跨 worktree 串扰）——
    // 拦截信息同时给出两个列表，误报可自诊断，不再误导 agent 去解不存在的冲突。
    const foreign = foreignUnmerged(conflicted, ourFiles)
    if (foreign.length > 0) {
      bail(`unmerged 列表含本分支未触碰文件（疑似 GIT_* 劫持/跨 worktree 污染）：unmerged=[${conflicted.join(', ')}] 本分支改动=[${ourFiles.join(', ')}]`)
    }
    if (conflicted.length === 0) {
      // 非冲突形态的失败（脏树/权限等）——不能误诊为冲突
      const err1 = (rebase.stderr || '').split('\n').find((l) => l.trim()) ?? ''
      if (/unstaged changes|have unstaged|不能 rebase/i.test(rebase.stderr || '') || rebase.stderr?.includes('未提交')) {
        // #444：脏树特判——rebase.mjs 重放的是已提交内容，顺序必须 commit → rebase.mjs
        bail(`存在未提交改动——先 commit 再 rebase（rebase.mjs 重放已提交内容，正确顺序 commit → rebase.mjs → deliver）：${err1}`)
      }
      bail(`rebase 失败但无冲突文件（可能是脏树）：${err1}`)
    }
    // #393：docs/prod 下追加型 .md（README 走下方专用严格路径）——双侧纯新增才 union keep-both
    const unionDocs = conflicted.filter((f) => f.startsWith('docs/prod/') && f.endsWith('.md') && f !== READ_ME)
    // 例外④（#776 run 内发现）：apps/web/package.json test 链双侧纯追加
    const webChain = conflicted.includes(WEB_PKG) ? [WEB_PKG] : []
    const manageable = new Set([LOCKFILE, READ_ME, ...unionDocs, ...webChain])
    if (conflicted.some((f) => !manageable.has(f))) bail(`manual resolution required（冲突文件：${conflicted.join(', ')}）`)
    // 锁文件冲突（git-workflow §2⑤）：checkout 上游版 + pnpm install 重生成（以合并后的 package.json 为准）
    if (conflicted.includes(LOCKFILE)) {
      run('git', ['checkout', upstreamRef, '--', LOCKFILE], qg)
      const inst = run('pnpm', ['install', '--prefer-offline'], q)
      if (!inst.ok) bail(`锁文件机械解失败——pnpm install 红灯：${(inst.stderr || '').split('\n')[0] ?? ''}`)
      run('git', ['add', LOCKFILE], qg)
      try { appendLog(`## rebase: 机械解冲突 ${LOCKFILE}——上游版 + pnpm install 重生成（#384）`) } catch { /* 静默 */ }
      didMechanical++
    }
    // README 变更日志 both-added（#384）：取上游版 + 本方纯新增条目重插
    if (conflicted.includes(READ_ME)) {
      const parsed = changelogEntriesFromDiff(ourDiff)
      if (!parsed.ok) bail(`${READ_ME} 冲突非纯变更日志新增——${parsed.reason}`)
      const upstreamContent = run('git', ['show', `${upstreamRef}:${READ_ME}`], qg).stdout
      const resolved = insertChangelogEntries(upstreamContent, parsed.entries)
      if (resolved === null) bail(`${READ_ME} 上游缺「## 变更日志」标题——形态不符`)
      writeFileSync(READ_ME, resolved)
      run('git', ['add', READ_ME], qg)
      try {
        const upstreamEntries = (upstreamContent.match(new RegExp(ENTRY_RE.source, 'gm')) ?? []).length
        appendLog(`## rebase: 机械解冲突 ${READ_ME}——本方 ${parsed.entries.length} 条重插、上游 ${upstreamEntries} 条保留（#384）`)
      } catch { /* 静默 */ }
      didMechanical++
    }
    // 例外④：apps/web/package.json test 链双侧纯追加——保序合并 + 双侧命令全在位
    for (const f of webChain) {
      const b = run('git', ['show', `:1:${f}`], qg).stdout
      const o = run('git', ['show', `:2:${f}`], qg).stdout
      const t = run('git', ['show', `:3:${f}`], qg).stdout
      const r = mergeTestChainAppend(b, o, t)
      if (!r.ok) bail(`${f} 冲突非 test 链纯追加——${r.reason}`)
      writeFileSync(f, r.content)
      run('git', ['add', f], qg)
      try { appendLog(`## rebase: 机械解冲突 ${WEB_PKG}——test 链双侧纯追加合并（本方 +${r.oursAdded} / 上游 +${r.theirsAdded} 条，保序不丢命令）`) } catch { /* 静默 */ }
      didMechanical++
    }
    // #393：docs/prod 追加型 .md——git merge-file --union keep-both + 三重在位验证
    for (const f of unionDocs) {
      const ourSide = isPureAdditionDiff(run('git', ['diff', '--unified=0', base, origHead, '--', f], qg).stdout)
      if (!ourSide.ok) bail(`${f} 本方非纯新增——${ourSide.reason}`)
      const theirSide = isPureAdditionDiff(run('git', ['diff', '--unified=0', base, upstreamRef, '--', f], qg).stdout)
      if (!theirSide.ok) bail(`${f} 上游非纯新增——${theirSide.reason}`)
      const b = run('git', ['show', `:1:${f}`], qg).stdout
      const o = run('git', ['show', `:2:${f}`], qg).stdout
      const t = run('git', ['show', `:3:${f}`], qg).stdout
      const m = unionMerge(o, b, t)
      if (!m.ok) bail(`${f} union 合并失败——${m.reason}`)
      const v = verifyUnionResolved(b, o, t, m.content)
      if (!v.ok) bail(`${f} union 验证不过——${v.reason}`)
      writeFileSync(f, m.content)
      run('git', ['add', f], qg)
      try { appendLog(`## rebase: 机械解冲突 ${f}——union keep-both（本方 +${ourSide.added.length} / 上游 +${theirSide.added.length}，双侧零删除、三重在位验证通过）（#393）`) } catch { /* 静默 */ }
      didMechanical++
    }
    const cont = run('git', ['-c', 'core.editor=true', 'rebase', '--continue'], qg)
    if (cont.ok) {
      regenPrismaClientIfNeeded()
      const head2 = run('git', ['rev-parse', '--short', 'HEAD'], qg).stdout.trim()
      console.log(`✓ rebased onto ${upstreamRef} @ ${head2}（机械解冲突 ${didMechanical} 个文件）`)
      process.exit(0)
    }
    const nextConflict = run('git', ['diff', '--name-only', '--diff-filter=U'], qg).stdout
      .split('\n').map((s) => s.trim()).filter(Boolean)
    if (nextConflict.length === 0) bail('rebase --continue 失败（机械解后仍无冲突）')
  }
  bail('机械解超过 10 轮仍冲突——异常状态')
}
