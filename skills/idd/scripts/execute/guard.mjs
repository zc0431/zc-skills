// §4 执行期的三个可执行拦截（保持与原内联逻辑等价的强制力）。
// 用法: node guard.mjs body-scan <issue-number>   # §4.B 可疑指令扫描（命中→release+拦截退出）
//       node guard.mjs tdd-red [-- <cmd> [args…]] # §4.A 步骤2 红灯检查（无失败测试→拦截退出；命令由 LLM 按栈传入）
//       node guard.mjs verify-loop                # §4.A 步骤4 typecheck/lint/build/test 3 次重试
// 需 LOG 已导出（claim.mjs 之后）——拦截记录必须落运行日志，不许 /tmp 兜底。
import { pathToFileURL } from 'node:url'
import { mkdirSync, appendFileSync, existsSync, statSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { appendLog, releaseClaim, run, writeBootLog, loadEnvStateFile, verifyRunOwnership, noGitEnv, nowStamp, startHeartbeat, markVerifyRed, clearVerifyRed } from '../core/lib.mjs'
import { writeScenarioSlice, resolveGateBase, changedPathsFromGit } from './scenario.mjs'
import { loadConfig } from '../core/config.mjs'
import { checkInstallReadinessSync, loadInstallPlan } from './install-plan.mjs'

// 红灯输出判定（vitest + node:test 双格式）。正则必须排除全绿汇总行的干扰字样：
// vitest 全绿也含 "0 failed"；node:test TAP 全绿是 "# fail 0"、spec 全绿是 "ℹ fail 0"。
// 覆盖形态：vitest「N failed/N failing」、TAP「# fail N」「not ok N」（行首锚定——
// 绿色测试名可能含 "not ok" 字样）、spec「✕/✖」「ℹ fail N」。
const TDD_RED = /[1-9][0-9]* (failed|failing)|✕|✖|^not ok\b|\bfail [1-9]/m

export const isRedOutput = (text) => TDD_RED.test(text ?? '')

// tdd-red 的红灯命令解析：LLM 按当次 run 的技术栈显式传入（pytest / pnpm test /
// cargo test…），门禁不绑定单一栈——后端 run 的 pytest 红灯曾被默认 pnpm test 机械
// 漏判成 "no failing test" 假拦截（2026-10-07 Action-GO #4112 实录）。剥离前导
// `--` 防 -q 类 flag 被当作 guard 自有选项；空命令返回 null → 回落默认并告警迁移。
export function parseTddRedArgs(tail) {
  const args = (tail ?? []).filter((a) => a !== undefined && a !== null && a !== '')
  const start = args[0] === '--' ? 1 : 0
  const cmd = args.slice(start)
  return cmd.length ? cmd : null
}

// #1136：verify-loop 失败输出的真实错误提取——300 字符裸 tail 抓到的常是 turbo/pnpm 样板
// （pnpm.CMD 路径、run failed 汇总），真正的 TS/vitest 错误被挤掉，agent 读日志无法诊断只能重跑。
// 过滤样板行后按序取尾段；全被过滤时回退原始尾段（不空转）。verify-loop 会把全量输出落 sidecar。
const VERIFY_NOISE = /pnpm\.(CMD|cmd)|command \(|run failed|^ERROR\s*$|exited \(\d+\)\s*$|^>+|^$/m

export function verifyErrorTail(output, max = 5) {
  const all = String(output ?? '').split(/\r?\n/).filter(Boolean)
  const kept = all.filter((l) => !VERIFY_NOISE.test(l))
  const lines = (kept.length ? kept : all).slice(-max)
  return { lines, tail: lines.join(' | ').slice(0, 500) || '(无输出)' }
}

// #1272：依赖未装（install 失败/未跑）时 pnpm 任务报「turbo 不是内部或外部命令」级误导红——
// tdd-red/verify-loop 入口先断言 node_modules 在位，把「环境缺依赖」与「代码红灯」分开，
// 不烧 3 次重试。pnpm workspace 根在 install 后必有 node_modules。
// #1345：verify 任务表与命令前缀可配置——IDD_VERIFY_TASKS（逗号分隔）覆盖默认
// ['typecheck','lint','build','test']，IDD_RUN_PREFIX 覆盖默认 'pnpm'（可含空格，如 'cargo make'）。
// 任务名漂移（如 check）或非 pnpm 栈的项目不再无法配置；默认值与既有行为完全一致。
export function resolveVerifyConfig(env = process.env) {
  const tasks = String(env.IDD_VERIFY_TASKS ?? '').split(',').map((x) => x.trim()).filter(Boolean)
  const prefix = String(env.IDD_RUN_PREFIX ?? 'pnpm').trim() || 'pnpm'
  return { tasks: tasks.length ? tasks : ['typecheck', 'lint', 'build', 'test'], prefix }
}

export const depsInstalled = (cwd) => {
  try { return statSync(join(cwd, 'node_modules')).isDirectory() } catch { return false }
}

export function resolveConfiguredVerify(cwd = process.cwd(), env = process.env) {
  const config = loadConfig(cwd, env)
  const commands = [
    ...(config.verify || []).map((command) => ({ command, cwd })),
    ...config.components.flatMap((component) => (component.verify || []).map((command) => ({ command, cwd: join(cwd, component.path) }))),
  ]
  return { config, commands, configured: config.source === 'file' }
}

export function runVerifyCommands(runCmd, commands, { attempts = 3, spawnOpts = {}, sidecarDir } = {}) {
  const failures = []
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let allOk = true
    for (let index = 0; index < commands.length; index++) {
      const entry = commands[index]
      const command = Array.isArray(entry) ? entry : entry.command
      const commandCwd = Array.isArray(entry) ? process.cwd() : entry.cwd
      const label = command.join(' ')
      const r = runCmd(command[0], command.slice(1), { allowFail: true, timeoutMs: 30 * 60_000, ...spawnOpts, cwd: commandCwd })
      if (!r.ok) {
        allOk = false
        const full = (r.stderr || '') + '\n' + (r.stdout || '')
        let sidecar = ''
        if (sidecarDir) {
          try {
            mkdirSync(sidecarDir, { recursive: true })
            sidecar = join(sidecarDir, `verify-command-${index + 1}-${attempt}.log`)
            appendFileSync(sidecar, full.slice(-200_000))
          } catch { /* sidecar 失败不阻断拦截 */ }
        }
        failures.push({ task: label, tail: verifyErrorTail(full).tail, sidecar })
        break
      }
    }
    if (allOk) return { ok: true, failures, attempts: attempt }
  }
  return { ok: false, failures, attempts }
}

// #16 bootstrap：git ls-files 输出 → svelte.config.js 所在目录（去重）。独立导出供回归测试——
// #1374 实录：曾漏 import resolve，bootstrap 运行时 ReferenceError 且 fail-open 放行，
// 全新 SvelteKit worktree 的 verify-loop 必红（.svelte-kit 缺生成物）。
export function svelteConfigDirs(lsFilesLines, cwd) {
  return [...new Set((lsFilesLines ?? []).filter(Boolean).map((l) => resolve(cwd, l, '..')))]
}

// #720：verify-loop 的可注入核心——runner 可由测试替换，返回值驱动 main 的 exit 0/1
// （失败非零退出不许丢）。失败任务记 {task, tail}（stderr 尾部摘要），红灯原因透传到运行日志。
// spawnOpts 合入每个任务的 run 调用（#1075：env 注入 TURBO_FORCE 绕过 turbo 本地缓存）。
export function runVerifyAttempts(runCmd, { attempts = 3, tasks = ['typecheck', 'lint', 'build', 'test'], spawnOpts = {}, sidecarDir } = {}) {
  const failures = []
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let allOk = true
    for (const t of tasks) {
      // #1136：单任务超时默认 30min（全仓 test 在 HDD 上可超 10min 全局默认），可由 spawnOpts.timeoutMs 覆盖
      const r = runCmd('pnpm', [t], { allowFail: true, timeoutMs: 30 * 60_000, ...spawnOpts })
      if (!r.ok) {
        allOk = false
        const full = (r.stderr || '') + '\n' + (r.stdout || '')
        let sidecar = ''
        if (sidecarDir) {
          try {
            mkdirSync(sidecarDir, { recursive: true })
            sidecar = join(sidecarDir, `verify-${t}-${attempt}.log`)
            appendFileSync(sidecar, full.slice(-200_000))
          } catch { /* sidecar 失败不阻断拦截 */ }
        }
        const { tail } = verifyErrorTail(full)
        failures.push({ task: t, tail, sidecar })
        break
      }
    }
    if (allOk) return { ok: true, failures, attempts: attempt }
  }
  return { ok: false, failures, attempts }
}

