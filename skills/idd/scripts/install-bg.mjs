// #1136 install 后台化执行体——由 claim.mjs 以 spawnDetached 分离启动：
// 持机器级 pkg-cache 信号量（install 是依赖装配临界区，同工具串行）→ pnpm install → sidecar 写 [done] 标记。
// 用法: node install-bg.mjs <worktreeDir> <sidecarPath> [slotBase]
// 信号量作用域跟资源走：pnpm store 机器级共享 → ~/.idd/（跨仓库排队）；工具名由调用方语义给定。
import { pathToFileURL } from 'node:url'
import { appendFileSync, existsSync, lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { run, acquireSlot, releaseSlot, machineSlotBase, detectPackageManager, installSkipReason } from './lib.mjs'

// #45：install 结果 sanity——pnpm install 曾 0 秒 rc=0 假完成（什么都没装，sidecar 却写
// [done] rc=0），agent 误判依赖就绪后手动链 node_modules，触发 pnpm
// ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH 连锁三轮红。返回 null = 通过，否则人话原因。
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

function main() {
  const [wt, sidecar, slotBase] = process.argv.slice(2)
  if (!wt || !sidecar) {
    console.error('用法: install-bg.mjs <worktreeDir> <sidecarPath> [slotBase]')
    process.exit(1)
  }
  const base = slotBase || machineSlotBase()
  const note = (line) => {
    try { appendFileSync(sidecar, line + '\n') } catch { /* sidecar 不可写不阻断 install 本体 */ }
  }
  const t0 = Date.now()
  // #1335：启动即写首行——sidecar 秒级可见，install-wait 的「sidecar 缺失 = 死」判定不依赖本进程任何后续路径
  note(`[start] install-bg pid=${process.pid} wt=${wt}`)
  // Atomics.wait 睡眠——后台进程等信号量不烧 CPU（默认 busySleep 会占满单核）
  const atomicsSleep = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* 环境不支持则退化为自旋 */ } }
  // #1345：install 命令与信号量工具名经包管理器探测/IDD_INSTALL_CMD 覆盖——pkg-cache:<tool>
  const pm = detectPackageManager(wt)
  const slotName = `pkg-cache:${pm.tool}`
  let slot
  // #1475：rc 声明必须在 try 块外——末尾 process.exit(rc) 在块作用域之外，声明在块内时
  // 正常完成路径必抛 ReferenceError: rc is not defined（sidecar 已写 [done] 但进程 exit 1）
  let rc = 1
  try {
    slot = acquireSlot(base, slotName, { timeoutMs: 30 * 60_000, pollMs: 1_000, sleep: atomicsSleep })
    if (!slot.ok && slot.kind !== 'create-failed') {
      note(`[done] rc=124 (slot busy: ${slot.error})`)
      process.exit(1)
    }
    // #1272：slot 目录建不了是基础设施错误（Windows 冒号名 ENOENT 等）——信号量只是吞吐设备
    // （SKILL.md §3.6：持锁重叠最坏 = 并行 install = 旧基线行为），降级无锁继续 + note 留痕，
    // 不让 install 假失败导致 worktree 依赖缺失、verify-loop 误导红。
    if (!slot.ok) note(`[slot] 创建失败，降级无锁 install（信号量仅吞吐设备，#1272）: ${slot.error}`)
    else note(`[slot] ${slotName} acquired`)
    try {
      // #66：manifest 缺失仓无可装——跳过且不经 installSanity（无 manifest 本就没有
      // node_modules，#45 的落盘校验会给纯内容仓假红）
      const skipReason = installSkipReason(pm)
      if (skipReason) {
        note(`[skip] ${skipReason}`)
        rc = 0
      } else {
        const r = run(pm.cmd[0], pm.cmd.slice(1), { allowFail: true, cwd: wt, timeoutMs: 30 * 60_000 })
        rc = r.ok ? 0 : (r.timedOut ? 124 : (r.status ?? 1))
        // #45：rc=0 不等于依赖就绪——0 秒假完成（什么都没装）曾骗过 agent。done 前校验
        // node_modules 真实落盘，不达标把 rc 改写为 1（stderr 留痕，install-wait 不误判就绪）
        if (rc === 0) {
          const bad = installSanity(wt)
          if (bad) {
            note(`install sanity 失败: ${bad}`)
            rc = 1
          }
        }
        if (!r.ok) note((r.stderr || r.stdout || '').split(/\r?\n/).filter(Boolean).slice(-8).join('\n'))
      }
    } catch (e) {
      note(`install threw: ${e?.message ?? e}`)
    } finally {
      if (slot.ok) releaseSlot(base, slotName, slot.slotDir)
    }
    note(`[done] rc=${rc} (${Math.round((Date.now() - t0) / 1000)}s)`)
  } catch (e) {
    // #1335：意外抛错（acquireSlot 异常、fs 故障等）也必须落 [done] 终态——否则 install-wait 空等到超时
    try { if (slot?.ok) releaseSlot(base, slotName, slot.slotDir) } catch { /* 尽力释放 */ }
    note(`[done] rc=1 (fatal: ${e?.message ?? e})`)
    process.exit(1)
  }
  process.exit(rc)
}

// argv[1] 必须 realpath 归一后再比：经软链（.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 install 本体被静默跳过
//（sidecar 零留痕，install-wait 只能空等到超时）。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
if (process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href) main()
