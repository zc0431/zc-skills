// scenario.mjs 纯函数层回归测试（#1849 测试用例活体闭环）
// 运行：node --test .agents/skills/idd/scripts/execute/scenario.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { run } from '../core/lib.mjs'
import { parseScenarioMatrix, sliceScenarioRows, diffSpecRows, extractRemovedTests, gateDecision, resolveRepoRoot } from './scenario.mjs'

const SAMPLE = `
## 场景行为矩阵
### 话题
| ID | 场景 | 前置条件 | 预期行为 | 路径锚点 | 用例映射 |
|---|---|---|---|---|---|
| TOPIC-01 | 游客访问 | 未登录 | 拒绝 | apps/web/src/topic.vue | apps/web/test/topic.test.mjs |
| TOPIC-02 | 按热度候选 | 已登录 | 降序返回 | apps/web/src/topic.vue, POST /api/topics | 待补 |
| PAY-01 | 支付回调 | 签名有效 | 幂等入账 | apps/api/pay | apps/api/test/pay.test.ts |

模板占位行不应进结果：
| ID | 场景 | 前置条件 | 预期行为 | 路径锚点 | 用例映射 |
| <BIZ>-01 | 占位 | … | … | … | … |
`

test('#1849 parseScenarioMatrix：按表头名映射列，模板占位行剔除', () => {
  const rows = parseScenarioMatrix(SAMPLE)
  assert.equal(rows.length, 3)
  assert.equal(rows[0].id, 'TOPIC-01')
  assert.deepEqual(rows[0].anchors, ['apps/web/src/topic.vue'])
  assert.equal(rows[1].caseRef, '待补')
})

test('#1849 sliceScenarioRows：按锚点/用例/ID/标题切片；空 patterns 返回空（防全量灌上下文）', () => {
  const rows = parseScenarioMatrix(SAMPLE)
  assert.deepEqual(sliceScenarioRows(rows, []), [])
  const hit = sliceScenarioRows(rows, ['topic.vue'])
  assert.deepEqual(hit.map((r) => r.id), ['TOPIC-01', 'TOPIC-02'])
  assert.equal(sliceScenarioRows(rows, ['apps/api']).length, 1)
})

test('#1849 diffSpecRows：删行/语义列变更按 ID 对齐；行序与锚点格式漂移不计', () => {
  const base = [
    { id: 'A-01', title: 'x', expect: 'y', anchors: ['a.ts'], caseRef: 't1' },
    { id: 'A-02', title: 'x2', expect: 'y2', anchors: ['b.ts'], caseRef: 't2' },
  ]
  const head = [
    { id: 'A-02', title: 'x2', expect: '新预期', anchors: ['b.ts'], caseRef: 't2' }, // expect 变
    { id: 'A-03', title: 'new', expect: 'n', anchors: ['c.ts'], caseRef: 't3' }, // 新增不算变更
  ]
  const d = diffSpecRows(base, head)
  assert.deepEqual(d.removedIds, ['A-01'])
  assert.deepEqual(d.changed, [{ id: 'A-02', field: 'expect', from: 'y2', to: '新预期' }])
})

test('#1849 extractRemovedTests：只认 - 行的 it/test 首参', () => {
  const diff = [
    '+++ b/apps/web/test/x.test.mjs',
    '-  it("旧用例 A", async () => {',
    "-  test('旧用例 B', () => {",
    '+  it("新用例", () => {',
    '-  expect(1).toBe(1)',
  ].join('\n')
  assert.deepEqual(extractRemovedTests(diff), [
    { file: 'b/apps/web/test/x.test.mjs', name: '旧用例 A' },
    { file: 'b/apps/web/test/x.test.mjs', name: '旧用例 B' },
  ])
})

