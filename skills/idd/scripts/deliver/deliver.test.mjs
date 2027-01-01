// deliver.mjs 抽取的纯函数单测（node:test，零依赖）。
// 运行：node --test .agents/skills/idd/scripts/deliver/deliver.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseCodeownersReviewers, formatPrStdout, assertDeliverTarget, prBodyFromLog } from './deliver.mjs'

// 典型 CODEOWNERS 解析

test('parseCodeownersReviewers: 单行 /path @user', () => {
  const text = '/apps/api/ @alice\n'
  assert.deepEqual(parseCodeownersReviewers(text), ['alice'])
})

test('parseCodeownersReviewers: 多 handle（取首个非 *）', () => {
  const text = '/apps/api/ @alice @bob @charlie\n'
  assert.deepEqual(parseCodeownersReviewers(text), ['alice'])
})

test('parseCodeownersReviewers: 多个非通配路径，handle 去重', () => {
  const text = [
    '/apps/api/ @alice',
    '/apps/web/ @bob',
    '/packages/ @charlie',
    '',
  ].join('\n')
  assert.deepEqual(parseCodeownersReviewers(text), ['alice', 'bob', 'charlie'])
})

test('parseCodeownersReviewers: 同一行多个 handle 只取首个（与原 inline 实现一致——find 语义）', () => {
  const text = '/apps/web/ @alice @bob @charlie\n'
  // 每行只贡献首个非 * handle，与 deliver.mjs:52 原逻辑一致
  assert.deepEqual(parseCodeownersReviewers(text), ['alice'])
})

test('parseCodeownersReviewers: maxReviewers 限制', () => {
  const text = [
    '/apps/api/ @a',
    '/apps/web/ @b',
    '/packages/ @c',
    '/scripts/ @d',
  ].join('\n')
  assert.deepEqual(parseCodeownersReviewers(text), ['a', 'b', 'c'])
  assert.deepEqual(parseCodeownersReviewers(text, { maxReviewers: 2 }), ['a', 'b'])
  assert.deepEqual(parseCodeownersReviewers(text, { maxReviewers: 1 }), ['a'])
})

test('parseCodeownersReviewers: handle 无 @ 前缀正常解析', () => {
  const text = '/apps/api/ alice\n'
  assert.deepEqual(parseCodeownersReviewers(text), ['alice'])
})

test('parseCodeownersReviewers: handle 含 /（@org/team 形态）保留', () => {
  const text = '/apps/api/ @org/backend-team\n'
  assert.deepEqual(parseCodeownersReviewers(text), ['org/backend-team'])
})

test('parseCodeownersReviewers: 注释行（# 开头）跳过', () => {
  const text = [
    '# 这是注释',
    '  # 缩进注释也跳过',
    '/apps/api/ @alice',
  ].join('\n')
  assert.deepEqual(parseCodeownersReviewers(text), ['alice'])
})

test('parseCodeownersReviewers: /docs/* 跳过（默认 skipDocs: true）', () => {
  const text = [
    '/docs/ @docs-team',
    '/docs/api/ @docs-team',
    '/apps/api/ @alice',
  ].join('\n')
  assert.deepEqual(parseCodeownersReviewers(text), ['alice'])
})

test('parseCodeownersReviewers: skipDocs: false 时 /docs/ 也保留', () => {
  const text = [
    '/docs/ @docs-team',
    '/apps/api/ @alice',
  ].join('\n')
  assert.deepEqual(parseCodeownersReviewers(text, { skipDocs: false }), ['docs-team', 'alice'])
})

test('parseCodeownersReviewers: /* 通配路径跳过', () => {
  const text = [
    '/* @all-reviewers',
    '/apps/api/ @alice',
  ].join('\n')
  assert.deepEqual(parseCodeownersReviewers(text), ['alice'])
})

test('parseCodeownersReviewers: 纯通配 handle（*）跳过，取其他', () => {
  // 实际 CODEOWNERS 中 "/* @org/all" 是允许的，但通配 handle 不是真人 reviewer
  const text = '/apps/api/ * @alice\n'
  assert.deepEqual(parseCodeownersReviewers(text), ['alice'])
})

