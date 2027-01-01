// #1136 并发控制原语测试：活跃锁（pid+心跳）、命名信号量（作用域/steal/超时）、run() 超时、上限派生。
// 全部注入 now/isPidAlive/poll——无真实 sleep、无真 PID 依赖，稳定不 flaky（#343 锁测试教训）。
import { describe, it, before, after } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'

let root
before(() => { root = mkdtempSync(join(tmpdir(), 'conc-test-')) })
after(() => { rmSync(root, { recursive: true, force: true }) })

// ---- 活跃锁（pid.json + 心跳）----

describe('acquireRunLock 写 pid 文件 + touchRunHeartbeat 重写', () => {
  it('锁目录含 pid.json（pid + 时间戳），touch 换新 pid 并刷新心跳', async () => {
    const { acquireRunLock, touchRunHeartbeat } = await import('./lib.mjs')
    const r = acquireRunLock(root, 'jackzz-t-1-aaa001')
    assert.ok(r.ok, 'acquire 成功')
    const pidPath = join(r.lock, 'pid.json')
    assert.ok(existsSync(pidPath), 'pid.json 存在')
    const first = JSON.parse(readFileSync(pidPath, 'utf8'))
    assert.equal(first.pid, process.pid, 'pid 为当前进程')
    // touch 模拟另一脚本调用（进程更替后重写 pid）
    const t0 = 1_000_000
    touchRunHeartbeat(root, 'jackzz-t-1-aaa001', { pid: 424242, now: t0 })
    const second = JSON.parse(readFileSync(pidPath, 'utf8'))
    assert.equal(second.pid, 424242, 'touch 重写为当前 pid')
    assert.equal(second.t, t0, 'touch 刷新心跳时间戳')
  })
})

describe('isLiveLock 活性判定（注入 now/isPidAlive）', () => {
  const ALIVE = (pid) => pid === 111
  const mk = (t) => { const d = join(root, 'lk-' + Math.random().toString(36).slice(2, 8)); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'pid.json'), JSON.stringify({ pid: 111, t })); return d }
  it('PID 存活 + 心跳新鲜 → 活', async () => {
    const { isLiveLock } = await import('./lib.mjs')
    const d = mk(1000)
    assert.equal(isLiveLock(d, { now: 1000 + 14 * 60_000, isPidAlive: ALIVE }), true)
  })
  it('PID 已死 → 不活跃（崩溃/Ctrl-C/清理遗漏形态）', async () => {
    const { isLiveLock } = await import('./lib.mjs')
    const d = mk(1000)
    assert.equal(isLiveLock(d, { now: 1001, isPidAlive: () => false }), false)
  })
  it('PID 存活但心跳陈旧 → 不活跃（僵死/重启 PID 复用鉴别）', async () => {
    const { isLiveLock } = await import('./lib.mjs')
    const d = mk(1000)
    assert.equal(isLiveLock(d, { now: 1000 + 16 * 60_000, isPidAlive: ALIVE }), false)
  })
  it('pid.json 缺失/损坏 → 不活跃（宁少勿多）', async () => {
    const { isLiveLock } = await import('./lib.mjs')
    const empty = join(root, 'lk-empty'); mkdirSync(empty, { recursive: true })
    assert.equal(isLiveLock(empty, { now: 0, isPidAlive: ALIVE }), false)
    const corrupt = join(root, 'lk-corrupt'); mkdirSync(corrupt, { recursive: true })
    writeFileSync(join(corrupt, 'pid.json'), '{broken')
    assert.equal(isLiveLock(corrupt, { now: 0, isPidAlive: ALIVE }), false)
  })
  it('isPidAlive 抛 EPERM → 视为存活（Windows 跨用户进程）', async () => {
    const { isLiveLock } = await import('./lib.mjs')
    const d = mk(1000)
    const eperm = () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e }
    assert.equal(isLiveLock(d, { now: 1001, isPidAlive: eperm }), true)
  })
})

