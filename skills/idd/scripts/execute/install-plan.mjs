// Component-aware install and readiness checks.
// A project may contain Node, Python, Rust and Go components in one repository.
import { join } from 'node:path'
import { loadConfig, parseCommand } from '../core/config.mjs'
import { acquireSlot, machineSlotBase, releaseSlot, run } from '../core/lib.mjs'

export function loadInstallPlan(cwd = process.cwd(), env = process.env) {
  const config = loadConfig(cwd, env)
  if (env.IDD_INSTALL_CMD && config.source === 'detected') {
    const command = parseCommand(env.IDD_INSTALL_CMD, 'IDD_INSTALL_CMD')
    config.components = [{
      name: 'override',
      path: '.',
      tool: command[0],
      install: command,
      ready: ['node', '-e', "require('fs').statSync('node_modules')"],
      verify: [],
    }]
  }
  return { ...config, root: cwd }
}

export function runInstallPlanSync(plan, { cwd = plan.root, runCmd = run, onEvent = () => {}, timeoutMs = 30 * 60_000, slotBase = machineSlotBase() } = {}) {
  const results = []
  const sleep = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* 环境不支持时退化为短轮询 */ } }
  for (const component of plan.components) {
    if (!component.install?.length) {
      results.push({ name: component.name, skipped: true, reason: 'no install command' })
      continue
    }
    const componentCwd = join(cwd, component.path)
    const slotName = `pkg-cache:${component.tool || component.name}`
    const slot = acquireSlot(slotBase, slotName, { timeoutMs, pollMs: 1_000, sleep })
    if (!slot.ok && slot.kind !== 'create-failed') {
      const error = `pkg-cache slot busy: ${slot.error}`
      onEvent(`[install] ${component.name}: ${error}`)
      results.push({ name: component.name, ok: false, error })
      return { ok: false, results }
    }
    if (!slot.ok) onEvent(`[install] ${component.name}: slot 创建失败，降级无锁 install（${slot.error}）`)
    else onEvent(`[install] ${component.name}: ${component.install.join(' ')}`)
    try {
      const result = runCmd(component.install[0], component.install.slice(1), { allowFail: true, cwd: componentCwd, timeoutMs })
      results.push({ name: component.name, ...result })
      if (!result.ok) return { ok: false, results }
    } finally {
      if (slot.ok) releaseSlot(slotBase, slotName, slot.slotDir)
    }
  }
  return { ok: true, results }
}

export function checkInstallReadinessSync(plan, { cwd = plan.root, runCmd = run, timeoutMs = 60_000 } = {}) {
  const failures = []
  for (const component of plan.components) {
    if (!component.ready?.length) continue
    const result = runCmd(component.ready[0], component.ready.slice(1), { allowFail: true, cwd: join(cwd, component.path), timeoutMs })
    if (!result.ok) failures.push({ name: component.name, command: component.ready.join(' '), tail: ((result.stderr || '') + '\n' + (result.stdout || '')).slice(-500) })
  }
  return { ok: failures.length === 0, failures }
}

export function installPlanSummary(plan) {
  return plan.components.map((c) => `${c.name}@${c.path}`).join(', ') || '(no components)'
}
