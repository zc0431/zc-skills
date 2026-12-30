// #1483（Action-GO #289 孪生）回归：verify-loop 子进程 env 继承不变量。
// 2026-08-25 zc 机在 Action-GO 实测 Windows 假红（npm --prefix run check 手动 0 error、
// 经 guard 报 .svelte-kit/tsconfig.json Cannot read file）——观测副本为 pre-main 草稿，
// 其 spawnOpts env 整体替换缺陷进 main（#1085）前已消化；但 main 现形的
// `{ ...noGitEnv(), TURBO_FORCE: 'true' }` 隐式依赖 noGitEnv 默认参数的全量展开形态，
// 未来 noGitEnv 若改白名单式即静默回归同类假红。契约：
// ①构造点显式 `...process.env, ...noGitEnv()` 合并（源文本断言，防漂移）；
// ②该构造形态的 env 经 lib.run 传播至真实子进程：非 GIT_* 变量继承、GIT_* 剥离、TURBO_FORCE 注入。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS = dirname(fileURLToPath(import.meta.url))
const S = (f) => readFileSync(join(SCRIPTS, f), 'utf8')

test('guard：verify-loop spawnOpts env 构造点显式合并 process.env（#1483）', () => {
  const guard = S('guard.mjs')
  const at = guard.indexOf('spawnOpts: { env:')
  assert.ok(at > 0, 'guard.mjs 应有 verify-loop spawnOpts env 构造点')
  const line = guard.slice(at, guard.indexOf('}', at))
  // 显式 ...process.env 在前、...noGitEnv() 在后——合并语义不依赖 noGitEnv 默认参数形态
  assert.match(line, /\.\.\.process\.env\s*,\s*\.\.\.noGitEnv\(\)/,
    'spawnOpts env 须显式 { ...process.env, ...noGitEnv(), ... }——整体替换/白名单形态会让子进程丢 SystemRoot/USERPROFILE 级变量（Windows 假红，Action-GO #289）')
})

test('构造形态 env 经 run() 传播：哨兵继承 + GIT_* 剥离 + TURBO_FORCE 注入（#1483）', async () => {
  const { run, noGitEnv } = await import('./lib.mjs')
  const SENTINEL = `IDD_ENV_PROBE_${Date.now()}`
  const built = { ...noGitEnv({ ...process.env, [SENTINEL]: 'kept', GIT_TEST_PIPE: 'must-strip' }), TURBO_FORCE: 'true' }
  assert.equal(built.GIT_TEST_PIPE, undefined, 'noGitEnv 须剥 GIT_* 管道变量')
  const probe = `const e=process.env; process.stdout.write(e.${SENTINEL}==='kept'&&e.GIT_TEST_PIPE===undefined&&e.TURBO_FORCE==='true'?'true':'false')`
  const r = run('node', ['-e', probe], { allowFail: true, env: built })
  assert.equal(r.stdout.trim(), 'true', `子进程应看到继承哨兵与 TURBO_FORCE 且无 GIT_*（stdout=${r.stdout.trim()}, stderr=${(r.stderr || '').slice(0, 200)}）`)
})