describe('runLockStats 活跃/总数统计 + deriveMaxParallel 上限', () => {
  it('只统计当日锁，live 为活跃子集', async () => {
    const { acquireRunLock, runLockStats } = await import('./lib.mjs')
    acquireRunLock(root, 'jackzz-t-2-aaa002')
    acquireRunLock(root, 'jackzz-t-3-aaa003')
    const s = runLockStats(root, { now: 2000, isPidAlive: (pid) => pid === process.pid, env: {} }) // #1475：env 注入隔离，全局 IDD_MAX_PARALLEL 不再影响断言
    assert.ok(s.total >= 3, '当日总数含 3 个新锁')
    assert.ok(s.live >= 2, '本进程持有的锁活跃（t-1 被 touch 测试改写为外来 pid，不计活）')
    assert.equal(s.cap, Infinity, '未设 IDD_MAX_PARALLEL = 不限（#1263）')
  })
  it('deriveMaxParallel：纯参数语义（#1263）——设 IDD_MAX_PARALLEL=该值，未设=不限', async () => {
    const { deriveMaxParallel } = await import('./lib.mjs')
    assert.equal(deriveMaxParallel({ env: {} }), Infinity, '未设参数 = 不限（自动推导已废除）')
    assert.equal(deriveMaxParallel({ env: { IDD_MAX_PARALLEL: '7' } }), 7)
    assert.equal(deriveMaxParallel({ env: { IDD_MAX_PARALLEL: '1' } }), 1)
    assert.equal(deriveMaxParallel({ env: { IDD_MAX_PARALLEL: '0' } }), Infinity, '非法值回落不限')
    assert.equal(deriveMaxParallel({ env: { IDD_MAX_PARALLEL: 'abc' } }), Infinity)
  })
})

// ---- 命名信号量 ----

describe('acquireSlot/releaseSlot 命名信号量', () => {
  it('limit=1：独占获取；release 后可再获取', async () => {
    const { acquireSlot, releaseSlot } = await import('./lib.mjs')
    const a = acquireSlot(root, 'install', { limit: 1, timeoutMs: 1, pollMs: 1, isPidAlive: () => true })
    assert.ok(a.ok)
    const b = acquireSlot(root, 'install', { limit: 1, timeoutMs: 1, pollMs: 1, isPidAlive: () => true })
    assert.equal(b.ok, false, '第二个获取被拒')
    releaseSlot(root, 'install', a.slotDir)
    const c = acquireSlot(root, 'install', { limit: 1, timeoutMs: 1, pollMs: 1, isPidAlive: () => true })
    assert.ok(c.ok, '释放后可再获取')
    releaseSlot(root, 'install', c.slotDir)
  })
  it('持锁者死亡 + 心跳陈旧 → steal 接管（mkdir 原子性防双抢）', async () => {
    const { acquireSlot, slotDirName } = await import('./lib.mjs')
    const base = join(root, 'steal-base'); mkdirSync(base, { recursive: true })
    const holder = join(base, slotDirName('install'), 'h1.holder'); mkdirSync(holder, { recursive: true })
    writeFileSync(join(holder, 'pid.json'), JSON.stringify({ pid: 999, t: 1000 }))
    const r = acquireSlot(base, 'install', { limit: 1, timeoutMs: 5, pollMs: 1, isPidAlive: () => false, now: 1000 + 20 * 60_000 })
    assert.ok(r.ok, '死锁目录被 steal')
  })
  it('持锁者死亡但心跳新鲜 → 不 steal（防误删刚接手的锁）', async () => {
    const { acquireSlot, slotDirName } = await import('./lib.mjs')
    const base = join(root, 'fresh-base'); mkdirSync(base, { recursive: true })
    const holder = join(base, slotDirName('install'), 'h1.holder'); mkdirSync(holder, { recursive: true })
    writeFileSync(join(holder, 'pid.json'), JSON.stringify({ pid: 999, t: 1000 }))
    const r = acquireSlot(base, 'install', { limit: 1, timeoutMs: 5, pollMs: 1, isPidAlive: () => false, now: 1001 })
    assert.equal(r.ok, false, '新鲜死锁不 steal，超时失败')
    assert.ok(String(r.error).includes('install'), '报错含资源名')
  })
  it('limit=2 允许两个并发持有', async () => {
    const { acquireSlot, releaseSlot } = await import('./lib.mjs')
    const a = acquireSlot(root, 'verify', { limit: 2, timeoutMs: 1, pollMs: 1, isPidAlive: () => true })
    const b = acquireSlot(root, 'verify', { limit: 2, timeoutMs: 1, pollMs: 1, isPidAlive: () => true })
    assert.ok(a.ok && b.ok)
    releaseSlot(root, 'verify', a.slotDir); releaseSlot(root, 'verify', b.slotDir)
  })
})

// ---- run() 超时 ----

describe('run() timeoutMs 全局超时', () => {
  it('子进程超时 → ok:false 带超时标记，不永久挂死', async () => {
    const { run } = await import('./lib.mjs')
    const t0 = Date.now()
    const r = run(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { allowFail: true, timeoutMs: 400 })
    const dt = Date.now() - t0
    assert.equal(r.ok, false)
    assert.equal(r.timedOut, true, '标记 timedOut')
    assert.ok(dt < 10_000, '在超时上限附近返回而非挂死')
  })
  it('未超时的命令正常返回', async () => {
    const { run } = await import('./lib.mjs')
    const r = run(process.execPath, ['-e', 'console.log(1)'], { timeoutMs: 10_000 })
    assert.equal(r.ok, true)
  })
})

