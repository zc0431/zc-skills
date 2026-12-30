// self-update 分类逻辑契约测试：gitFn 全注入，不触网、不碰真实检出。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { skillRepoRoot, classify } from './self-update.mjs'

const ok = (stdout = '') => ({ ok: true, stdout, stderr: '' })
const bad = (stderr = '') => ({ ok: false, stdout: '', stderr })

// 便捷构造：按子命令返回预设应答，未命中断言失败
function fakeGit(responses) {
  const calls = []
  const fn = (_c, a) => {
    const cmd = a[0]
    calls.push(a.join(' '))
    const r = responses[cmd]
    if (typeof r === 'function') return r(a)
    return r ?? bad(`unexpected: ${a.join(' ')}`)
  }
  return { fn, calls }
}

const happyBase = () => ({
  'rev-parse': ok('main\n'),
  status: ok(''),
  remote: ok('origin\n'),
  fetch: ok(''),
  'rev-list': ok('0 2\n'),
})

test('skillRepoRoot: 向上找 .git（目录形态），找不到返回空串', () => {
  const repo = mkdtempSync(join(tmpdir(), 'su-repo-'))
  const nested = join(repo, 'a', 'b')
  mkdirSync(nested, { recursive: true })
  mkdirSync(join(repo, '.git'))
  assert.equal(skillRepoRoot(nested), repo)
  const bare = mkdtempSync(join(tmpdir(), 'su-none-'))
  mkdirSync(join(bare, 'x'), { recursive: true })
  assert.equal(skillRepoRoot(join(bare, 'x')), '')
  rmSync(repo, { recursive: true, force: true }); rmSync(bare, { recursive: true, force: true })
})

test('前置守卫：非 main 分支 / 内嵌态不 fetch / 无 remote → skip', () => {
  let r = classify({ root: '/r', hostRoot: '', gitFn: (_c, a) => a[0] === 'rev-parse' ? ok('dev\n') : bad() })
  assert.equal(r.action, 'skip'); assert.match(r.reason, /main/)
  const repo = mkdtempSync(join(tmpdir(), 'su-embed-'))
  mkdirSync(join(repo, '.git'))
  const g = fakeGit({ 'rev-parse': ok('main\n') })
  r = classify({ root: repo, hostRoot: repo, gitFn: g.fn })
  assert.equal(r.action, 'skip'); assert.match(r.reason, /内嵌安装态/)
  rmSync(repo, { recursive: true, force: true })
  r = classify({ root: '/r', hostRoot: '', gitFn: (_c, a) => a[0] === 'rev-parse' ? ok('main\n') : a[0] === 'remote' ? ok('\n') : bad() })
  assert.equal(r.action, 'skip'); assert.match(r.reason, /remote/)
})

test('远端无新 commit（remoteAhead=0）→ up-to-date，不 rebase 不 stash', () => {
  const g = fakeGit({ ...happyBase(), 'rev-list': ok('0 0\n') })
  const r = classify({ root: '/r', hostRoot: '', gitFn: g.fn })
  assert.equal(r.action, 'up-to-date')
  assert.ok(!g.calls.some(c => c.startsWith('stash')), '无事不 stash')
  assert.ok(!g.calls.some(c => c.startsWith('rebase')))
})

test('干净树 + 远端领先 → rebase 直接成功（等效快进）', () => {
  const g = fakeGit({ ...happyBase(), rebase: ok('') })
  const r = classify({ root: '/r', hostRoot: '', gitFn: g.fn })
  assert.equal(r.action, 'updated'); assert.equal(r.commits, 2)
  assert.ok(g.calls.some(c => c === 'rebase origin/main'))
})

test('脏树 → stash -u 先行，rebase 成功后 stash pop 还原', () => {
  const g = fakeGit({ ...happyBase(), status: ok(' M f\n'), stash: ok(''), rebase: ok('') })
  const r = classify({ root: '/r', hostRoot: '', gitFn: g.fn })
  assert.equal(r.action, 'updated'); assert.equal(r.stashPopped, true)
  assert.ok(g.calls.some(c => c.startsWith('stash push -u')), '必须 -u 含未跟踪')
  const stashIdx = g.calls.findIndex(c => c.startsWith('stash'))
  const rebaseIdx = g.calls.findIndex(c => c.startsWith('rebase'))
  const popIdx = g.calls.findIndex(c => c === 'stash pop')
  assert.ok(stashIdx < rebaseIdx && rebaseIdx < popIdx, '顺序：stash → rebase → pop')
})

test('脏树 + rebase 冲突 → abort 还原 + stash pop 还原 WIP，零丢弃，交 LLM 评估', () => {
  const g = fakeGit({
    ...happyBase(), status: ok(' M f\n'), stash: ok(''), rebase: bad('conflict'),
    log: ok('abc 本地提交\n'),
  })
  const r = classify({ root: '/r', hostRoot: '', gitFn: g.fn })
  assert.equal(r.action, 'conflict')
  assert.match(r.reason, /绝不自动覆盖/)
  assert.ok(g.calls.some(c => c === 'rebase --abort'), '必须 abort 还原')
  assert.ok(g.calls.filter(c => c === 'stash pop').length === 1, 'WIP 必须 pop 还原')
  assert.ok(Array.isArray(r.localCommits) && Array.isArray(r.remoteCommits), '双方分歧事实必须呈现')
})

test('干净树 + rebase 冲突 → abort 还原，不碰 stash，交 LLM 评估', () => {
  const g = fakeGit({ ...happyBase(), rebase: bad('conflict'), log: ok('abc x\n') })
  const r = classify({ root: '/r', hostRoot: '', gitFn: g.fn })
  assert.equal(r.action, 'conflict')
  assert.ok(g.calls.some(c => c === 'rebase --abort'))
  assert.ok(!g.calls.some(c => c.startsWith('stash')), '干净树不 stash')
})

test('stash 本身失败 → skip 不冒险（绝不丢 WIP）', () => {
  const g = fakeGit({ ...happyBase(), status: ok(' M f\n'), stash: bad() })
  const r = classify({ root: '/r', hostRoot: '', gitFn: g.fn })
  assert.equal(r.action, 'skip'); assert.match(r.reason, /stash/)
  assert.ok(!g.calls.some(c => c.startsWith('rebase')))
})

test('rebase 成功但 stash pop 冲突 → stash 条目保留，updated-but-kept 大声报告', () => {
  const g = fakeGit({
    ...happyBase(), status: ok(' M f\n'),
    stash: (a) => a[1] === 'pop' ? bad('conflict') : ok(''),
    rebase: ok(''),
  })
  const r = classify({ root: '/r', hostRoot: '', gitFn: g.fn })
  assert.equal(r.action, 'updated'); assert.equal(r.stashKept, true)
  assert.match(r.reason, /保留未丢/)
})

test('fetch 失败（离线）→ skip 不阻断', () => {
  const g = fakeGit({ 'rev-parse': ok('main\n'), remote: ok('origin\n'), fetch: bad() })
  const r = classify({ root: '/r', hostRoot: '', gitFn: g.fn })
  assert.equal(r.action, 'skip'); assert.match(r.reason, /离线/)
})