test('parseCodeownersReviewers: 空输入/纯注释/无路径行', () => {
  assert.deepEqual(parseCodeownersReviewers(''), [])
  assert.deepEqual(parseCodeownersReviewers('# 纯注释'), [])
  assert.deepEqual(parseCodeownersReviewers('\n\n\n'), [])
})

test('parseCodeownersReviewers: 路径非 / 开头（仓库根相对）跳过', () => {
  // CODEOWNERS 标准要求路径以 / 开头或为 /*；其他格式不解析
  const text = 'apps/api/ @alice\n'
  assert.deepEqual(parseCodeownersReviewers(text), [])
})

test('parseCodeownersReviewers: 路径后无 handle（仅路径）跳过', () => {
  const text = '/apps/api/\n/apps/web/ @bob\n'
  assert.deepEqual(parseCodeownersReviewers(text), ['bob'])
})

test('parseCodeownersReviewers: null/undefined 安全', () => {
  assert.deepEqual(parseCodeownersReviewers(null), [])
  assert.deepEqual(parseCodeownersReviewers(undefined), [])
})

// #1075：deliver stdout 契约是裸 PR 号（PR_N=$(node deliver.mjs …) 捕获）；
// agent 误按 init-run/claim 的 eval 习惯消费裸号时 Git Bash 报 'command not found'。
// --export 提供 eval 安全形态，默认形态保持向后兼容。
test('formatPrStdout: 默认裸 PR 号（$() 捕获契约不变）', () => {
  assert.equal(formatPrStdout('123'), '123')
  assert.equal(formatPrStdout('123', {}), '123')
})

test('formatPrStdout: exportShell 形态输出 eval 安全的 export 语句', () => {
  assert.equal(formatPrStdout('123', { exportShell: true }), 'export PR_N="123"')
})

// #1089：deliver 目标校验——argv N 必须等于本 run 认领的 ISSUE_N；
// 治理 run（无 ISSUE_N）传数字 N 一律拒绝（Closes 强注会让 finding 开单即关，#1015 实证）。

test('assertDeliverTarget: 认领 run 数字 N=ISSUE_N 放行', () => {
  const r = assertDeliverTarget('1089', '1089')
  assert.equal(r.ok, true)
  assert.equal(r.numeric, true)
  assert.equal(r.n, '1089')
})

test('assertDeliverTarget: 容 # 前缀与首尾空白，归一化输出', () => {
  const r = assertDeliverTarget(' #1089 ', '1089')
  assert.equal(r.ok, true)
  assert.equal(r.n, '1089')
})

test('assertDeliverTarget: 认领 run N≠ISSUE_N 拒绝（防交付别 run 的 issue）', () => {
  const r = assertDeliverTarget('1015', '1089')
  assert.equal(r.ok, false)
  assert.match(r.error, /ISSUE_N/)
})

test('assertDeliverTarget: 治理 run（无 ISSUE_N）传数字 N 拒绝（防 finding 开单即关）', () => {
  for (const issueN of [undefined, null, '', '   ']) {
    const r = assertDeliverTarget('1015', issueN)
    assert.equal(r.ok, false, `issueN=${JSON.stringify(issueN)} 应拒绝`)
    assert.match(r.error, /治理/)
    assert.match(r.error, /gov/)
  }
})

test('assertDeliverTarget: 治理 run 非数字占位放行（跳过 Closes 注入）', () => {
  for (const issueN of [undefined, null, '']) {
    const r = assertDeliverTarget('gov', issueN)
    assert.equal(r.ok, true, `issueN=${JSON.stringify(issueN)} 应放行`)
    assert.equal(r.numeric, false)
  }
})

test('assertDeliverTarget: 认领 run 传非数字占位拒绝（ISSUE_N 在场时占位非法）', () => {
  const r = assertDeliverTarget('gov', '1089')
  assert.equal(r.ok, false)
  assert.match(r.error, /1089/)
})

// #1257：deliver 分支新鲜度校验——rebase.mjs 冲突 abort 后调用方仍可能流入 deliver，
// 推不含最新 upstream/main 的分支必然开出 CONFLICTING PR（PR #1256 实测）。
// 纯判定：merge-base(upstream/main, HEAD) 必须等于 upstream/main HEAD。
import { assertBranchFresh } from './deliver.mjs'