test('#1849 gateDecision：未声明变更逐条列 violation；声明后放行', () => {
  const specDiff = { removedIds: ['A-01'], changed: [{ id: 'A-02', field: 'expect', from: 'y2', to: '新' }] }
  const removedTests = [{ file: 't.test.mjs', name: '旧用例 A' }]
  const v = gateDecision({ specDiff, removedTests, declaration: '', contractTouched: true, contractDeclared: false })
  assert.equal(v.ok, false)
  assert.equal(v.violations.length, 4)
  const pass = gateDecision({
    specDiff, removedTests, contractTouched: true,
    declaration: '## 行为变更声明\n- #A-01 删行裁决；#A-02 预期变更；移除「旧用例 A」；shared 契约扩展三处同 PR',
    contractDeclared: true,
  })
  assert.equal(pass.ok, true)
})

test('#1849 gateDecision：无变更/无契约触碰 → 直接放行', () => {
  assert.equal(gateDecision({ specDiff: { removedIds: [], changed: [] }, removedTests: [], declaration: '', contractTouched: false, contractDeclared: false }).ok, true)
})

// #60 REPO_ROOT 解析链回归：全局分发态（~/.agents/skills 软链 → share--skills clone）与
// 子目录 cwd（app-scoped verify-loop 跑 frontend/）曾让 docs/prod 扫描恒空、场景切片
// 静默 fail-open。解析链 = WORKTREE_DIR（权威）→ git toplevel → 脚本相对走（兜底）。
test('#60 resolveRepoRoot：WORKTREE_DIR 优先于 git toplevel（per-run env 是权威源）', () => {
  const wt = realpathSync(mkdtempSync(join(tmpdir(), 'idd-scn-wt-')))
  writeFileSync(join(wt, '.git'), 'gitdir: /nonexistent') // worktree 形态：.git 是文件
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'idd-scn-other-')))
  run('git', ['init', '-q', other])
  const sub = join(other, 'sub')
  mkdirSync(sub, { recursive: true })
  assert.equal(resolveRepoRoot({ WORKTREE_DIR: wt }, sub), wt)
  rmSync(wt, { recursive: true, force: true })
  rmSync(other, { recursive: true, force: true })
})

test('#60 resolveRepoRoot：WORKTREE_DIR 陈旧（worktree 已回收）时回落 git toplevel', () => {
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'idd-scn-stale-')))
  run('git', ['init', '-q', other])
  const sub = join(other, 'sub')
  mkdirSync(sub, { recursive: true })
  assert.equal(resolveRepoRoot({ WORKTREE_DIR: join(other, 'gone') }, sub), other)
  rmSync(other, { recursive: true, force: true })
})

test('#60 resolveRepoRoot：无 WORKTREE_DIR 取 git toplevel——子目录 cwd 也解析到仓库根', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'idd-scn-git-')))
  run('git', ['init', '-q', repo])
  const sub = join(repo, 'frontend', 'src')
  mkdirSync(sub, { recursive: true })
  assert.equal(resolveRepoRoot({}, sub), repo)
  rmSync(repo, { recursive: true, force: true })
})

test('#60 resolveRepoRoot：非 git 环境回落「最近 .git 祖先」——零目录名假设（#63 可移植）', () => {
  const nogit = mkdtempSync(join(tmpdir(), 'idd-scn-nogit-'))
  const r = resolveRepoRoot({}, nogit)
  // 通用化可移植（#63）：不断言任何具体 clone/机器目录名——只表达结构契约：
  // 回落值是一个 git 根、且是本脚本所在目录（与 scenario.mjs 同目录）的祖先或
  // 自身。全局分发态（落 skill 实体根）与项目安装态（落 repo 根）双形式下都成立
  assert.ok(existsSync(join(r, '.git')), `回落值应是 git 根：${r}`)
  const here = fileURLToPath(new URL('.', import.meta.url))
  assert.ok(here === r || here.startsWith(r + '/'), `回落值应是脚本位置的 .git 祖先：${r}`)
  rmSync(nogit, { recursive: true, force: true })
})
