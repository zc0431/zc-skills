// genericity.test.mjs — #1344/#1345/#1346 通用化批量修复的回归测试（node:test，零依赖）
// 覆盖：detectPackageManager 探测 + env 覆盖、resolvePostinstallTarget 探测式去硬编码、
// resolveVerifyConfig 任务表/前缀配置、agentBranchFresh takeover 分支活性旁证。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmpRoot = mkdtempSync(join(tmpdir(), 'genericity-test-'))
test.after(() => rmSync(tmpRoot, { recursive: true, force: true }))

const mkProj = (name, files) => {
  const dir = join(tmpRoot, name)
  mkdirSync(dir, { recursive: true })
  for (const [f, content] of Object.entries(files || {})) {
    mkdirSync(join(dir, f, '..'), { recursive: true })
    writeFileSync(join(dir, f), content ?? '')
  }
  return dir
}

// ---------- #1345：detectPackageManager（lib.mjs） ----------

test('#1345 detectPackageManager：lockfile 探测 pnpm/npm/yarn/bun', async () => {
  const { detectPackageManager } = await import('./lib.mjs')
  const pnpm = mkProj('pnpm-proj', { 'pnpm-lock.yaml': '' })
  const npm = mkProj('npm-proj', { 'package-lock.json': '' })
  const yarn = mkProj('yarn-proj', { 'yarn.lock': '' })
  assert.equal(detectPackageManager(pnpm, { env: {} }).tool, 'pnpm')
  assert.equal(detectPackageManager(npm, { env: {} }).tool, 'npm')
  assert.equal(detectPackageManager(yarn, { env: {} }).tool, 'yarn')
  for (const d of [pnpm, npm, yarn]) {
    const pm = detectPackageManager(d, { env: {} })
    assert.equal(pm.cmd[0], pm.tool)
    assert.ok(pm.cmd.length > 1)
  }
  assert.deepEqual(detectPackageManager(npm, { env: {} }).cmd, ['npm', 'ci', '--prefer-offline'])
})

test('#1345 detectPackageManager：非 JS 栈（cargo/go）与 #24 纯内容仓 skip', async () => {
  const { detectPackageManager } = await import('./lib.mjs')
  const cargo = mkProj('cargo-proj', { 'Cargo.toml': '' })
  const go = mkProj('go-proj', { 'go.mod': '' })
  const none = mkProj('empty-proj', {})
  assert.deepEqual(detectPackageManager(cargo, { env: {} }).cmd, ['cargo', 'fetch', '--locked'])
  assert.deepEqual(detectPackageManager(go, { env: {} }).cmd, ['go', 'mod', 'download'])
  // #24：空目录 = 纯内容仓，返回 skip 信号（原回落 pnpm install 在此必败）
  const noneR = detectPackageManager(none, { env: {} })
  assert.equal(noneR.cmd, null)
  assert.equal(noneR.tool, 'none')
})

test('#1345 detectPackageManager：IDD_INSTALL_CMD 覆盖优先于探测', async () => {
  const { detectPackageManager } = await import('./lib.mjs')
  const pnpm = mkProj('pnpm-ovr', { 'pnpm-lock.yaml': '' })
  const pm = detectPackageManager(pnpm, { env: { IDD_INSTALL_CMD: 'uv sync --frozen' } })
  assert.deepEqual(pm.cmd, ['uv', 'sync', '--frozen'])
  assert.equal(pm.tool, 'uv')
})

test('#1345 detectPackageManager：createRunWorktree 与 install-bg 的 install 命令经探测（源码断言）', async () => {
  const { readFileSync } = await import('node:fs')
  const libSrc = readFileSync(join(import.meta.dirname, 'lib.mjs'), 'utf8')
  const bgSrc = readFileSync(join(import.meta.dirname, '..', 'execute', 'install-bg.mjs'), 'utf8')
  // doInstall 默认实现不再裸写死 'pnpm' install，而是经 detectPackageManager
  assert.match(libSrc, /doInstall[\s\S]{0,800}detectPackageManager/)
  // install-bg：组件化安装计划由 config/install-plan 提供，不再裸写 pnpm
  assert.match(bgSrc, /loadInstallPlan/)
  assert.match(bgSrc, /runInstallPlanSync/)
  assert.doesNotMatch(bgSrc, /'pkg-cache:pnpm'/)
})

// ---------- #1344：resolvePostinstallTarget（rebase.mjs 纯函数） ----------