test('assertBranchFresh: merge-base 等于 main HEAD（已 rebase）放行', () => {
  const r = assertBranchFresh('abc1234', 'abc1234')
  assert.equal(r.ok, true)
})

test('assertBranchFresh: merge-base 落后于 main HEAD 拒绝（防冲突 PR）', () => {
  const r = assertBranchFresh('def5678', 'abc1234')
  assert.equal(r.ok, false)
  assert.match(r.error, /rebase\.mjs/)
})

test('assertBranchFresh: git 查询失败（空串）fail-open 放行——不误伤 rebase 无操作场景', () => {
  assert.equal(assertBranchFresh('', 'abc1234').ok, true)
  assert.equal(assertBranchFresh('abc1234', '').ok, true)
  assert.equal(assertBranchFresh('', '').ok, true)
})

// #17：PR body 噪声过滤——sidecar/重试行剥离，其余保留
test('prBodyFromLog: 剥离 [HH:MM:SS] 与 - [HH:MM:SS] 噪声行，正文与 Closes 保留', () => {
  const log = [
    '## 目标',
    '- [03:20:06] install 后台化: pid=12087 sidecar=…',
    '正文段落保留',
    '[03:31:41] ## retry: pnpm typecheck red (attempt 1/3) — …',
    'Closes #1230',
  ].join('\n')
  const out = prBodyFromLog(log)
  assert.ok(out.includes('## 目标') && out.includes('正文段落保留') && out.includes('Closes #1230'))
  assert.ok(!/\[\d{2}:\d{2}:\d{2}\]/.test(out), '不得残留任何时间戳噪声行')
})
test('prBodyFromLog: 无噪声行时原样返回', () => {
  const log = '## 目标\n正文'
  assert.equal(prBodyFromLog(log), log)
})

// ---- #29：deliver 回退推 origin 的同仓判定 ----
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isSameRepoRemote, normalizeRemoteUrl } from '../core/lib.mjs'

test('#29 normalizeRemoteUrl：ssh/https/.git/大小写 归一化等价', () => {
  assert.equal(normalizeRemoteUrl('git@github.com:A-W-C-J/Action-GO.git'), 'https://github.com/a-w-c-j/action-go')
  assert.equal(normalizeRemoteUrl('https://GitHub.com/A-W-C-J/Action-GO'), 'https://github.com/a-w-c-j/action-go')
  assert.equal(normalizeRemoteUrl('ssh://git@github.com/o/r.git'), 'https://github.com/o/r')
  assert.equal(normalizeRemoteUrl('  '), '')
  assert.equal(normalizeRemoteUrl(undefined), '')
})

test('#29 isSameRepoRemote：同仓直推 / 真 fork / 未配 upstream', () => {
  assert.equal(isSameRepoRemote('git@github.com:o/r.git', 'https://github.com/o/r'), true, '同仓两种写法')
  assert.equal(isSameRepoRemote('https://github.com/o/r', 'https://github.com/up/r'), false, '真 fork')
  assert.equal(isSameRepoRemote('https://github.com/o/r', ''), true, '未配 upstream——单远程直推即真仓')
  assert.equal(isSameRepoRemote('', 'https://github.com/up/r'), false, 'origin 缺而 upstream 在——保守按 fork')
  assert.equal(isSameRepoRemote('', ''), true, '双缺省退化场景按同仓')
})

test('#29 静态契约：回退段按 isSameRepoRemote 分流，同仓不再误报 fork', () => {
  const src = readFileSync(fileURLToPath(new URL('./deliver.mjs', import.meta.url)), 'utf8')
  const i = src.indexOf('isSameRepoRemote(')
  assert.ok(i > -1, 'deliver.mjs 回退段必须走 isSameRepoRemote 判定')
  assert.ok(src.includes('同仓 PR、可 auto-merge'), '同仓回退必须落账「可 auto-merge」口径')
  assert.ok(src.indexOf('forkFallback = true', i) > i, '仅真 fork 分支才置 forkFallback')
})
