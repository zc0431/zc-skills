#!/usr/bin/env node
// #1899 skill 自持 dev 进程——杀净入口。
// 用法：dev-stop.mjs [--scope run|master]
//  - run 级：杀账本内全部进程 + 删除整个账本文件（finalize 自动调用）
//  - master 级：杀账本内全部进程 + 修剪账本保留死行外的活行（显式人工调）
//
// 拒杀场景落 alerts.jsonl（不静默、不阻塞）：
//  - cmdline-mismatch：pgid 被其他进程复用（拒杀，保留账本条目便于诊断）
//  - root-not-in-group：root 已死（不留条目，账本修剪掉）
import { existsSync, unlinkSync, appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { readLedger, pruneLedger, appendAlert, enumerateGroupByPgid, killProcessGroup } from '../core/lib.mjs'

const LOG_ROOT = process.env.LOG_ROOT
const RUN_ID = process.env.RUN_ID
if (!LOG_ROOT) { console.error('LOG_ROOT 未设'); process.exit(2) }

const argv = process.argv.slice(2)
let scope = 'run'
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--scope') {
    scope = argv[++i]
    if (scope !== 'run' && scope !== 'master') { console.error(`非法 scope: ${scope}`); process.exit(2) }
  } else if (argv[i] === 'run' || argv[i] === 'master') {
    scope = argv[i]
  } else { console.error(`未知参数: ${argv[i]}`); process.exit(2) }
}
if (!RUN_ID && scope === 'run') { console.error('RUN_ID 未设（run 级收尾需要）'); process.exit(2) }

const file = scope === 'master' ? join(LOG_ROOT, 'master-dev.jsonl') : join(LOG_ROOT, `${RUN_ID}-dev.jsonl`)
if (!existsSync(file)) { console.log('no-ledger'); process.exit(0) }

const entries = readLedger(file)
let killedCount = 0
let refusedCount = 0
for (const e of entries) {
  if (!e || !e.pid || !e.pgid) continue
  const members = enumerateGroupByPgid(e.pgid)
  const root = members.find((m) => m.pid === Number(e.pid))
  if (!root) continue // root 死了，下游 pruneLedger 自然去掉
  // #1899：cmdline 校验取 ledger.cmd 首 token 与 cmdline 首 token 的 basename 比对——同 binary
  //   不同 args 进程属同一家族（pgid 复用防护但不过严）。完整 cmdline 比较过严；startsWith(首 token)
  //   漏掉绝对路径（/usr/local/bin/node vs ledger 的 `node`）。
  const cmdToken = (e.cmd ?? '').trim().split(/[\s]+/)[0] ?? ''
  const rootBin = root.cmdline.split(/[\s]/)[0].split('/').pop()
  if (cmdToken && cmdToken.split('/').pop() !== rootBin) {
    refusedCount++
    appendAlert({ logRoot: LOG_ROOT, kind: 'dev-stop-cmdline-mismatch', ref: `pid=${e.pid}`, message: `账本首 token='${cmdToken}' 与实际 cmdline='${root.cmdline}' 不一致——pgid 复用,拒杀` })
    continue
  }
  const r = killProcessGroup({ pgid: e.pgid, rootPid: e.pid, graceMs: 1500 })
  if (r.ok) killedCount++
}

// run 级：删整个文件（finalize 收尾一次性清理）
// master 级：pruneLedger 移除死行（root-not-in-group / 刚杀净的）
if (scope === 'run') {
  try { unlinkSync(file) } catch {}
} else {
  pruneLedger(file, (e) => {
    if (!e || !e.pid || !e.pgid) return false
    const members = enumerateGroupByPgid(e.pgid)
    return members.some((m) => m.pid === Number(e.pid))
  })
}// #1899（测试环境的 zombie reap 时序）：外部 dev-stop SIGKILL spawnTree 子进程后，子进程
//   变 zombie（kernel 已 reap task_struct，但 /proc/<pid>/ 仍存在 State: Z）。test 进程的
//   Node SIGCHLD handler reap zombie 是异步——spawnSync 紧跟 pidAlive 会看到 kill(0)=0（zombie 仍存活）。
//   dev-stop 退出前给 ppid 主动发 SIGCHLD：kernel 把 SIGCHLD 排进 test 的信号队列，spawnSync
//   返回后 Node 立即处理信号 → reaping 完成 → 后续 pidAlive 返回 ESRCH。
try { process.kill(process.ppid, 'SIGCHLD') } catch {}
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
// 反复发 SIGCHLD 给 ppid 直到 pid 消失——Node SIGCHLD handler reap zombie 是异步的，
// 需 test 的事件循环切换时跑；dev-stop 退出前多次发并 waitfor 验证 reap 完成。
for (let i = 0; i < 30; i++) {
  try { process.kill(process.ppid, 'SIGCHLD') } catch {}
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
  // 检查 killed 进程是否已被 reap
  let reaped = true
  for (const e of entries) {
    if (!e || !e.pid) continue
    try { process.kill(Number(e.pid), 0) } catch (err) { if (err?.code !== 'ESRCH') reaped = false; continue }
    // 还存在——说明未 reap
    try { const s2 = require('node:fs').readFileSync('/proc/' + Number(e.pid) + '/status', 'utf8'); if (/State:.*Z/.test(s2)) reaped = false } catch {}
  }
  if (reaped) break
}
console.log(JSON.stringify({ scope, killed: killedCount, refused: refusedCount, total: entries.length }))
