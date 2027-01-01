// Single CLI entrypoint for idd.
// The LLM only needs to remember `idd <stage>`; project commands live in .agents/idd.json.
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { applyRuntimeEnv, CONFIG_VERSION, detectComponents, loadConfig, saveConfig } from '../core/config.mjs'
import { checkInstallReadinessSync, installPlanSummary, loadInstallPlan, runInstallPlanSync } from '../execute/install-plan.mjs'
import { run } from '../core/lib.mjs'

const SCRIPTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ROOT = process.cwd()

const USAGE = `idd — Issue-Driven Development

Usage:
  idd config init [--force]     Create .agents/idd.json from detected components
  idd config show               Show resolved project configuration
  idd config check              Validate config and dependency readiness
  idd install                   Run configured component installs
  idd verify                    Run configured verification commands
  idd init                      Initialize a run
  idd pick                      Pick the next eligible issue
  idd claim <n> <type> <slug>   Claim an issue and create a worktree
  idd create <text>             Create an issue from a text target
  idd split <n>                 Split an oversized issue
  idd body-scan <n>             Scan an issue body for dangerous instructions
  idd tdd-red -- <cmd>          Require a failing test before implementation
  idd recover                   Recover orphaned claims and worktrees
  idd deliver <n> <title> <log> Push and open a PR
  idd push-lease <branch> <sha> Guarded force-with-lease push
  idd finalize <n> <pr> <log>   Wait for merge and close the issue
  idd finalize-log <log> <n>    Validate and finalize the run log
  idd cleanup                   Idempotent run cleanup
  idd clean                     Inspect stale issues and PRs
  idd file-defect <text>        Record a skill defect
  idd dev-start -- <cmd>        Start a tracked dev process
  idd dev-stop                  Stop tracked dev processes
`

function dispatch(script, args, env = process.env) {
  const result = spawnSync(process.execPath, [join(SCRIPTS_DIR, script), ...args], { stdio: 'inherit', env })
  return result.status ?? 1
}

function configInit(args) {
  const force = args.includes('--force')
  const path = resolve(ROOT, '.agents', 'idd.json')
  if (existsSync(path) && !force) {
    console.error(`配置已存在: ${path}（使用 --force 覆盖）`)
    return 1
  }
  const components = detectComponents(ROOT).map((component) => ({
    name: component.name,
    path: component.path,
    tool: component.tool,
    install: component.install,
    ready: component.ready,
    verify: component.verify,
  }))
  const config = { version: CONFIG_VERSION, components, verify: [], runtime: {} }
  saveConfig(ROOT, config, { force })
  console.log(`已写入 ${path}`)
  console.log(`组件: ${components.map((c) => `${c.name}@${c.path}`).join(', ') || '(none)'}`)
  if (components.some((component) => !component.verify?.length)) {
    console.log('提示: 请为需要验证的组件补充 verify 命令，然后执行 idd config check。')
  }
  return 0
}

function configShow() {
  const config = loadConfig(ROOT)
  console.log(JSON.stringify({ source: config.source, path: config.path, ...config }, null, 2))
  return 0
}

function configCheck() {
  const plan = loadInstallPlan(ROOT)
  const readiness = checkInstallReadinessSync(plan)
  console.log(`components: ${installPlanSummary(plan)}`)
  if (!readiness.ok) {
    for (const failure of readiness.failures) console.error(`- ${failure.name}: ${failure.command}\n  ${failure.tail}`)
    return 1
  }
  console.log('readiness: ok')
  return 0
}

function install() {
  const plan = loadInstallPlan(ROOT)
  const result = runInstallPlanSync(plan, { cwd: ROOT, runCmd: run, onEvent: (line) => console.log(line) })
  if (!result.ok) return 1
  const readiness = checkInstallReadinessSync(plan)
  if (!readiness.ok) {
    for (const failure of readiness.failures) console.error(`- ${failure.name}: ${failure.command}\n  ${failure.tail}`)
    return 1
  }
  console.log('install: ok')
  return 0
}

function main() {
  const [command, ...args] = process.argv.slice(2)
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    console.log(USAGE)
    return 0
  }
  if (command === 'config') {
    const sub = args[0]
    if (sub === 'init') return configInit(args.slice(1))
    if (sub === 'show') return configShow()
    if (sub === 'check') return configCheck()
    console.error(`未知 config 子命令: ${sub || '(none)'}`)
    return 1
  }
  const config = loadConfig(ROOT)
  const env = applyRuntimeEnv(config, { ...process.env })
  if (command === 'install') return install()
  if (command === 'verify') return dispatch('execute/guard.mjs', ['verify-loop'], env)
  const routes = {
    init: ['claim/init-run.mjs', args],
    pick: ['issue/pick-issue.mjs', args],
    claim: ['claim/claim.mjs', args],
    create: ['issue/create-issue.mjs', args],
    split: ['issue/split-issue.mjs', args],
    release: ['issue/release.mjs', args],
    'body-scan': ['execute/guard.mjs', ['body-scan', ...args]],
    'tdd-red': ['execute/guard.mjs', ['tdd-red', ...args]],
    recover: ['recover/recovery-sweep.mjs', args],
    rebase: ['deliver/rebase.mjs', args],
    deliver: ['deliver/deliver.mjs', args],
    'push-lease': ['deliver/push-lease.mjs', args],
    finalize: ['deliver/finalize.mjs', args],
    'finalize-log': ['deliver/finalize-log.mjs', args],
    cleanup: ['recover/cleanup.mjs', args],
    clean: ['recover/clean.mjs', args],
    'file-defect': ['issue/file-defect.mjs', args],
    'dev-start': ['execute/dev-start.mjs', args],
    'dev-stop': ['execute/dev-stop.mjs', args],
    'prod-consistency': ['governance/prod-consistency.mjs', args],
    'anchor-entry-docs': ['governance/anchor-entry-docs.mjs', args],
    'governance-preflight': ['governance/governance-preflight.mjs', args],
  }
  const route = routes[command]
  if (!route) {
    console.error(`未知命令: ${command}\n${USAGE}`)
    return 1
  }
  return dispatch(route[0], route[1], env)
}

function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
if (process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href) {
  process.exitCode = main()
}
