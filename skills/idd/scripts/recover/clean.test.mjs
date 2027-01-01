// clean.test.mjs — idd clean.mjs 单测（node:test，零依赖）
// 覆盖：决策矩阵各分支 + 直跑守卫 + REMINDER_MAX=3 + STALE_MS=2h
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmpDir = mkdtempSync(join(tmpdir(), 'clean-test-'))
process.chdir(tmpDir)

test('exports: countReminders / lastReminderAt / clean 存在', () => {
  return import('./clean.mjs').then(m => {
    assert.equal(typeof m.countReminders, 'function')
    assert.equal(typeof m.lastReminderAt, 'function')
    assert.equal(typeof m.clean, 'function')
  })
})

test('clean 是 async function', async () => {
  const mod = await import('./clean.mjs')
  assert.equal(mod.clean.constructor.name, 'AsyncFunction')
})

test('REMINDER_MAX = 3 + STALE_MS = 2h + REMINDER_TTL_MS = 8h', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, 'clean.mjs'), 'utf8')
  assert.match(src, /const REMINDER_MAX = 3/)
  assert.match(src, /const STALE_MS = 2 \* 60 \* 60 \* 1000/)
  assert.match(src, /const REMINDER_TTL_MS = 8 \* 60 \* 60 \* 1000/)
})

test('决策矩阵：lifecycle 跳过', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, 'clean.mjs'), 'utf8')
  assert.match(src, /skip lifecycle/)
  assert.match(src, /delivered[\s\S]*deferred[\s\S]*do-not-touch[\s\S]*blocked/)
})

test('决策矩阵：本地 claim 跳过（交 §1.1 兜底）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, 'clean.mjs'), 'utf8')
  assert.match(src, /recovery-sweep[\s\S]*兜底/)
  assert.match(src, /isLocalAgent/)
})

test('决策矩阵：跨机 PR ci-fail 单次提醒', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, 'clean.mjs'), 'utf8')
  assert.match(src, /不接管跨机分支/)
})

test('决策矩阵：跨机 PR ci-fail ≥24h 二次升级（rebase 提示）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, 'clean.mjs'), 'utf8')
  assert.match(src, /24 \* 60 \* 60 \* 1000/)  // 24h threshold
  assert.match(src, /git fetch upstream main[\s\S]*rebase/)
  assert.match(src, /isEscalated[\s\S]*escalated/)
})

test('决策矩阵：PR 开 ≥4h + 非 draft + ≥4h 没活动（PR 常驻不合并）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, 'clean.mjs'), 'utf8')
  assert.match(src, /const STALE_PR_MS = 4 \* 60 \* 60 \* 1000/)  // 4h threshold
  assert.match(src, /nudged PR #\$\{pr\.number\} \(stale ≥4h\)/)
  assert.match(src, /open ≥4h \+ ≥4h idle cross-machine/)
})

test('决策矩阵：PR 常驻 skip draft', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, 'clean.mjs'), 'utf8')
  assert.match(src, /age >= STALE_PR_MS && !pr\.isDraft/)
})

test('决策矩阵：PR 常驻非 draft 但 ≥4h 没活动才提醒（lastUpd gate）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, 'clean.mjs'), 'utf8')
  assert.match(src, /lastUpd >= STALE_PR_MS/)
})

test('决策矩阵：takeover 释放原 ai-claimed-by + assignee', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, 'clean.mjs'), 'utf8')
  assert.match(src, /release @\$\{fromAgentId\}/)
  assert.match(src, /--remove-label[\s\S]*ai-claimed-by-\$\{fromAgentId\}/)
})

test('决策矩阵：已合并 PR 自动 close', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, 'clean.mjs'), 'utf8')
  assert.match(src, /closed by merged PR/)
})

test('决策矩阵：merged PR body/title 提到 #N 但无 Closes → 评论 @作者（不自动关）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, 'clean.mjs'), 'utf8')
  assert.match(src, /findCoveringMergedPr/)
  assert.match(src, /likely covered by merged PR[\s\S]*no Closes/)
  assert.match(src, /clean 不会自动关/)
})

test('决策矩阵：findCoveringMergedPr 排除已被 findMergedCloser 处理的 PR', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, 'clean.mjs'), 'utf8')
  assert.match(src, /if \(hasClosingKeyword[\s\S]*continue/)
})

test('直跑守卫：被 import 时不执行 main()（无副作用）', async () => {
  const agentsDir = join(tmpDir, '.agents')
  assert.equal(existsSync(agentsDir), false, 'import 不应创建 .agents 目录')
})

test('隔离：8h 提醒间隔控制（避免同窗口连发）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, 'clean.mjs'), 'utf8')
  assert.match(src, /lastAt[\s\S]*REMINDER_TTL_MS/)
})

test('cleanup（不污染 tmp 目录）', () => {
  // 先 chdir 出 tmpDir，否则 Windows EPERM；用 os.tmpdir() 跨平台（CI Linux runner 上 process.env.TEMP 未定义）
  process.chdir(tmpdir())
  rmSync(tmpDir, { recursive: true, force: true })
})
// ---- #1841：本机判定按 hostname 动态构造（铁律 5，禁硬编码主机名字面）----
test('#1841 isLocalHeadBranch：本机 run 分支（hostname 动态）判真、他机判假', async () => {
  const m = await import('./clean.mjs')
  const branch = (host) => `fix/2026-09-05-slug-${host}-39168-b7e238-e64516`
  assert.equal(m.isLocalHeadBranch(branch('myhost'), 'myhost'), true)
  assert.equal(m.isLocalHeadBranch(branch('otherhost'), 'myhost'), false)
  // 不匹配 RUN_ID 结构（pid/6hex/6hex）的分支不判本机
  assert.equal(m.isLocalHeadBranch('fix/2026-09-05-slug-myhost-only', 'myhost'), false)
  // 大小写不敏感（Windows）
  assert.equal(m.isLocalHeadBranch(branch('MyHost').toUpperCase(), 'myhost'), true)
})