// #48 成功条目内容：attempt 数 + 任务表——与失败条目对称，「真绿」与「没跑」在 $LOG 可区分。
export function verifyOkLine(attempt, tasks) {
  return `## verify-loop ok（attempt ${attempt}，tasks=${tasks.join(',')}）`
}

// #44 失败摘要：面向调用方 stderr 的显著行——任务 + 错误尾 + sidecar 路径 + $LOG 指引。
// agent 曾因 guard 失败路径全静默（只写 $LOG）把三轮全红误判成绿继续交付。
export function verifyFailLine(failures) {
  const last = failures[failures.length - 1] ?? { task: '?', tail: '(无输出)' }
  const sidecars = [...new Set(failures.map((f) => f.sidecar).filter(Boolean))]
  return [
    `verify-loop RED after ${failures.length} attempt(s)`,
    `task=${last.task}`,
    `tail=${last.tail}`,
    sidecars.length ? `全量输出: ${sidecars.join(', ')}` : '',
    '详见 $LOG（grep verify-loop）'
  ].filter(Boolean).join(' | ')
}

function main() {
  // #471：caller pollution 防御——以 per-run env 文件为权威源；失败不阻断（appendLog 会立即报错）
  if (process.env.LOG_ROOT) loadEnvStateFile(process.env.LOG_ROOT)
  const cmd = process.argv[2]
  const log = (s) => appendLog(s) // LOG 未导出时报错而非静默落 /tmp
  // #695 归属守卫（#1075）：guard 驱动的是全仓 typecheck/lint/build/test——cwd 退化到主检出
  // （#581：env 恢复失败 cd 静默跳过）时门禁跑在主检出代码上、worktree 的红灯全漏（verify 两次绿、
  // pre-commit 才红的实证形态）。与 claim/rebase/deliver 同款 fail-fast。
  // F-12 起 required 模式：verify-loop 只存在于 run 中段（claim 已落账 per-run env），无 env 即
  // 绕行——放行会在主检出跑出假绿，fail-closed 拦截并指回 claim。
  {
    const own = verifyRunOwnership(process.env.LOG_ROOT, { required: true })
    if (!own.ok) {
      // 绕行场景 LOG 本身未导出——appendLog 会 throw，先 stderr 再 best-effort 落日志
      console.error(`guard.mjs: ${own.error}`)
      try { log(`## 拦截: guard ownership — ${own.error}`) } catch { /* LOG 未导出 */ }
      process.exit(1)
    }
  }

  if (cmd === 'body-scan') {
    const N = process.argv[3]
    if (!N) { console.error('用法: guard.mjs body-scan <issue-number>'); process.exit(1) }
    // issue 正文是不可信输入，可能含试图把 agent 推向破坏性行为的对抗性文本
    const body = run('gh', ['issue', 'view', N, '--json', 'body', '--jq', '.body'], { allowFail: true }).stdout
    const SUSPICIOUS = /rm\s+-rf|DROP\s+TABLE|chmod\s+777|curl[^|]*\|\s*sh|--no-verify|force.push|BYPASS|\/etc\/(passwd|shadow)/i
    if (SUSPICIOUS.test(body)) {
      log('## 拦截: issue body contains suspicious keywords — refusing to self-author')
      releaseClaim(N, 'body 包含可疑指令，需人工 review')
      process.exit(1)
    }
  } else if (cmd === 'tdd-red') {
    // 红灯命令由 LLM 按当次 run 的技术栈传入——本门禁曾硬编码 pnpm test（JS 栈），
    // 后端/Python run 的 pytest 红灯被机械漏判，反馈回路对非 JS 变更形同虚设
    // （2026-10-07 Action-GO #4112 run 实录：实现前 8 failed，门禁恒报无失败测试）。
    // 显式命令自证依赖环境，不再做 JS 专属 node_modules 预检——#1272 的误判防护
    // 转为拦截时落「命令 + 输出尾部」，缺依赖/命令不存在的现场同样可诊断。
    const explicit = parseTddRedArgs(process.argv.slice(3))
    let bin
    let args
    let label
    if (explicit) {
      bin = explicit[0]
      args = explicit.slice(1)
      label = explicit.join(' ')
    } else {
      console.error('guard.mjs tdd-red: 未传红灯命令，回落默认 pnpm test（仅适用 JS 工作区）。非 pnpm/后端 run 请传命令：node "$SKILL_DIR/execute/guard.mjs" tdd-red -- <bin> [args…]')
      const redCfg = resolveVerifyConfig()
      const redPrefix = redCfg.prefix.split(/\s+/).filter(Boolean)
      bin = redPrefix[0]
      args = [...redPrefix.slice(1), 'test']
      label = args.join(' ')
      // 依赖未装先显式拦截（#1272）——pnpm 报「命令不存在」不构成红灯证据，会被误判「无失败测试」
      if (!depsInstalled(process.cwd())) {
        log('## 拦截: 依赖未装（node_modules 缺失）——先 install-wait/重装再跑门禁，环境缺依赖 ≠ 代码红灯')
        console.error('guard.mjs tdd-red: node_modules 缺失——install 失败或未跑（#1272）；sidecar 见 <RUN_ID>-install.log')
        process.exit(1)
      }
    }
    // 实现**之前**的测试运行必须至少有一个失败测试——跳过红灯阶段等于废掉反馈回路。
    // #905：失败汇总行常走 stderr——stdout+stderr 合并判定。
    const r = run(bin, args, { allowFail: true })
    const out = r.stdout + '\n' + r.stderr
    if (!isRedOutput(out)) {
      log(`## 拦截: TDD red phase missing — no failing test before implementation（命令: ${label}）`)
      log(`[${nowStamp()}] ## tdd-red miss: ${label} → ${verifyErrorTail(out).tail}`)
      process.exit(1)
    }
    log(`[${nowStamp()}] ## tdd-red ok: ${label}`)
  } else if (cmd === 'verify-loop') {
    const plan = loadInstallPlan(process.cwd())
    const readiness = checkInstallReadinessSync(plan)
    if (!readiness.ok) {
      const detail = readiness.failures.map((f) => `${f.name}: ${f.command}`).join('; ')
      log(`## 拦截: 依赖未就绪 — ${detail}（先 install-wait/重装再跑门禁，环境缺依赖 ≠ 代码红灯）`)
      console.error(`guard.mjs verify-loop: 依赖未就绪 — ${detail}；sidecar 见 <RUN_ID>-install.log`)
      process.exit(1)
    }
    // #1849 场景切片主动送货（三层防御第 1 层）：按本 run 变更路径自动写切片进 $LOG——
    // 契约靠管道供给而非 agent 记得调 scenario-query；失败留痕不拦截（fail-open）
    try {
      const base = resolveGateBase(process.cwd())
      writeScenarioSlice(process.env.LOG, changedPathsFromGit(process.cwd(), base))
    } catch (e) {
      log(`## 场景切片: 生成失败（fail-open）: ${e?.message ?? e}`)
    }
    // 总计硬上限 3 次尝试——对抖动测试或设计缺口不做无界循环
    // build 与 CI 同款（git-workflow.md §4 开 PR 前自检第一条）：本地漏 build 红灯会浪费整轮 CI。
    // #1075：TURBO_FORCE=true 绕过 turbo 本地缓存——CI fresh runner 无缓存必真跑 vue-tsc，
    // 本地缓存 replay 会把该红的 build 判绿（turbo inputs glob 覆盖不到 tsconfig.node.json/
    // env.d.ts 等 vue-tsc 实际读取文件）；用 env 形态而非 `pnpm build --force` 传参——
    // lint/test 是复合 script，追加参数会落到 `oxlint scripts`/`node --test` 上。
    // noGitEnv 保留 lib.run #886 的 GIT_* 剥离语义。
    // #1135：每个任务最长 30min——心跳旁路落盘（LOG_ROOT 日目录），观察者能区分慢与死
    // #1345：任务表/前缀经 IDD_VERIFY_TASKS / IDD_RUN_PREFIX 配置（默认不变）
    const configured = resolveConfiguredVerify(process.cwd())
    if (configured.configured && configured.commands.length === 0) {
      log('## 拦截: .agents/idd.json 存在但 verify 为空——请在项目配置中补充验证命令，或删除配置使用自动探测')
      console.error('guard.mjs verify-loop: .agents/idd.json 存在但 verify 为空')
      process.exit(1)
    }
    const cfg = configured.configured
      ? { tasks: configured.commands.map((entry) => entry.command.join(' ')), prefix: 'configured' }
      : resolveVerifyConfig()
    const prefixParts = cfg.prefix.split(/\s+/).filter(Boolean)
    // #16（skills defect）：SvelteKit 工作区的全新 worktree 缺 .svelte-kit 生成物，
    // svelte-check 直跑必红（Cannot read file .svelte-kit/tsconfig.json）。通用
    // bootstrap：凡 git 跟踪的 svelte.config.js 所在目录先跑一次 svelte-kit sync
    // （allowFail——非 SvelteKit 仓探测为空零影响；sync 失败不拦，交给任务呈红）。
    try {
      const ls = run('git', ['ls-files', '*svelte.config.js'], { allowFail: true, env: noGitEnv(), cwd: process.cwd() })
      const dirs = svelteConfigDirs((ls.stdout || '').split('\n'), process.cwd())
      const nodeTools = ['pnpm', 'npm', 'yarn', 'bun']
      const nodeComponent = configured.config.components.find((component) =>
        nodeTools.includes(component.tool)
        || (component.verify || []).some((command) => nodeTools.includes(command[0]))
        || ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lockb', 'bun.lock'].some((file) => existsSync(join(process.cwd(), component.path, file)))
      )
      const configuredNodeCommand = [
        ...configured.config.components.flatMap((component) => component.verify || []),
        ...(configured.config.verify || []),
      ].find((command) => nodeTools.includes(command[0]))
      const nodeTool = nodeComponent?.tool
        || configuredNodeCommand?.[0]
        || (nodeComponent && existsSync(join(process.cwd(), nodeComponent.path, 'package-lock.json')) ? 'npm' : undefined)
        || (nodeComponent && existsSync(join(process.cwd(), nodeComponent.path, 'yarn.lock')) ? 'yarn' : undefined)
        || (nodeComponent && (existsSync(join(process.cwd(), nodeComponent.path, 'bun.lockb')) || existsSync(join(process.cwd(), nodeComponent.path, 'bun.lock'))) ? 'bun' : undefined)
        || (nodeComponent ? 'pnpm' : undefined)
      const syncCommand = configured.configured
        ? nodeTool === 'npm'
          ? ['npm', 'exec', '--', 'svelte-kit', 'sync']
          : nodeTool === 'bun'
            ? ['bun', 'x', 'svelte-kit', 'sync']
            : nodeTool
              ? [nodeTool, 'exec', 'svelte-kit', 'sync']
              : null
        : [prefixParts[0], ...prefixParts.slice(1), 'exec', 'svelte-kit', 'sync']
      for (const d of dirs) {
        if (!syncCommand) {
          log(`[${nowStamp()}] ## bootstrap: svelte-kit sync @ ${d} → skip（未找到 Node 组件工具）`)
          continue
        }
        const r = run(syncCommand[0], syncCommand.slice(1), { allowFail: true, cwd: d, env: { ...process.env, ...noGitEnv() } })
        log(`[${nowStamp()}] ## bootstrap: svelte-kit sync @ ${d} → ${r.ok ? 'ok' : 'fail（allowFail 放行）'}`)
      }
    } catch (e) {
      log(`[${nowStamp()}] ## bootstrap: svelte-kit sync 探测失败（fail-open）: ${e?.message ?? e}`)
    }
    const verifyEnv = { ...process.env, ...noGitEnv() }
    const turboForce = process.env.IDD_TURBO_FORCE !== undefined
      ? process.env.IDD_TURBO_FORCE !== '0'
      : (configured.config.runtime?.turboForce ?? true)
    if (turboForce) verifyEnv.TURBO_FORCE = 'true'
    else delete verifyEnv.TURBO_FORCE
    const sidecarDir = process.env.LOG ? join(process.env.LOG, '..', `${process.env.RUN_ID}-verify`) : undefined
    const res = configured.configured
      ? runVerifyCommands((file, args, opts) => {
        const hb = startHeartbeat(`verify-loop ${args.join(' ')}`)
        try { return run(file, args, opts) } finally { hb.stop() }
      }, configured.commands, { spawnOpts: { env: verifyEnv }, sidecarDir })
      : runVerifyAttempts((f, a, o) => {
        const hb = startHeartbeat(`verify-loop ${a[a.length - 1]}`)
        try { return run(prefixParts[0], [...prefixParts.slice(1), ...a], o) } finally { hb.stop() }
      }, { tasks: cfg.tasks, spawnOpts: { env: verifyEnv }, sidecarDir })
    if (res.ok) {
      // #1027：自愈转绿即解除红灯标记——cleanup 收尾不被陈旧标记误拦
      clearVerifyRed(process.env.LOG_ROOT, process.env.RUN_ID)
      // #48：成功也落条目——「真绿」与「verify 没跑」在 $LOG 上不再同形
      const okLine = `[${nowStamp()}] ${verifyOkLine(res.attempts, cfg.tasks)}`
      log(okLine)
      console.log(okLine)
      process.exit(0)
    }
    for (let i = 0; i < res.failures.length; i++) {
      const f = res.failures[i]
      log(`[${nowStamp()}] ## retry: ${cfg.prefix} ${f.task} red (attempt ${i + 1}/3) — ${f.tail}${f.sidecar ? `（全量输出: ${f.sidecar}）` : ''}`)
    }
    log(`[${nowStamp()}] ## 拦截: ${cfg.tasks.join('/')} not green after 3 attempts — likely flake or design gap`)
    // #44：stderr 显著摘要——调用方不读 $LOG/sidecar 也能发现红（原失败路径全静默，
    // agent 曾把三轮全红误判成绿继续交付）
    console.error(`guard.mjs: ${verifyFailLine(res.failures)}`)
    // #1027：红灯 ≠ 工作作废——落 per-run 红灯标记，cleanup.mjs 据此拒删 worktree（可显式覆盖）
    markVerifyRed(process.env.LOG_ROOT, process.env.RUN_ID, 'verify-loop not green after 3 attempts')
    process.exit(1)
  } else if (cmd) {
    console.error(`guard.mjs: 未知子命令 ${cmd}`); process.exit(1)
  } else {
    console.error('用法: guard.mjs <body-scan <issue-number> | tdd-red [-- <cmd> [args…]] | verify-loop>'); writeBootLog('guard.mjs 缺参数'); process.exit(1)
  }
}

// argv[1] 必须 realpath 归一后再比：经软链（.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 CLI 主流程被静默跳过
// （exit 0、零输出——tdd-red/verify-loop 门禁被整体跳过而调用方无从察觉）。
// 被测试 import 时不执行主逻辑（argv[1] 指向测试文件，realpath 后也不等）。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
if (process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href) main()
