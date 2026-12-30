// #1335 回归：install-bg 启动失败/崩溃（sidecar 永不出现）时 install-wait 不得空等满 20min——
// 以 claim 落的 pidfile 判进程活性，sidecar 缺失 + pid 死亡/无记录超宽限即提前失败；
// install-bg 自身启动即写 [start]、意外抛错也写 [done] 终态。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS = dirname(fileURLToPath(import.meta.url))

function runWait(env, timeoutMsArg) {
  return spawnSync('node', [join(SCRIPTS, 'install-wait.mjs'), ...(timeoutMsArg ? [String(timeoutMsArg)] : [])], {
    env: { ...process.env, ...env, IDD_INSTALL_GRACE_MS: '150' },
    encoding: 'utf8',
    timeout: 15_000,
  })
}

test('sidecar 缺失 + 无 pidfile：超宽限提前失败（不空等满 20min，#1335）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iw-dead-a-'))
  try {
    const env = { RUN_ID: 't-run-a', LOG: join(dir, 't-run-a.md'), LOG_ROOT: dir }
    const r = runWait(env, 10_000)
    assert.notEqual(r.status, 0, '应非零退出')
    assert.match(r.stderr, /提前失败/, `stderr 应含提前失败指引: ${r.stderr}`)
    assert.match(r.stderr, /pnpm install/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('sidecar 缺失 + pidfile 指向死 pid：超宽限提前失败', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'iw-dead-b-'))
  try {
    // 真实起一个进程再杀掉并等待 exit（Linux 上未 reap 的僵尸对 kill(pid,0) 仍报存活）
    const p = spawn('node', ['-e', 'setTimeout(()=>{}, 300)'])
    const deadPid = p.pid
    p.kill()
    await new Promise((res) => p.on('exit', res))
    writeFileSync(join(dir, 't-run-b-install.pid'), String(deadPid))
    const env = { RUN_ID: 't-run-b', LOG: join(dir, 't-run-b.md'), LOG_ROOT: dir }
    const r = runWait(env, 10_000)
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /提前失败/)
    assert.match(r.stderr, new RegExp(String(deadPid)))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('sidecar 缺失 + pidfile 指向活 pid：不早退，按总超时退出（排队首行未写场景）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iw-dead-c-'))
  const alive = spawn('node', ['-e', 'setTimeout(()=>{}, 5000)'])
  try {
    writeFileSync(join(dir, 't-run-c-install.pid'), String(alive.pid))
    const env = { RUN_ID: 't-run-c', LOG: join(dir, 't-run-c.md'), LOG_ROOT: dir }
    const r = runWait(env, 1_200)
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /超时/)
    assert.doesNotMatch(r.stderr, /提前失败/)
  } finally { alive.kill(); rmSync(dir, { recursive: true, force: true }) }
})

test('install-bg 生命周期留痕：启动即写 [start]，失败也落 [done] 终态（无孤儿空等）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iw-dead-d-'))
  try {
    // 无 package.json 的空 worktree：pnpm install 秒败——sidecar 仍必须有 [start] 与 [done]
    const wt = join(dir, 'wt'); mkdirSync(wTsafe(wt))
    const sidecar = join(dir, 'run-install.log')
    const slotBase = join(dir, 'slots')
    // #1475：注入必败 install 命令做确定性失败——原先依赖「空目录 pnpm install 失败」，
    // 在有 pnpm 的机器上空目录 install 实际成功，旧断言被 rc ReferenceError 的 exit 1 掩盖
    const r = spawnSync('node', [join(SCRIPTS, 'install-bg.mjs'), wt, sidecar, slotBase], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, IDD_INSTALL_CMD: 'node -e process.exit(3)' },
    })
    const body = readFileSync(sidecar, 'utf8')
    assert.match(body, /\[start\]/)
    assert.match(body, /\[done\] rc=\d+/)
    assert.equal(r.status, 3, 'install 命令 exit 3 → install-bg 透传 3（不再被 rc 崩溃掩盖）')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

function wTsafe(p) { return p }
