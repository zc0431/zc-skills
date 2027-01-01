// hasDeliveryPlaceholder 单测（#76：deliver 与 finalize-log 共用的占位检测）。
// 背景：deliver 曾用陈旧 $LOG 生成 PR body，「## 交付（待回填）」占位流出到 PR 描述。
import test from 'node:test'
import assert from 'node:assert/strict'
import { hasDeliveryPlaceholder } from '../core/lib.mjs'

test('hasDeliveryPlaceholder: 占位变体全命中（#76）', () => {
  assert.equal(hasDeliveryPlaceholder('## 交付\n（待回填）'), true)
  assert.equal(hasDeliveryPlaceholder('## 交付\n（待填）'), true)
  assert.equal(hasDeliveryPlaceholder('待 deliver 后回填'), true)
  assert.equal(hasDeliveryPlaceholder('待deliver后回填'), true)
  assert.equal(hasDeliveryPlaceholder('## 单行总结\n（待回填）'), true)
})

test('hasDeliveryPlaceholder: 真实交付内容不误报', () => {
  assert.equal(hasDeliveryPlaceholder('## 交付\nPR #5854 https://github.com/x/pull/5854'), false)
  assert.equal(hasDeliveryPlaceholder('commit 945bc44ff，5 files +72/-7'), false)
  assert.equal(hasDeliveryPlaceholder(''), false)
  assert.equal(hasDeliveryPlaceholder(null), false)
  assert.equal(hasDeliveryPlaceholder(undefined), false)
})
