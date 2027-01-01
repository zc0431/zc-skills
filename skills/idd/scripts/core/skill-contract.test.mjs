// #732：SKILL.md 契约接线断言——归属控制（#730/#731）已落库但文档未记载即漂移。
// 断言只认稳定关键词 token（不锚整句——文档措辞演进不误红），与 #293 接线断言同思路的文档版。
// 运行：node --test .agents/skills/idd/scripts/core/skill-contract.test.mjs（skill-test 工作流 / pnpm test 拉入）
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SKILL_MD = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'SKILL.md')
// 阶段化渐进加载：契约内容分布在 SKILL.md 与各分册——断言对象取合并文档
const { readdirSync } = await import('node:fs')
const DOC = ['SKILL.md', ...readdirSync(dirname(SKILL_MD)).filter(f => f.endsWith('.md') && f !== 'SKILL.md')]
  .map(f => readFileSync(join(dirname(SKILL_MD), f), 'utf8')).join('\n')
const doc = DOC

test('#732 契约：SKILL.md 记 DEV_ID 身份定义（git user.name 派生、缺失 fail-open）', () => {
  assert.ok(doc.includes('DEV_ID'), '缺 DEV_ID 身份定义')
  assert.ok(/DEV_ID[^\n]*fail-open|fail-open[^\n]*DEV_ID/.test(doc) || doc.includes('fail-open'), '缺 fail-open 语义')
})

test('#732 契约：三类归属控制齐备——claim 点名 / 建者锁 creator: / 系列锁 holder:', () => {
  assert.ok(doc.includes('claim:any'), '缺 claim 点名/放开（claim:any）')
  assert.ok(doc.includes('creator:'), '缺建者锁标签形态 creator:')
  assert.ok(doc.includes('holder:'), '缺系列锁标签形态 holder:')
  assert.ok(doc.includes('建者锁'), '缺建者锁中文名')
  assert.ok(doc.includes('系列锁'), '缺系列锁中文名')
})

test('#732 契约：脚本索引表登记归属判定与执行点', () => {
  // #1876 拆册后脚本索引表迁至 SCRIPTS.md（SKILL.md 只留指针）——两处其一登记即算契约成立
  const idx = readFileSync(join(dirname(SKILL_MD), 'SCRIPTS.md'), 'utf8')
  const registry = doc + idx
  assert.ok(registry.includes('ownershipAllows'), '索引表 lib.mjs 行缺 ownershipAllows 纯判定')
  assert.ok(/pick-issue\.mjs[^\n]*归属/.test(registry), '索引表 pick-issue 行缺归属快筛')
  assert.ok(/create-issue\.mjs[^\n]*建者锁/.test(registry), '索引表 create-issue 行缺建者锁打标')
})

// #918：终态摘标签契约——关单路径不走 releaseClaim，残留认领/holder 标签会把系列锁变幽灵
test('#918 契约：finalize close/delivered 与 recovery-sweep close-candidate 都调 stripClaimLabels', () => {
  const dir = dirname(fileURLToPath(import.meta.url))
  const fin = readFileSync(join(dir, '..', 'deliver', 'finalize.mjs'), 'utf8')
  const sweep = readFileSync(join(dir, '..', 'recover', 'recovery-sweep.mjs'), 'utf8')
  assert.ok(/import\s*\{[^}]*stripClaimLabels/.test(fin), 'finalize.mjs 未导入 stripClaimLabels')
  assert.equal((fin.match(/stripClaimLabels\(N\)/g) ?? []).length >= 2, true, 'finalize.mjs close 与 delivered 路径未都摘认领标签')
  assert.ok(/import\s*\{[^}]*stripClaimLabels/.test(sweep), 'recovery-sweep.mjs 未导入 stripClaimLabels')
  assert.ok(/stripClaimLabels\(n/.test(sweep), 'recovery-sweep close-candidate 输出处未摘认领标签')
})

test('#918 契约：SKILL.md 记载系列锁只认活跃持有（CLOSED/幽灵兄弟不锁）与点名短路', () => {
  assert.ok(/点名[^\n]*短路|短路[^\n]*点名/.test(doc), '缺 claim 点名短路系列锁语义')
  assert.ok(/CLOSED[^\n]*兄弟|已关闭[^\n]*兄弟/.test(doc), '缺 CLOSED 兄弟不锁语义')
  assert.ok(doc.includes('stripClaimLabels'), '缺终态摘标签（stripClaimLabels）记载')
})
