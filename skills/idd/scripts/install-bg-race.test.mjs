// #1291 install-bg 装配竞态契约测试：claim 必须在 createRunWorktree + verifyRunWorktree
// 都通过之后才 spawnDetached(install-bg.mjs)——spawn 先于 checkout 完成时，pnpm install
// 会抢在 package.json 落盘前启动，以 ERR_PNPM_NO_PKG_MANIFEST 秒败（2026-08-29 实测，
// sidecar 2s 内 rc=1，install-wait 连锁被拦）。纯源码契约断言（同 #1134 assemble-gate 风格）。
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const S = (f) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), f), 'utf8')

describe('#1291 install-bg 装配竞态', () => {
  const claim = S('claim.mjs')

  test('install 启动统一收口 startInstallBg，spawnDetached 在其定义内', () => {
    const defAt = claim.indexOf('const startInstallBg =')
    const spawnAt = claim.indexOf("spawnDetached(join(SCRIPTS_DIR, 'install-bg.mjs')")
    assert.ok(defAt >= 0, 'claim.mjs 缺 startInstallBg 收口')
    assert.ok(spawnAt > defAt, 'install-bg spawn 必须在 startInstallBg 定义内（两条 worktree 路径共用）')
    assert.equal(claim.indexOf('const startInstallBg =', defAt + 1), -1, 'startInstallBg 只能定义一次')
  })

  test('#1883 两条 worktree 路径都必须启动 install（复用路径此前零 install）', () => {
    assert.match(claim, /if \(bgEnabled\) startInstallBg\(process\.env\.WORKTREE_DIR\)/, '复用兜底 worktree 路径必须启动 install')
    assert.match(claim, /if \(bgEnabled\) startInstallBg\(WT\)/, '新建 worktree 路径必须启动 install')
    // env=0 同步路径同样两分支覆盖，且都落 sidecar [done] 终态（install-wait 契约）
    assert.match(claim, /markSyncDone\(installSidecar\(\), syncInstall\(process\.env\.WORKTREE_DIR\), 'sync install'\)/)
    assert.match(claim, /markSyncDone\(installSidecar\(\), syncInstall\(WT\), 'sync install'\)/)
  })

  test('spawn 晚于 checkout：装配阶段 install 一律 skipped，真实 install 在装配/verify 之后', () => {
    const createAt = claim.indexOf('createRunWorktree(')
    const verifyAt = claim.indexOf('verifyRunWorktree(WT)')
    const cleanCallAt = claim.indexOf('startInstallBg(WT)')
    assert.ok(createAt >= 0 && verifyAt >= 0)
    assert.match(claim, /install: \(\) => \(\{ ok: true, skipped: true \}\)/, '装配阶段 install 必须 skipped（真实 install 移后）')
    assert.doesNotMatch(claim, /\{ install: syncInstall \}/, '装配内不得再挂同步 install（#1883 起统一移到 verify 后）')
    assert.ok(cleanCallAt > verifyAt, '新建路径的 install 必须在 verifyRunWorktree 之后调用')
  })

  test('spawn 失败回落同步 install（不静默丢失 install）', () => {
    const spawnAt = claim.indexOf("spawnDetached(join(SCRIPTS_DIR, 'install-bg.mjs')")
    const fallbackAt = claim.indexOf('syncInstall(wtDir)', spawnAt)
    assert.ok(fallbackAt > spawnAt, 'spawn 失败后必须就近回落 syncInstall(wtDir)')
    assert.match(claim, /markSyncDone\(sidecar, sync, `sync fallback:/, '回落路径必须落 sidecar [done] 终态（#1432）')
  })

  test('同步回退路径仍持 pkg-cache 信号量（#1134 语义保持）', () => {
    // #1345：信号量名经 detectPackageManager 探测（pkg-cache:${pm.tool} 形态）——#1134 互斥语义保持
    assert.match(claim, /acquireSlot\(machineSlotBase\(\), slotName/)
    assert.match(claim, /releaseSlot\(machineSlotBase\(\), slotName/)
    assert.match(claim, /detectPackageManager/)
  })
})
