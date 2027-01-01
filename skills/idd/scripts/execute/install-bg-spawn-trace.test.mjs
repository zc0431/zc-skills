// #1432 回归：install-bg spawn 失败无留痕（2026-08-30 run jackzz-33508 实测 sidecar/pidfile
// 双缺失，install-wait 误报提前失败而依赖其实已由同步回退装好）。
// 契约：①spawn 失败回落同步 install 后必须写 sidecar 终态（install-wait 按 #1335 收口，
// 不因回退路径缺 sidecar 误报）；②spawnDetached 挂异步 error 留痕到 outPath；
// ③claim spawn 后校验 sidecar 已创建；④install-wait 提前失败路径落痕到运行日志。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS = dirname(fileURLToPath(import.meta.url))
const S = (f) => readFileSync(join(SCRIPTS, f), 'utf8')

test('claim：spawn 失败回落同步 install 后写 sidecar 终态（#1432；#1883 起收口在 startInstallBg 内）', () => {
  const claim = S('../claim/claim.mjs')
  const fallbackAt = claim.indexOf('syncInstall(wtDir)', claim.indexOf("spawnDetached(join(SCRIPTS_DIR, 'execute', 'install-bg.mjs')"))
  assert.ok(fallbackAt > 0, 'claim.mjs 应有 spawn 失败回落 syncInstall')
  // 回退后应就近经 markSyncDone 写 sidecar [done] 终态，让 install-wait 不误报
  const tail = claim.slice(fallbackAt, fallbackAt + 400)
  assert.match(tail, /markSyncDone\(sidecar, sync, `sync fallback:/, '回退路径须落 sidecar [done] 终态（sync fallback 来源）')
})

test('spawnDetached：挂异步 error 留痕到 outPath（#1432）', () => {
  const lib = S('../core/lib.mjs')
  const fnAt = lib.indexOf('export function spawnDetached')
  const body = lib.slice(fnAt, lib.indexOf('\n}', fnAt))
  assert.match(body, /child\.on\('error'/, 'spawnDetached 须监听异步 error 事件')
  assert.match(body, /\[spawn-error\]/, 'error 事件须以 [spawn-error] 标记写入 outPath')
})

test('claim：spawn 成功后校验 sidecar 已创建，缺失按失败回落（#1432）', () => {
  const claim = S('../claim/claim.mjs')
  const spawnAt = claim.indexOf("spawnDetached(join(SCRIPTS_DIR, 'execute', 'install-bg.mjs')")
  const verifyAt = claim.indexOf('existsSync(sidecar)', spawnAt)
  assert.ok(verifyAt > spawnAt, 'spawn 后应 existsSync(sidecar) 校验')
})

test('install-wait：提前失败路径落痕到运行日志（#1432 行为测试）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iw-trace-'))
  try {
    const logPath = join(dir, 't-trace.md')
    writeFileSync(logPath, '# log\n')
    const env = { RUN_ID: 't-trace', LOG: logPath, LOG_ROOT: dir }
    const r = spawnSync('node', [join(SCRIPTS, 'install-wait.mjs'), '6000'], {
      env: { ...process.env, ...env, IDD_INSTALL_GRACE_MS: '150' },
      encoding: 'utf8',
      timeout: 15_000,
    })
    assert.notEqual(r.status, 0)
    const after = readFileSync(logPath, 'utf8')
    assert.match(after, /install-wait 提前失败/, '运行日志应留痕提前失败及证据')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
