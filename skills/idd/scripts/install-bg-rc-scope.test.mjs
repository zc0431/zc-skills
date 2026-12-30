// #1475 回归：install-bg.mjs 的 `let rc = 1` 原先声明在 try 块内部，而 `process.exit(rc)`
// 在块外——正常完成路径必抛 ReferenceError: rc is not defined（2026-08-31 run 实测：
// sidecar 已写 [done] rc=0 但进程 exit 1 + stderr 崩溃，install-wait 误判 spawn 死亡）。
// 契约：rc 声明必须位于外层 try 之前（作用域覆盖到 process.exit(rc)），且 CLI 真实
// 调用路径成功时 exit 0、无 stderr 崩溃、sidecar 落 [done] rc=0 终态。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS = dirname(fileURLToPath(import.meta.url))
const S = (f) => readFileSync(join(SCRIPTS, f), 'utf8')

test('install-bg：rc 声明在 try 块外，作用域覆盖 process.exit(rc)（#1475）', () => {
  const src = S('install-bg.mjs')
  const declAt = src.indexOf('let rc = 1')
  const tryAt = src.indexOf('try {', src.indexOf('const pm = detectPackageManager'))
  const exitAt = src.lastIndexOf('process.exit(rc)')
  assert.ok(declAt > 0, '应存在 let rc = 1 声明')
  assert.ok(exitAt > 0, '应存在 process.exit(rc)')
  assert.ok(declAt < tryAt, 'rc 声明须位于外层 try 之前（不能在块内作用域）')
  assert.ok(exitAt > tryAt, 'process.exit(rc) 在 try 之后正常收尾路径')
})

test('install-bg：CLI 真实调用成功路径 exit 0 + sidecar [done] rc=0 + 无 stderr 崩溃（#1475）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ib-rc-'))
  const sidecar = join(dir, 'install.log')
  try {
    // #45：sanity 要求 node_modules 真实落盘——mock 的 install 命令不装依赖，fixture 预建
    mkdirSync(join(dir, 'node_modules'), { recursive: true })
    const r = spawnSync(
      process.execPath,
      [join(SCRIPTS, 'install-bg.mjs'), dir, sidecar],
      { encoding: 'utf8', env: { ...process.env, IDD_INSTALL_CMD: 'node -e process.exit(0)' }, timeout: 60_000 },
    )
    assert.match(String(r.stderr), /^(?!.*ReferenceError)/s, '不得抛 ReferenceError')
    assert.equal(r.status, 0, `exit 0，实际 ${r.status}；stderr=${r.stderr}`)
    const side = readFileSync(sidecar, 'utf8')
    assert.match(side, /\[done\] rc=0/, 'sidecar 须落成功终态')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// #45 端到端：install 命令假成功（rc=0）但 node_modules 未落盘 = 0 秒假完成形态——
// sanity 必须把终态改写成 rc=1 并在 sidecar 留痕，install-wait 不误判就绪。
test('install-bg：命令假成功但 node_modules 未落盘 → exit 1 + sidecar 记 sanity 失败（#45）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ib-sanity-'))
  const sidecar = join(dir, 'install.log')
  try {
    const r = spawnSync(
      process.execPath,
      [join(SCRIPTS, 'install-bg.mjs'), dir, sidecar],
      { encoding: 'utf8', env: { ...process.env, IDD_INSTALL_CMD: 'node -e process.exit(0)' }, timeout: 60_000 },
    )
    assert.equal(r.status, 1, `假完成必须 exit 1，实际 ${r.status}`)
    const side = readFileSync(sidecar, 'utf8')
    assert.match(side, /install sanity 失败/, 'sidecar 须记 sanity 失败原因')
    assert.match(side, /\[done\] rc=1/, '终态 rc 须被改写为 1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
