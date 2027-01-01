// §6.2 在 upstream 真仓开 PR（绝不跨仓库）+ 解析 CODEOWNERS 评审人 + 打 auto-merge 标签。
// 用法: PR_N=$(node deliver.mjs <issue-number> "<pr-title>" <log-file> [--export])
//   PR 标题形如 "feat(<scope>): <摘要> (#<N>)"；PR body 用运行日志（需已含 Closes #<N>）。
//   #1089 目标校验：<issue-number> 必须等于本 run 认领的 ISSUE_N（认领 run）；
//   治理 run（无认领）传非数字占位 `gov`——数字 N 一律 fail-fast，防 Closes 强注令 finding 开单即关。
// stdout: PR 编号（默认裸号供 $() 捕获；--export 输出 `export PR_N="<n>"` 供 eval——
//   #1075：误按 init-run/claim 的 eval 习惯消费裸号时 Git Bash 报 'command not found'）。
// 拦截记录写 $LOG（真运行日志）。
// #477 缺陷 D：跨 run PR body 串号——body 必读本 run $LOG 全文件，去掉 fork 分支二次创建 tmpdir body.md 的串号窗口。
import {appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { ensureLabel, run, REPO_FULL, loadEnvStateFile, verifyRunOwnership, isSameRepoRemote, hasDeliveryPlaceholder } from '../core/lib.mjs'

// #471：caller pollution 防御——以 per-run env 文件为权威源；失败不阻断
if (process.env.LOG_ROOT) loadEnvStateFile(process.env.LOG_ROOT)

// 抽取：从 CODEOWNERS 文件原文解析评审人 handle 列表。pure。
// 规则：注释行（# 开头）跳过；路径行匹配 `^/<path> <handle(s)>`；/docs/* 与 /* 通配路径跳过；
// 取第一个非 * 开头的 handle（去 @ 前缀）；同名去重；按文件顺序保留前 maxReviewers 个。
// 来源：原 §6.2 deliver.mjs:41-56 inline 实现（与 split-issue 风格一致——抽函数便于单测边界）。
export function parseCodeownersReviewers(text, { maxReviewers = 3, skipDocs = true } = {}) {
  const handles = new Set()
  for (const line of (text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const m = /^\/\S+\s+(.+)$/.exec(trimmed)
    if (!m) continue
    const path = trimmed.split(/\s+/)[0]
    // /docs/* 与 /* 通配路径跳过（按仓库约定 docs 由文档 owner 而非代码 reviewer 接管）
    if (skipDocs && /^\/docs\//.test(path)) continue
    if (/\/\*$/.test(path)) continue
    const handle = m[1].split(/\s+/).find((x) => !x.startsWith('*'))
    if (handle) handles.add(handle.replace(/^@/, ''))
  }
  return [...handles].slice(0, maxReviewers)
}

// #1075：stdout 形态化——默认裸 PR 号（`PR_N=$(node deliver.mjs …)` 捕获契约）；
// --export 输出 eval 安全的 export 语句（与 init-run/claim 的 eval 形态对齐）。
export function formatPrStdout(prN, { exportShell = false } = {}) {
  return exportShell ? `export PR_N="${prN}"` : prN
}

// #1089：deliver 目标校验——argv N 必须属于本 run。治理 run（无 ISSUE_N）传数字 N 时
// 原实现对任意数字强注 `Closes #N`，PR 合并即自动关闭该 issue（实证：#1015 开单 <1 分钟
// 即被治理文档 PR #1016 误关）。pure：返回 { ok:true, numeric, n? } 或 { ok:false, error }。
// 容 `#` 前缀与首尾空白；放行面仅二：认领 run 数字 N=ISSUE_N（n 为归一化号）、治理 run 非数字占位。
export function assertDeliverTarget(nArg, issueN) {
  const n = String(nArg ?? '').trim().replace(/^#/, '')
  const claimed = String(issueN ?? '').trim()
  if (/^\d+$/.test(n)) {
    if (!claimed) {
      return { ok: false, numeric: true, error: `治理 run（无 ISSUE_N）不得把 issue 号 #${n} 传给 deliver——Closes 强注会令其开单即关（#1089）；改传非数字占位（如 gov）并确保标题/正文无关闭关键字，需引用 finding 时在 body 写 Refs #${n}（不触发关闭）` }
    }
    if (n !== claimed) {
      return { ok: false, numeric: true, error: `deliver 目标 #${n} 与本 run 认领 ISSUE_N #${claimed} 不一致——只允许交付本 run 认领的 issue（#1089）` }
    }
    return { ok: true, numeric: true, n }
  }
  if (claimed) {
    return { ok: false, numeric: false, error: `认领 run 的 deliver 目标必须是本 run 认领的 issue 号（ISSUE_N=${claimed}），收到非数字 '${nArg}'（#1089）` }
  }
  return { ok: true, numeric: false }
}

// #1257：分支新鲜度纯判定——merge-base(upstream/main, HEAD) 必须等于 upstream/main HEAD。
// rebase.mjs 冲突 abort 后调用方仍可能流入 deliver（管道吞退出码），推陈旧分支必开 CONFLICTING PR
// （PR #1256 实测）。git 查询失败（空串）fail-open 放行——不误伤 fetch 失败等不可控场景。
export function assertBranchFresh(mainHead, mergeBase) {
  if (!mainHead || !mergeBase) return { ok: true }
  if (mainHead === mergeBase) return { ok: true }
  return { ok: false, error: `分支落后 upstream/main（merge-base ${mergeBase.slice(0, 7)} != main ${mainHead.slice(0, 7)}）——先跑 rebase.mjs，不落冲突 PR` }
}

// argv[1] 必须 realpath 归一后再比：经软链（~/.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 CLI 主流程被静默跳过。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
/** #17：PR body 噪声过滤（纯函数，测试接缝）。剥离 sidecar/重试行：
 *  `- [HH:MM:SS] …` 与 `[HH:MM:SS] …` 两种形态，其余原样保留。 */
export function prBodyFromLog(logText) {
  return logText
    .split(/\r?\n/)
    .filter((l) => !/^- \[\d{2}:\d{2}:\d{2}\]/.test(l) && !/^\[\d{2}:\d{2}:\d{2}\]/.test(l))
    .join('\n')
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href

if (isCli) {
  const [nArg, title, LOG] = process.argv.slice(2)
  if (!nArg || !title || !LOG) { console.error('用法: deliver.mjs <issue-number> <pr-title> <log-file>'); process.exit(1) }
  const N = nArg

  // #695 归属守卫：RUN_ID/WORKTREE_DIR 必须属于本会话——push/开 PR 落到别 run 的分支是最严重串号。
  // F-12 起 required 模式 fail-closed：无 per-run env（绕过 claim 直接干活）一律拦截——
  // 唯一下发路径是 claim（认领/治理 run 均会落账 per-run env + WORKTREE_DIR）。
  // 不写 LOG：LOG 参数本身可能已随共享指针串号，只 stderr fail-fast。
  {
    const own = verifyRunOwnership(process.env.LOG_ROOT, { required: true })
    if (!own.ok) { console.error(`deliver.mjs: ${own.error}`); process.exit(1) }
  }

  // #1089 目标校验：argv N 必须属于本 run——认领 run 只准交付 ISSUE_N，治理 run 禁数字目标
  // （无认领可校验，任何数字都是 Closes 强注诱导面）。在任何 git/gh 副作用之前 fail-fast。
  const target = assertDeliverTarget(N, process.env.ISSUE_N)
  if (!target.ok) {
    appendFileSync(LOG, `## 拦截: deliver 目标校验失败——${target.error}\n`)
    console.error(`deliver: ${target.error}`)
    process.exit(1)
  }

  // 禁止跨仓库开 PR（硬性规则）：auto-merge 工作流用 GITHUB_TOKEN 合并，对 fork PR 无权限——
  // 分支必须推到 upstream 真仓，PR 在 upstream 内部发起（head/base 同仓）。
  // 仅当 upstream push 被拒时才回退推 fork，并在日志与 PR 描述标注「无法 auto-merge，需人工合并」
  // #351：显式 refspec `HEAD:refs/heads/<branch>`——detached HEAD 下裸 HEAD push 报
  // "destination is not a full refname"。分支解析：当前 HEAD 真实分支名优先，detached 时用
  // claim export 的 BRANCH 兜底；两者皆无则拦截退出（detached 上的提交本就是缺陷信号）
  const head = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true }).stdout.trim()
  const branch = head && head !== 'HEAD' ? head : process.env.BRANCH
  if (!branch) {
    appendFileSync(LOG, '## 拦截: deliver 无法解析分支（detached HEAD 且无 BRANCH）——run 分支未正确建立\n')
    console.error('deliver: branch unresolved (detached HEAD, no BRANCH)')
    process.exit(1)
  }
  // #1257：推送前校验分支含最新 upstream/main——rebase 失败后流入 deliver 时 fail-fast，
  // 不把注定 CONFLICTING 的 PR 推上工作台（PR #1256 教训）。
  {
    run('git', ['fetch', 'upstream', '--prune'])
    const mainHead = run('git', ['rev-parse', 'upstream/main'], { allowFail: true }).stdout.trim()
    const mergeBase = run('git', ['merge-base', 'upstream/main', 'HEAD'], { allowFail: true }).stdout.trim()
    const fresh = assertBranchFresh(mainHead, mergeBase)
    if (!fresh.ok) {
      appendFileSync(LOG, `## 拦截: deliver 分支新鲜度校验失败——${fresh.error}
`)
      console.error(`deliver: ${fresh.error}`)
      process.exit(1)
    }
  }
  // #1849 scenario-gate 硬闸（三层防御第 2 层）：推送前对基线变更（spec 行删改/用例移除/
  // 契约面）与 $LOG 行为变更声明对账——未声明即拦截，agent 按 stderr 清单补正后重跑 deliver。
  // 约定缺失（docs/prod 无矩阵）fail-open 放行；声明对账实现在 scenario.mjs（纯函数可单测）。
  try {
    const sc = await import('../execute/scenario.mjs')
    const base = sc.resolveGateBase(process.cwd())
    const contractPaths = String(process.env.IDD_CONTRACT_PATHS ?? 'packages/shared/src').split(',').map((x) => x.trim()).filter(Boolean)
    // #60：repo 根走解析链（WORKTREE_DIR → git toplevel → 脚本相对走）——子目录
    // cwd 下 process.cwd() 会让 docs/prod 扫描落空、gate 静默 fail-open
    const changes = sc.collectBaselineChanges(sc.resolveRepoRoot(), base, contractPaths)
    const declaration = readFileSync(LOG, 'utf8')
    // #76：交付段占位即拒——旧行为用陈旧 $LOG 生成 PR body（「待回填」占位流出到
    // PR 描述）。与 finalize-log 共用 lib.hasDeliveryPlaceholder 单一实现。
    if (hasDeliveryPlaceholder(declaration)) {
      console.error(`deliver: ${LOG} 的「## 交付」段仍为占位（待回填/待填）——先回填真实交付信息（PR 号/commit/AC 结论）再开 PR`)
      process.exit(1)
    }
    const contractDeclared = /行为变更声明[\s\S]*shared|shared[\s\S]*行为变更声明/i.test(declaration)
    const verdict = sc.gateDecision({ specDiff: changes.specDiff, removedTests: changes.removedTests, declaration, contractTouched: changes.contractTouched, contractDeclared })
    // #1850 风险路由：policy deny 类命中而 issue 无 review-required → 与 gate 同款拦截
    let routeViolations = []
    try {
      const rp = await import('../execute/riskpolicy.mjs')
      const policy = rp.loadPolicy(process.cwd(), { path: process.env.IDD_RISK_POLICY })
      if (policy && process.env.ISSUE_N) {
        const cls = rp.classifyChangedPaths(sc.changedPathsFromGit(process.cwd(), base), policy)
        const { ghJSON, REPO_FULL } = await import('../core/lib.mjs')
        let labels = []
        try { labels = ghJSON('issue', 'view', process.env.ISSUE_N, '--repo', REPO_FULL, '--json', 'labels').labels.map((l) => l.name) } catch { /* fail-open */ }
        routeViolations = rp.routeDecision(cls, labels).violations
      }
    } catch { /* 路由检查失败 fail-open */ }
    if (!verdict.ok || routeViolations.length > 0) {
      appendFileSync(LOG, `## 拦截: scenario-gate 基线变更未声明——\n${verdict.violations.map((v) => `- ${v}`).join('\n')}\n`)
      console.error('deliver: scenario-gate 拦截——基线变更未在行为变更声明中对账（#1849）:')
      for (const v of [...verdict.violations, ...routeViolations]) console.error(`  - ${v}`)
      console.error('补正：在 $LOG 与 PR 描述的「## 行为变更声明」段逐条列出 #场景ID / 被移除用例名 / shared 变更；denyByDefault 类重大变更须摘 review-required 走在线点名路径，再重跑 deliver。')
      process.exit(1)
    }
  } catch (e) {
    // gate 自身故障不阻塞交付（fail-open），留痕供审计——拦截只走上面 verdict 路径
    appendFileSync(LOG, `## 场景切片: gate 执行失败（fail-open）: ${e?.message ?? e}\n`)
  }
  let forkFallback = false
  if (!run('git', ['push', '-u', 'upstream', `HEAD:refs/heads/${branch}`], { allowFail: true }).ok) {
    run('git', ['push', '-u', 'origin', `HEAD:refs/heads/${branch}`])
    // #29：origin/upstream 同仓（或未配 upstream）时，回退推的就是主仓本身——网络瞬态已自愈，
    // 落账按同仓 PR 口径（可 auto-merge）；仅真 fork 才写跨仓库警示（auto-merge 对 fork PR
    // 无权限的事实不变）。归一化后比对，git@ 与 https 写法视为同一远程。
    const sameRepo = isSameRepoRemote(
      run('git', ['remote', 'get-url', 'origin'], { allowFail: true }).stdout,
      run('git', ['remote', 'get-url', 'upstream'], { allowFail: true }).stdout,
    )
    if (sameRepo) {
      appendFileSync(LOG, '## 回退: upstream push 被拒（网络/瞬态）——已回退推 origin；origin 与 upstream 同仓直推，同仓 PR、可 auto-merge\n')
    } else {
      appendFileSync(LOG, '## 拦截: upstream push 被拒——已回退推 origin(fork)，跨仓库 PR 无法 auto-merge，需人工合并\n')
      forkFallback = true
    }
  }

  // PR body 必读本 run $LOG 全文件（#477 缺陷 D 修复：去掉 mkdtempSync 二次创建 body.md 的串号窗口）。
  // 跨机/跨 run 共读同一 $LOG 已被 per-run env（#471）隔离——agent 多 Bash 调用走 $LOG 全路径即可保证唯一性。
  const PR_BODY = `${LOG}.pr-body.md`

  // PR body 必须带 Closes #<N>：auto-merge 工作流只认 PR 描述关键字（issue #116 的教训）。
  // #1089：治理 run（非数字占位目标）不注入任何 Closes——finding 不随文档 PR 合并被误关。
  // #1841：判重带 \b 右边界——裸 includes 令 `Closes #1234` 吞掉 `#123` 的注入，漏关走慢通道。
  if (target.numeric && !new RegExp(`Closes #${target.n}\\b`).test(readFileSync(LOG, 'utf8'))) appendFileSync(LOG, `Closes #${target.n}\n`)
  // #17（skills defect）：PR body 不再整份日志原样塞入——sidecar/重试行（[HH:MM:SS] 前缀）
  // 是运维噪声，剥离后落 <LOG>.pr-body.md 作为 body（LOG 本体仍由上方 Closes 注入维护）。
  if (!globalThis.__prBodyFromLog) globalThis.__prBodyFromLog = prBodyFromLog
  writeFileSync(PR_BODY, prBodyFromLog(readFileSync(LOG, 'utf8')))
  if (forkFallback) appendFileSync(LOG, '\n> ⚠️ 跨仓库 PR（fork → upstream），无法 auto-merge，需人工合并。\n')

  // CODEOWNERS 解析
  let reviewers = []
  try {
    // --jq 输出的是 JSON 编码字符串（带引号/转义），必须先 JSON.parse 再 base64 解码
    const b64enc = run('gh', ['api', `repos/${REPO_FULL}/contents/.github/CODEOWNERS?ref=main`, '--jq', '.content'], { allowFail: true }).stdout.trim()
    const text = b64enc ? Buffer.from(JSON.parse(b64enc), 'base64').toString('utf8') : ''
    reviewers = parseCodeownersReviewers(text)
  } catch { /* 解析失败按无 reviewer */ }

  const create = (...extra) => run('gh', ['pr', 'create', '--repo', REPO_FULL, '--base', 'main', '--title', title, '--body-file', PR_BODY, ...extra], { allowFail: true })
  

let url
  if (reviewers.length > 0) {
    url = create('--reviewer', reviewers.join(','))
    if (!url.ok) url = create() // --reviewer 对非 collaborator 会整体失败——降级重试（不带 reviewer）
  } else {
    url = create()
    // note 而非拦截——run 本身是正常交付，不该污染 finalize-log 的 outcome 判定
    appendFileSync(LOG, '## note: no CODEOWNERS match — PR opened without reviewer\n')
  }
  if (!url.ok) { console.error(`deliver: gh pr create 失败: ${url.stderr.slice(0, 300)}`); process.exit(1) }

  const prN = url.stdout.trim().match(/\d+$/)?.[0]
  if (!prN) { console.error(`deliver: 无法从 PR 创建结果解析编号: ${url.stdout}`); process.exit(1) }

  // auto-merge opt-in：无此标签的 PR 在 CI 绿灯后会被工作流直接跳过
  ensureLabel('auto-merge', 'CI 全绿后自动 Squash 合并', '0E8A16')
  // REST 而非 `gh pr edit --add-label`：gh 的 GraphQL 查询带 projectCards 字段，GitHub
  // 「Projects classic 弃用」后该调用整体报错（#1906/#1907/#1909 三连静默丢失标签的根因），
  // 且此处原为 allowFail 静默吞错——失败必须落日志留痕，不许无声。
  {
    const r = run('gh', ['api', `repos/${REPO_FULL}/issues/${prN}/labels`, '-f', 'labels[]=auto-merge'], { allowFail: true })
    if (!r.ok) appendFileSync(LOG, '\n> ⚠️ auto-merge 标签添加失败——PR 不会被自动合并，需人工处理：' + String(r.stderr).slice(0, 200) + '\n')
  }
  // --export 只认 LOG 参数之后的附加位——title/LOG 路径恰好等于 '--export' 时不错切
  const exportShell = process.argv.slice(5).includes('--export')
  console.log(formatPrStdout(prN, { exportShell }))
}
