// riskpolicy.mjs 纯函数回归测试（#1850 风险分级路由）
// 运行：node --test .agents/skills/idd/scripts/execute/riskpolicy.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadPolicy, classifyChangedPaths, routeDecision, DEFAULT_POLICY_PATH } from './riskpolicy.mjs'

test('#1850 loadPolicy：文件缺失/损坏 → null（fail-open 全量 allow）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'riskpol-'))
  assert.equal(loadPolicy(dir), null)
  mkdirSync(join(dir, 'docs', 'prod'), { recursive: true })
  writeFileSync(join(dir, DEFAULT_POLICY_PATH), '{broken json')
  assert.equal(loadPolicy(dir), null)
  rmSync(dir, { recursive: true, force: true })
})

test('#1850 loadPolicy：合法清单解析，坏条目剔除', () => {
  const dir = mkdtempSync(join(tmpdir(), 'riskpol-'))
  mkdirSync(join(dir, 'docs', 'prod'), { recursive: true })
  writeFileSync(join(dir, DEFAULT_POLICY_PATH), JSON.stringify({
    denyByDefault: [
      { id: 'external-integration', paths: ['infra/oss', 'apps/api/src/payments'] },
      { bad: true },
    ],
    declareByDefault: [{ id: 'schema-extend', paths: ['packages/db/migrations'] }],
  }))
  const p = loadPolicy(dir)
  assert.equal(p.deny.length, 1)
  assert.equal(p.deny[0].id, 'external-integration')
  assert.equal(p.declare.length, 1)
  rmSync(dir, { recursive: true, force: true })
})

test('#1850 classifyChangedPaths：deny/declare 命中；deny 优先；无 policy 全空', () => {
  const policy = {
    deny: [{ id: 'external-integration', paths: ['infra/oss'] }],
    declare: [{ id: 'schema-extend', paths: ['packages/db'] }],
  }
  const r = classifyChangedPaths(['apps/web/src/a.vue', 'INFRA/OSS/config.yml'], policy)
  assert.deepEqual(r.deny, ['external-integration'])
  assert.deepEqual(r.declare, [])
  assert.deepEqual(classifyChangedPaths(['packages/db/migrations/001.sql'], policy).declare, ['schema-extend'])
  assert.deepEqual(classifyChangedPaths(['apps/api/x.ts'], null), { deny: [], declare: [] })
})

test('#1850 routeDecision：deny 命中且无 review-required → 拦截；有标签放行', () => {
  const cls = { deny: ['external-integration'], declare: [] }
  const blocked = routeDecision(cls, ['enhancement'])
  assert.equal(blocked.ok, false)
  assert.equal(blocked.needsReviewRequired, true)
  assert.equal(routeDecision(cls, ['review-required']).ok, true)
  assert.equal(routeDecision({ deny: [], declare: ['schema-extend'] }, []).ok, true)
})
