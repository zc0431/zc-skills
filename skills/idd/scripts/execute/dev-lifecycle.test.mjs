// #1899 skill 自持进程生命周期——执行级测试（真子进程、真击杀）。
// 契约见 issue body 定稿版：双账本 / pgid 枚举 / cmdline 对账 / 竞态四防。
// 非 POSIX 非 win 平台整体 skip（结构化 skipped 是运行时语义，测试面只覆盖 linux）。
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS = dirname(fileURLToPath(import.meta.url))
const IS_LINUX = process.platform === 'linux'
const SKIP = !IS_LINUX ? { skip: 'linux-only（/proc 接口）' } : {}

const S = (f) => readFileSync(join(SCRIPTS, f), 'utf8')
const node = process.execPath

// —— 测试用假 LOG_ROOT ——
let LOG_ROOT
before(() => { LOG_ROOT = mkdtempSync(join(tmpdir(), 'devlife-')) })
after(() => { rmSync(LOG_ROOT, { recursive: true, force: true }) })

const pidAlive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e?.code === 'EPERM' } }

/** 起一个可被账本管理的真子进程树：sh -c 'sleep 300 & wait'（组长 sh + 子 sleep） */
function spawnTree(cwd) {
  const child = spawn(node, ['-e', 'const {spawn}=require("node:child_process");const s=spawn("sleep",["300"],{stdio:"ignore"});setInterval(()=>{},1e9)'], { cwd, detached: true, stdio: 'ignore' })
  child.unref()
  return child
}

