// decideFetchFallback 单测（#76：init-run fetch 三连——重试/降级/失败）。
// 旧行为单次 fetch 失败即 fail：代理环境网络瞬断 = 无法开工（2026-10-28 实录）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { decideFetchFallback } from './init-run.mjs'

test('decideFetchFallback: fetch 成功直接继续', () => {
  assert.deepEqual(decideFetchFallback({ fetched: true, attemptsLeft: 0, localRefExists: false }), { action: 'proceed' })
})

test('decideFetchFallback: 首次失败且还有attempt → 重试（#76）', () => {
  assert.equal(decideFetchFallback({ fetched: false, attemptsLeft: 1, localRefExists: false }).action, 'retry')
})

test('decideFetchFallback: 重试后失败但有本地 ref → 降级继续（#76）', () => {
  const v = decideFetchFallback({ fetched: false, attemptsLeft: 0, localRefExists: true })
  assert.equal(v.action, 'degrade')
  assert.match(v.reason, /upstream\/main/)
})

test('decideFetchFallback: 重试后失败且无本地 ref → 才失败退出（#76）', () => {
  const v = decideFetchFallback({ fetched: false, attemptsLeft: 0, localRefExists: false })
  assert.equal(v.action, 'fail')
  assert.match(v.reason, /无 upstream\/main ref/)
})