test('#1344 resolvePostinstallTarget：env IDD_POSTINSTALL 覆盖优先', async () => {
  const { resolvePostinstallTarget } = await import('../deliver/rebase.mjs')
  const t = resolvePostinstallTarget('apps/api/prisma/schema.prisma', {
    env: { IDD_POSTINSTALL: '@someone/pkg' },
    findPkgName: () => '@aideo/api',
  })
  assert.equal(t, '@someone/pkg')
})

test('#1344 resolvePostinstallTarget：从变更路径向上探测最近 package.json 的 name', async () => {
  const { resolvePostinstallTarget } = await import('../deliver/rebase.mjs')
  const t = resolvePostinstallTarget('apps/api/prisma/schema.prisma', {
    env: {},
    findPkgName: (p) => (p.endsWith(join('apps', 'api')) ? '@aideo/api' : null),
  })
  assert.equal(t, '@aideo/api')
})

test('#1344 resolvePostinstallTarget：探测不到包名返回 null（跳过，不裸跑硬编码包名）', async () => {
  const { resolvePostinstallTarget } = await import('../deliver/rebase.mjs')
  assert.equal(resolvePostinstallTarget('prisma/schema.prisma', { env: {}, findPkgName: () => null }), null)
})

test('#1344 rebase.mjs 源码零硬编码业务包名（#899 红线）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, '..', 'deliver', 'rebase.mjs'), 'utf8')
  assert.doesNotMatch(src, /@aideo\//)
  assert.match(src, /IDD_POSTINSTALL/)
})

// ---------- #1345：resolveVerifyConfig（guard.mjs） ----------

test('#1345 resolveVerifyConfig：默认任务表与前缀不变（向后兼容）', async () => {
  const { resolveVerifyConfig } = await import('../execute/guard.mjs')
  const cfg = resolveVerifyConfig({})
  assert.deepEqual(cfg.tasks, ['typecheck', 'lint', 'build', 'test'])
  assert.equal(cfg.prefix, 'pnpm')
})

test('#1345 resolveVerifyConfig：IDD_VERIFY_TASKS / IDD_RUN_PREFIX 覆盖', async () => {
  const { resolveVerifyConfig } = await import('../execute/guard.mjs')
  const cfg = resolveVerifyConfig({ IDD_VERIFY_TASKS: 'check, test', IDD_RUN_PREFIX: 'cargo make ' })
  assert.deepEqual(cfg.tasks, ['check', 'test'])
  assert.equal(cfg.prefix, 'cargo make')
})

test('#1345 guard.mjs verify-loop 路径经 resolveVerifyConfig（源码断言）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, '..', 'execute', 'guard.mjs'), 'utf8')
  assert.match(src, /resolveVerifyConfig/)
})

// ---------- #1346：agentBranchFresh（clean.mjs） ----------

test('#1346 agentBranchFresh：run-id 后缀分支 <2h 内有 push → fresh', async () => {
  const { agentBranchFresh } = await import('../recover/clean.mjs')
  const now = Date.now()
  const r = agentBranchFresh([
    { name: 'fix/2026-08-29-x-jackzz-1-abc123', pushedAt: now - 30 * 60_000 },
    { name: 'main', pushedAt: null },
  ], { now })
  assert.equal(r.fresh, true)
  assert.equal(r.branch, 'fix/2026-08-29-x-jackzz-1-abc123')
})

test('#1346 agentBranchFresh：全部分支 ≥2h 无 push → not fresh；无相关分支 → not fresh', async () => {
  const { agentBranchFresh } = await import('../recover/clean.mjs')
  const now = Date.now()
  assert.equal(agentBranchFresh([{ name: 'b-jackzz-1-abc', pushedAt: now - 3 * 3600_000 }], { now }).fresh, false)
  assert.equal(agentBranchFresh([], { now }).fresh, false)
  // pushedAt 未知（查询失败）不计为活性旁证
  assert.equal(agentBranchFresh([{ name: 'b-jackzz-1-abc', pushedAt: null }], { now }).fresh, false)
})

test('#1346 clean：takeover 前经分支活性旁证，fresh 分支推迟接管（源码断言）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(join(import.meta.dirname, '..', 'recover', 'clean.mjs'), 'utf8')
  assert.match(src, /agentBranchFresh[\s\S]{0,600}takeOver|takeOver[\s\S]{0,600}agentBranchFresh/)
  assert.match(src, /deferred[\s\S]{0,120}branch/)
})
