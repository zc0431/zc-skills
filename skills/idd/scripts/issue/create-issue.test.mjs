// create-issue.mjs 抽取的纯函数单测（node:test，零依赖）。
// 运行：node --test .agents/skills/idd/scripts/issue/create-issue.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { normalizeTitle, extractIssueNumber } from './create-issue.mjs'
const HOST_PKG = existsSync(new URL('../../../../../../package.json', import.meta.url))


test('normalizeTitle: 缺前缀时补 "feat: "', () => {
  assert.equal(normalizeTitle('加一个导出按钮'), 'feat: 加一个导出按钮')
})

test('normalizeTitle: 已带 feat 前缀不重前缀', () => {
  assert.equal(normalizeTitle('feat: 加一个导出按钮'), 'feat: 加一个导出按钮')

test('normalizeTitle: 标准 CC 扩展类型（perf/docs）前缀不重前缀（#23）', () => {
  assert.equal(normalizeTitle('perf: 提升列表查询'), 'perf: 提升列表查询')
  assert.equal(normalizeTitle('docs: 更新指南'), 'docs: 更新指南')
})
})

test('normalizeTitle: 已带 fix(scope) 前缀不重前缀', () => {
  assert.equal(normalizeTitle('fix(auth): 修登录跳转'), 'fix(auth): 修登录跳转')
})

test('normalizeTitle: 已带 chore 前缀不重前缀', () => {
  assert.equal(normalizeTitle('chore: 升级依赖'), 'chore: 升级依赖')
})

test('normalizeTitle: 纯中文带冒号仍补前缀（避免中文全角冒号误判）', () => {
  // 全角冒号「：」不匹配 ASCII 前缀 → 必须补 feat:
  assert.equal(normalizeTitle('功能：导出 CSV'), 'feat: 功能：导出 CSV')
})

test('normalizeTitle: 大小写 Feature/Bugfix 不匹配 → 强制补 feat:', () => {
  assert.equal(normalizeTitle('Feature: 加导出'), 'feat: Feature: 加导出')
  assert.equal(normalizeTitle('Bugfix: 修 bug'), 'feat: Bugfix: 修 bug')
})

test('normalizeTitle: featx 前缀是更长字串，模糊前缀不匹配 → 补 feat:', () => {
  // featx: xxx 不应被视为 feat 前缀（regex 严格匹配 type 字串边界）
  assert.equal(normalizeTitle('featx: 错位前缀'), 'feat: featx: 错位前缀')
})

test('normalizeTitle: 空串补 "feat: "（不变空 body）', () => {
  assert.equal(normalizeTitle(''), 'feat: ')
})

test('extractIssueNumber: 典型 gh create URL 取末尾数字', () => {
  assert.equal(extractIssueNumber('https://github.com/A-W-C-J/Aideo-Hub/issues/529'), '529')
})

test('extractIssueNumber: URL 带尾换行（gh stdout 常见）', () => {
  assert.equal(extractIssueNumber('https://github.com/A-W-C-J/Aideo-Hub/issues/529\n'), '529')
})

test('extractIssueNumber: 末尾多组数字只取最后一组', () => {
  assert.equal(extractIssueNumber('https://github.com/x/y/issues/12/extra/345'), '345')
})

test('extractIssueNumber: 无匹配返回空串（不抛）', () => {
  assert.equal(extractIssueNumber(''), '')
  assert.equal(extractIssueNumber('not a url'), '')
})

test('extractIssueNumber: null/undefined 安全', () => {
  assert.equal(extractIssueNumber(null), '')
  assert.equal(extractIssueNumber(undefined), '')
})

test('接线: root package.json test 脚本包含 .agents/**/*.test.mjs glob', { skip: !HOST_PKG && '宿主 monorepo 上下文缺失' }, async () => {
  const { readFileSync } = await import('node:fs')
  const pkg = JSON.parse(readFileSync(new URL('../../../../../../package.json', import.meta.url), 'utf8'))
  assert.match(pkg.scripts.test, /\.agents\/skills\/\*\*\/\*\.test\.mjs/)
})
