// #1136 install 后台化的同步等待口——agent 在 §4.0 方案评审（不需要 node_modules）完成后、
// 首个需要依赖的步骤（tdd-red / verify-loop）之前调用。轮询 sidecar 的 [done] 终止标记，
// 同时监视 install 进程活性（死亡且无标记 → 立即失败，不空等）。
// 用法: node install-wait.mjs [timeoutMs=20min]；env: LOG_ROOT + RUN_ID（经 per-run env 恢复）
import { pathToFileURL } from 'node:url'
import { existsSync, readFileSync, statSync, appendFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { loadEnvStateFile } from '../core/lib.mjs'

const WAIT_NOISE = /pnpm\.(CMD|cmd)|command \(|run failed|exited \(\d+\)\s*$|^$/m

function main() {
  if (process.env.LOG_ROOT) loadEnvStateFile(process.env.LOG_ROOT)
  const { RUN_ID, LOG } = process.env
  if (!RUN_ID || !LOG) { console.error('install-wait.mjs: RUN_ID/LOG 未恢复——先 source per-run env（#1841：文案与校验条件对齐，LOG_ROOT 缺失时 loadEnvStateFile 已被跳过也应排查）'); process.exit(1) }
  const sidecar = join(LOG, '..', `${RUN_ID}-install.log`)
  // #1335：claim 在 spawn install-bg 成功后落的 pid 记录——sidecar 缺失时判进程活性的唯一依据
  const pidFile = join(LOG, '..', `${RUN_ID}-install.pid`)
  const timeoutMs = Number(process.argv[2]) || 20 * 60_000
  // 宽限默认 60s（spawn 慢启动）；测试经 IDD_INSTALL_GRACE_MS 压缩
  const graceMs = Number(process.env.IDD_INSTALL_GRACE_MS) || 60_000
  const t0 = Date.now()
  for (;;) {
    // #1335：sidecar 缺失 = install-bg 未启动或启动即崩溃（无任何留痕）——空等满 20min 是纯浪费。
    // pid 活（含持信号量排队、[start] 未写）则继续等；pid 死/无记录且超宽限即提前失败并给同步回退指引。
    if (!existsSync(sidecar)) {
      const pidText = existsSync(pidFile) ? readFileSync(pidFile, 'utf8').trim() : ''
      const pid = Number(pidText)
      let alive = false
      if (pidText && Number.isFinite(pid)) { try { process.kill(pid, 0); alive = true } catch (e) { alive = e?.code === 'EPERM' } }
      if (Date.now() - t0 > graceMs && !alive) {
        const who = pidText ? `（pid=${pidText}）已死` : ' pid 无记录（spawn 未落 pidfile）'
        const msg = `install-wait 提前失败：sidecar ${Math.round((Date.now() - t0) / 1000)}s 未出现且 install-bg${who}——疑似 spawn 失败/启动崩溃；请在 worktree 内执行 idd install（同步回退）或重新 claim。sidecar: ${sidecar}`
        // #1432：失败证据落运行日志——stderr 会被调用方吞掉，无痕失败无法事后排障
        try { appendFileSync(LOG, `- [${new Date().toISOString()}] ${msg}\n`) } catch { /* 尽力留痕 */ }
        console.error(msg)
        process.exit(1)
      }
    }
    if (existsSync(sidecar)) {
      const body = readFileSync(sidecar, 'utf8')
      const done = /^\[done\] rc=(\d+)(?: \((\d+)s\))?/m.exec(body)
      if (done) {
        const rc = Number(done[1])
        const secs = done[2] ? `（耗时 ${done[2]}s）` : ''
        if (rc === 0) { console.log(`install 完成${secs}（sidecar: ${sidecar}）`); process.exit(0) }
        const errLines = body.split(/\r?\n/).filter((l) => l && !WAIT_NOISE.test(l)).slice(-8)
        console.error(`install 失败 rc=${rc}${secs}——tail:\n${errLines.join('\n')}\n全量输出: ${sidecar}`)
        process.exit(1)
      }
    }
    if (Date.now() - t0 > timeoutMs) {
      console.error(`install-wait 超时 ${Math.round(timeoutMs / 1000)}s——sidecar: ${sidecar}；确认 install-bg 进程后重试或改同步 install`)
      process.exit(1)
    }
    // 进程活性：sidecar 有 [pid] 且无 [done] 时，pid 消失视为崩溃（残留半成品 → 清 node_modules 后重试）
    const pidLine = existsSync(sidecar) ? (/^\[pid\] (\d+)$/m.exec(readFileSync(sidecar, 'utf8')) || [])[1] : null
    if (pidLine && existsSync(sidecar) && Date.now() - statSync(sidecar).mtimeMs > 5 * 60_000) {
      try { process.kill(Number(pidLine), 0) } catch (e) {
        if (e?.code !== 'EPERM') { console.error(`install 进程 ${pidLine} 已死且 5 分钟无输出——疑似崩溃；删除 node_modules 后重新 claim 或改同步 install`); process.exit(1) }
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000)
  }
}

// argv[1] 必须 realpath 归一后再比：经软链（.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致等待主流程被静默跳过
//（无输出、exit 0——install 状态查询被跳过）。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
if (process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href) main()