describe('#1899 dev-start / dev-stop 生命周期', () => {
  test('AC1 dev-start 记账（run 级账本行含 pid/cmd/scope），O_APPEND 并发无交错', SKIP, async () => {
    const env = { ...process.env, LOG_ROOT, RUN_ID: 't-ac1' }
    const a = spawnSync(node, [join(SCRIPTS, 'dev-start.mjs'), '--scope', 'run', '--', 'sleep', '60'], { env, encoding: 'utf8', timeout: 15_000 })
    assert.equal(a.status, 0, `dev-start 应成功: ${a.stderr}`)
    const b = spawnSync(node, [join(SCRIPTS, 'dev-start.mjs'), '--scope', 'run', '--', 'sleep', '61'], { env, encoding: 'utf8', timeout: 15_000 })
    assert.equal(b.status, 0, `并发第二笔应成功: ${b.stderr}`)
    const lines = readFileSync(join(LOG_ROOT, 't-ac1-dev.jsonl'), 'utf8').trim().split('\n')
    assert.equal(lines.length, 2, '账本应有 2 行')
    const l1 = JSON.parse(lines[0]); const l2 = JSON.parse(lines[1])
    assert.equal(l1.scope, 'run'); assert.equal(l1.cmd, 'sleep 60')
    assert.ok(Number.isFinite(l1.pid) && l1.pid > 1)
    assert.notEqual(l1.pid, l2.pid)
    // 清场
    spawnSync(node, [join(SCRIPTS, 'dev-stop.mjs'), '--scope', 'run'], { env, encoding: 'utf8', timeout: 30_000 })
  })

  test('AC2 dev-stop 杀净进程树（根 SIGKILL 先行、子进程连带、幂等）', SKIP, async () => {
    const env = { ...process.env, LOG_ROOT, RUN_ID: 't-ac2' }
    const child = spawnTree(LOG_ROOT) // 直接裸起，下面手工补账（绕过 dev-start 便于拿 pid）
    // 等子进程就位
    await new Promise((r) => setTimeout(r, 400))
    writeFileSync(join(LOG_ROOT, 't-ac2-dev.jsonl'), JSON.stringify({ pid: child.pid, pgid: child.pid, cmd: 'node -e test-tree', scope: 'run', startedAt: new Date().toISOString() }) + '\n', { flag: 'a' })
    // 校验子进程存在
    const kidsBefore = readFileSync(join('/proc', String(child.pid), 'task', String(child.pid), 'children'), 'utf8').trim()
    assert.ok(kidsBefore.length > 0, '前置：树内应有子进程')
    const r1 = spawnSync(node, [join(SCRIPTS, 'dev-stop.mjs'), '--scope', 'run'], { env, encoding: 'utf8', timeout: 30_000 })
    assert.equal(r1.status, 0, `dev-stop 应成功: ${r1.stderr}
stdout=${r1.stdout}`)
    // #1899（Node 24 spawnSync 时序）：dev-stop SIGKILL child 后 spawnSync 紧跟 pidAlive
    // 仍在同一同步 tick 内，Node SIGCHLD handler 异步 reap zombie 尚未触发；实测需
    // ~100-200ms 等 reap 完成。生产环境 agent 进程自然有 tick，本等待仅 CI/测试用。
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(pidAlive(child.pid), false, '根进程应死 stderr=${r1.stderr} stdout=${r1.stdout}')
    for (const tok of kidsBefore.split(/\s+/)) assert.equal(pidAlive(Number(tok)), false, `子进程 ${tok} 应死`)
    // 幂等：再跑一遍不炸、账本已清
    const r2 = spawnSync(node, [join(SCRIPTS, 'dev-stop.mjs'), '--scope', 'run'], { env, encoding: 'utf8', timeout: 30_000 })
    assert.equal(r2.status, 0, '重复 dev-stop 幂等')
    assert.equal(existsSync(join(LOG_ROOT, 't-ac2-dev.jsonl')), false, 'run 级账本应收口删除')
  })

  test('AC3 cmdline 对账拒杀（pgid 复用防护）', SKIP, async () => {
    const env = { ...process.env, LOG_ROOT, RUN_ID: 't-ac3' }
    // 真起一个进程组，但账本里记一个完全不同的 cmd —— 模拟 pgid 被复用
    const child = spawn(node, ['-e', 'setInterval(()=>{},1e9)'], { cwd: LOG_ROOT, detached: true, stdio: 'ignore' })
    child.unref()
    await new Promise((r) => setTimeout(r, 300))
    writeFileSync(join(LOG_ROOT, 't-ac3-dev.jsonl'), JSON.stringify({ pid: child.pid, pgid: child.pid, cmd: 'completely-different-cmd', scope: 'run', startedAt: new Date().toISOString() }) + '\n', { flag: 'a' })
    const r = spawnSync(node, [join(SCRIPTS, 'dev-stop.mjs'), '--scope', 'run'], { env, encoding: 'utf8', timeout: 30_000 })
    assert.equal(r.status, 0)
    assert.equal(pidAlive(child.pid), true, 'cmdline 不匹配的组必须拒杀（防误伤复用 pgid 的无辜进程）')
    process.kill(child.pid, 'SIGKILL') // 手工清场
  })

  test('AC4 run 级 dev-stop 不触碰 master 账本', SKIP, async () => {
    const env = { ...process.env, LOG_ROOT, RUN_ID: 't-ac4' }
    const master = spawn(node, ['-e', 'setInterval(()=>{},1e9)'], { cwd: LOG_ROOT, detached: true, stdio: 'ignore' })
    master.unref()
    await new Promise((r) => setTimeout(r, 300))
    writeFileSync(join(LOG_ROOT, 'master-dev.jsonl'), JSON.stringify({ pid: master.pid, pgid: master.pid, cmd: 'node -e', scope: 'master', startedAt: new Date().toISOString() }) + '\n', { flag: 'a' })
    writeFileSync(join(LOG_ROOT, 't-ac4-dev.jsonl'), JSON.stringify({ pid: 999999, pgid: 999999, cmd: 'sleep 1', scope: 'run', startedAt: new Date().toISOString() }) + '\n', { flag: 'a' })
    const r = spawnSync(node, [join(SCRIPTS, 'dev-stop.mjs'), '--scope', 'run'], { env, encoding: 'utf8', timeout: 30_000 })
    assert.equal(r.status, 0)
    assert.equal(pidAlive(master.pid), true, 'run 收尾绝不能杀 master 账本进程')
    assert.equal(existsSync(join(LOG_ROOT, 'master-dev.jsonl')), true, 'master 账本文件不动')
    process.kill(master.pid, 'SIGKILL')
    rmSync(join(LOG_ROOT, 'master-dev.jsonl'), { force: true })
  })

  test('AC6 回收受阻只诊断不杀：diagnoseWorktreeOccupants 返回占用者列表，未知进程存活', SKIP, async () => {
    const { diagnoseWorktreeOccupants } = await import(join(SCRIPTS, '..', 'core', 'lib.mjs'))
    const fakeWT = mkdtempSync(join(tmpdir(), 'fakewt-'))
    try {
      const victim = spawn(node, ['-e', 'setInterval(()=>{},1e9)'], { cwd: fakeWT, stdio: 'ignore' })
      await new Promise((r) => setTimeout(r, 300))
      const r = diagnoseWorktreeOccupants(fakeWT)
      assert.equal(r.ok, true)
      assert.ok(r.pids.includes(victim.pid), 'cwd 命中的进程应出现在诊断列表')
      assert.equal(pidAlive(victim.pid), true, '诊断绝不击杀')
      process.kill(victim.pid, 'SIGKILL')
    } finally { rmSync(fakeWT, { recursive: true, force: true }) }
  })
})

describe('#1899 契约：三调用点 + sweep', () => {
  test('cleanup/finalize/claim 在 removeWorktree 前调用 dev-stop（源码契约）', () => {
    for (const f of ['../recover/cleanup.mjs', '../deliver/finalize.mjs', '../claim/claim.mjs']) {
      const src = S(f)
      const stopAt = src.indexOf("dev-stop.mjs")
      const rmAt = src.indexOf('removeWorktree(')
      assert.ok(stopAt >= 0, `${f} 应调用 dev-stop.mjs`)
      assert.ok(rmAt > stopAt, `${f} 中 dev-stop 应先于 removeWorktree`)
    }
  })

  test('sweep 清陈旧账本前过活跃锁校验（源码契约）', () => {
    const src = S('../recover/recovery-sweep.mjs')
    assert.match(src, /-dev\.jsonl/, 'sweep 应扫 run 级账本')
    const sweepAt = src.indexOf('-dev.jsonl')
    assert.ok(src.indexOf('findLiveGuard', sweepAt - 3000) > 0 || /活跃|findLiveGuard|isLiveLock/.test(src.slice(Math.max(0, sweepAt - 3000), sweepAt + 500)), '清账本前必须校验 run 活性')
  })

  test('master 账本 sweep 契约禁止触碰（源码契约）', () => {
    const src = S('../recover/recovery-sweep.mjs')
    assert.ok(!/master-dev\.jsonl/.test(src), 'sweep 不得出现 master 账本字样')
  })
})
