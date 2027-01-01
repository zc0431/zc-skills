// Component-aware background install.
// Usage: node install-bg.mjs <worktreeDir> <sidecarPath> [slotBase]
import { pathToFileURL } from 'node:url'
import { appendFileSync, existsSync, lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { run } from '../core/lib.mjs'
import { checkInstallReadinessSync, loadInstallPlan, runInstallPlanSync } from './install-plan.mjs'

// Legacy Node-only sanity kept for existing callers and tests.
export function installSanity(wt) {
  const nm = join(wt, 'node_modules')
  try {
    if (!existsSync(nm)) return 'node_modules 未落盘（install 疑似未执行——pnpm 0 秒假完成形态）'
    if (lstatSync(nm).isSymbolicLink()) return 'node_modules 是符号链接（pnpm 拒绝该形态；必须真实目录）'
  } catch (e) {
    return `node_modules 校验异常: ${e?.message ?? e}`
  }
  return null
}

export function installPlanSanity(plan, options = {}) {
  const readiness = checkInstallReadinessSync(plan, options)
  if (readiness.ok) return null
  return readiness.failures.map((f) => `${f.name}: ${f.command} → ${f.tail || 'failed'}`).join('\n')
}

function main() {
  const [wt, sidecar, slotBase] = process.argv.slice(2)
  if (!wt || !sidecar) {
    console.error('用法: node install-bg.mjs <worktreeDir> <sidecarPath> [slotBase]')
    process.exit(1)
  }
  const note = (line) => {
    try { appendFileSync(sidecar, line + '\n') } catch { /* sidecar 不可写不阻断 install 本体 */ }
  }
  const t0 = Date.now()
  note(`[start] install-bg pid=${process.pid} wt=${wt}`)
  let rc = 1
  try {
    const plan = loadInstallPlan(wt)
    if (!plan.components.length) {
      note('[skip] 未检测到可安装组件（无 package.json/pyproject.toml/requirements.txt/Cargo.toml/go.mod）')
      rc = 0
    } else {
      const installed = runInstallPlanSync(plan, { cwd: wt, runCmd: run, onEvent: note, slotBase })
      for (const result of installed.results) {
        if (result.skipped) note(`[skip] ${result.name}: ${result.reason}`)
        else if (!result.ok) note(`[install-failed] ${result.name}: ${(result.stderr || result.stdout || result.error || '').slice(-2000)}`)
      }
      if (!installed.ok) {
        const failed = installed.results.find((result) => !result.ok && !result.skipped)
        rc = Number.isInteger(failed?.status) && failed.status !== 0 ? failed.status : 1
      } else {
        const bad = installPlanSanity(plan, { cwd: wt, runCmd: run })
        if (bad) {
          note(`install sanity 失败: ${bad}`)
          rc = 1
        } else {
          rc = 0
        }
      }
    }
  } catch (e) {
    note(`install threw: ${e?.message ?? e}`)
    rc = 1
  }
  note(`[done] rc=${rc} (${Math.round((Date.now() - t0) / 1000)}s)`)
  process.exit(rc)
}

function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
if (process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href) main()