// ---- guard verify-loop 真实错误 tail ----

describe('verifyErrorTail 过滤样板行提取真实错误', () => {
  it('剔除 turbo/pnpm 样板，保留真实错误行', async () => {
    const { verifyErrorTail } = await import('../execute/guard.mjs')
    const out = [
      'ERROR  command (E:\\x\\apps\\web) D:\\pnpm\\pnpm.CMD run typecheck exited (2)',
      'ERROR  run failed: command  exited (2)',
      'apps/web/src/foo.vue:12:3 - error TS2304: Cannot find name "STATUS_TAG".',
      'apps/admin/src/bar.ts:5:1 - error TS2305: Module has no exported member.',
    ].join('\n')
    const r = verifyErrorTail(out, 3)
    assert.equal(r.lines.length, 2, '样板行被剔除')
    assert.ok(r.tail.includes('TS2304'), 'tail 含真实错误码')
    assert.ok(r.lines[0].includes('TS2304'), '保持原顺序')
  })
  it('全部为样板时回退原始尾段（不空转）', async () => {
    const { verifyErrorTail } = await import('../execute/guard.mjs')
    const r = verifyErrorTail('ERROR  run failed: command exited (2)', 3)
    assert.ok(r.tail.length > 0, '回退非空')
  })
})

// ---- 时间戳 ----

describe('nowStamp 日志时间戳', () => {
  it('输出 HH:MM:SS', async () => {
    const { nowStamp } = await import('./lib.mjs')
    assert.match(nowStamp(new Date('2026-08-29T05:06:07Z')), /^\d{2}:\d{2}:\d{2}$/)
  })
})

// ---- slot 物理目录名跨平台安全（#1272：name 含冒号在 Windows 目录名非法，mkdir ENOENT）----

describe('slotDirName + acquireSlot 物理目录名安全（#1272）', () => {
  it('slotDirName：非法字符清洗为 -，sha1 8hex 后缀，同名稳定', async () => {
    const { slotDirName } = await import('./lib.mjs')
    const d = slotDirName('pkg-cache:pnpm')
    assert.ok(!/[<>:"/\|?*]/.test(d), '物理名无 Windows 非法字符')
    assert.ok(d.startsWith('pkg-cache-pnpm-'), '可读前缀保留')
    assert.match(d, /-[0-9a-f]{8}$/, 'sha1 8hex 后缀')
    assert.equal(d, slotDirName('pkg-cache:pnpm'), '同名稳定')
  })
  it('清洗后同形异名靠 hash 后缀不碰撞', async () => {
    const { slotDirName } = await import('./lib.mjs')
    assert.notEqual(slotDirName('a:b'), slotDirName('a?b'))
  })
  it('acquireSlot：含冒号的 name 在任意平台成功建目录（Windows 实测红→绿）', async () => {
    const { acquireSlot, releaseSlot, slotDirName } = await import('./lib.mjs')
    const r = acquireSlot(root, 'pkg-cache:pnpm', { timeoutMs: 1, pollMs: 1 })
    assert.ok(r.ok, `acquire 成功: ${r.error ?? ''}`)
    assert.ok(!basename(r.slotDir).includes(':'), 'holder 目录落在安全物理名下')
    assert.ok(existsSync(join(root, slotDirName('pkg-cache:pnpm'))), '物理目录按 slotDirName 命名')
    releaseSlot(root, 'pkg-cache:pnpm', r.slotDir)
  })
  it('mkdir 失败返回 kind=create-failed（baseDir 指向普通文件）', async () => {
    const { acquireSlot } = await import('./lib.mjs')
    const f = join(root, 'not-a-dir-' + Math.random().toString(36).slice(2, 6))
    writeFileSync(f, 'x')
    const r = acquireSlot(f, 'pkg-cache:pnpm', { timeoutMs: 1, pollMs: 1 })
    assert.ok(!r.ok)
    assert.equal(r.kind, 'create-failed')
  })
  it('busy 超时返回 kind=busy 且错误含物理目录路径', async () => {
    const { acquireSlot, slotDirName } = await import('./lib.mjs')
    const a = acquireSlot(root, 'busy-slot:x', { limit: 1, timeoutMs: 1, pollMs: 1, isPidAlive: () => true })
    assert.ok(a.ok)
    const b = acquireSlot(root, 'busy-slot:x', { limit: 1, timeoutMs: 1, pollMs: 1, isPidAlive: () => true })
    assert.ok(!b.ok)
    assert.equal(b.kind, 'busy')
    assert.ok(b.error.includes(slotDirName('busy-slot:x')), '错误附物理目录路径')
  })
})
