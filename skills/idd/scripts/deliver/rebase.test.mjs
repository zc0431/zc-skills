// #66/L10 回归：rebase.mjs WEB_PKG——机械冲突例外④的作用路径默认 apps/web/package.json，
// 可经 IDD_WEB_PKG 覆盖（可移植性：不把单一宿主仓的目录结构焊死进 skill）。
// 运行：node --test idd/scripts/deliver/rebase.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

test('WEB_PKG 默认值（宿主仓既有行为不变）', async () => {
  delete process.env.IDD_WEB_PKG
  const { WEB_PKG } = await import('./rebase.mjs?default')
  assert.equal(WEB_PKG, 'apps/web/package.json')
})

test('WEB_PKG 经 IDD_WEB_PKG 覆盖（换目录结构的仓可配置）', async () => {
  process.env.IDD_WEB_PKG = 'packages/web/package.json'
  const mod = await import('./rebase.mjs?override=' + Date.now())
  assert.equal(mod.WEB_PKG, 'packages/web/package.json')
  delete process.env.IDD_WEB_PKG
})
