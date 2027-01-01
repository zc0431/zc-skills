#!/usr/bin/env node
// #1899 skill 自持 dev 进程——记账入口。
// 用法：dev-start.mjs [--scope run|master] -- <cmd> [args...]
//  - run 级账本 = <LOG_ROOT>/<RUN_ID>-dev.jsonl（finalize/cleanup 自动杀；本会话独占）
//  - master 级账本 = <LOG_ROOT>/master-dev.jsonl（仅显式 dev-stop 杀；service 类长期后台用）
// spawn detached=true 自带新 pgid；pgid === pid（默认）。stdout 仅写子进程 pid（供 caller 引用）。
import { spawn } from 'node:child_process'
import { mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { appendLedger } from '../core/lib.mjs'

const LOG_ROOT = process.env.LOG_ROOT
const RUN_ID = process.env.RUN_ID
if (!LOG_ROOT) { console.error('LOG_ROOT 未设（claim/init-run 没跑？）'); process.exit(2) }
if (!RUN_ID) { console.error('RUN_ID 未设'); process.exit(2) }

const argv = process.argv.slice(2)
const sep = argv.indexOf('--')
if (sep < 0) { console.error('用法：dev-start.mjs [--scope run|master] -- <cmd> [args...]'); process.exit(2) }
let scope = 'run'
for (let i = 0; i < sep; i++) {
  if (argv[i] === '--scope') { scope = argv[++i]; if (scope !== 'run' && scope !== 'master') { console.error(`非法 scope: ${scope}`); process.exit(2) } }
  else { console.error(`未知参数: ${argv[i]}`); process.exit(2) }
}
const cmd = argv.slice(sep + 1)
if (!cmd.length) { console.error('空命令（-- 之后须有 cmd）'); process.exit(2) }

if (!existsSync(LOG_ROOT)) mkdirSync(LOG_ROOT, { recursive: true })
const file = scope === 'master' ? join(LOG_ROOT, 'master-dev.jsonl') : join(LOG_ROOT, `${RUN_ID}-dev.jsonl`)

let child
try {
  child = spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore' })
} catch (e) {
  console.error(`spawn 失败: ${cmd.join(' ')}: ${e?.message ?? e}`)
  process.exit(1)
}
child.unref()
if (!child.pid) { console.error('spawn 未返回 pid'); process.exit(1) }

// 等一拍让子进程就位再记 pgid——spawn 返回 pid 时进程可能还没真正 fork 完成（罕见但存在）
// 简化：pgid 与 pid 同值（detached=true 默认）——pid 即 pgid

appendLedger(file, {
  pid: child.pid,
  pgid: child.pid,
  cmd: cmd.join(' '),
  scope,
  startedAt: new Date().toISOString(),
})
process.stdout.write(String(child.pid) + '\n')
