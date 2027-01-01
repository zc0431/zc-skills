// CLI 入口归一护栏（源码静态断言 + 符号链接真实调用行为回归，node:test 零依赖）。
// 运行：node --test idd/scripts/core/cli-entry-guard.test.mjs
//
// 防两个缺陷族复发（share--skills#11）：
// ① 脚本引用 argvRealPath() 却未从 node:fs 导入 realpathSync——ReferenceError 被
//    try/catch 吞掉回落未归一的 process.argv[1]，软链分发形态下 isCli 误判 false，
//    CLI 主流程静默 no-op（exit 0、stdout 空，调度器无从察觉）。
// ② 入口比对不用归一模式——fileURLToPath(import.meta.url) === fileURLToPath(...) 等
//    未 realpath 归一的比对在软链调用下必失配（finalize.mjs 实测形态）。
// 约定形态（init-run.mjs 头注释即权威）：import.meta.url === pathToFileURL(argvRealPath()).href
//
// 行为回归（Action-GO #4672 / 本仓 #33）：guard.mjs、install-bg.mjs、install-wait.mjs、
// anchor-entry-docs.mjs 曾用反序未归一守卫（fileURLToPath(import.meta.url) === argv），
// 静态断言只匹配 `import.meta.url ===` 正向序而漏放——源码断言已双向覆盖，另以符号链接
// 真实 spawn 验证主流程确实执行（守卫失配时 rc=0、零输出，行为测试直接抓住）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname, basename, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const cliScripts = []
const collectScripts = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectScripts(full)
    else if (entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) cliScripts.push(relative(scriptsDir, full).replaceAll('\\', '/'))
  }
}
collectScripts(scriptsDir)

test('fixtures：脚本目录非空（护栏自检）', () => {
  assert.ok(cliScripts.length >= 10, `脚本数异常: ${cliScripts.length}`)
})

test('引用 argvRealPath 的脚本必须从 node:fs 导入 realpathSync（缺陷族①）', () => {
  const offenders = []
  for (const f of cliScripts) {
    const src = readFileSync(join(scriptsDir, f), 'utf8')
    if (!src.includes('argvRealPath')) continue
    const fsImport = src.match(/^import\s*\{([^}]*)\}\s*from\s*['"]node:fs['"]/m)
    const names = fsImport ? fsImport[1].split(',').map((s) => s.trim().split(/\s+as\s+/).pop()) : []
    if (!names.includes('realpathSync')) offenders.push(f)
  }
  assert.deepEqual(offenders, [], `缺 realpathSync 导入: ${offenders.join(', ')}`)
})

test('CLI 入口判定必须用归一比对形态（缺陷族②，双向覆盖防反序写法漏放）', () => {
  const offenders = []
  for (const f of cliScripts) {
    const src = readFileSync(join(scriptsDir, f), 'utf8')
    // 正向（import.meta.url === ...）与反向（... === fileURLToPath(import.meta.url)）都要纳入检查
    const hasEntry =
      /const\s+isCli\s*=/.test(src) ||
      /import\.meta\.url\s*===/.test(src) ||
      /===\s*fileURLToPath\(\s*import\.meta\.url\s*\)/.test(src) ||
      /fileURLToPath\(\s*import\.meta\.url\s*\)\s*===/.test(src)
    if (!hasEntry) continue
    // 归一形态两种等价写法：argvRealPath() 助手，或内联 pathToFileURL(realpathSync(argv))
    const normalized =
      /pathToFileURL\(\s*argvRealPath\(\s*\)\s*\)\.href/.test(src) ||
      /pathToFileURL\(\s*realpathSync\(\s*process\.argv\[1\]\s*\)\s*\)/.test(src)
    // 禁止：fileURLToPath(import.meta.url) 与未归一 argv 的直接比对（任一方向）
    const unNormalized =
      /fileURLToPath\(\s*import\.meta\.url\s*\)\s*===/.test(src) ||
      /===\s*fileURLToPath\(\s*import\.meta\.url\s*\)/.test(src)
    if (!normalized || unNormalized) offenders.push(f)
  }
  assert.deepEqual(offenders, [], `入口判定未做 realpath 归一或残留未归一比对: ${offenders.join(', ')}`)
})

// ---- 行为回归：符号链接（软链分发形态）真实调用，主流程必须执行 ----
// 守卫失配症状统一为「rc=0、零输出、主逻辑整体跳过」——每个用例都断言可观测的
// 主流程痕迹（非零退出 + stderr/ stdout 文案），失配即红。

// 经符号链接 spawn 一个 CLI 脚本：返回 { status, stdout, stderr }
function spawnViaSymlink(script, args, env = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'idd-cli-guard-'))
  try {
    const link = join(tmp, basename(script))
    symlinkSync(join(scriptsDir, script), link)
    const r = spawnSync(process.execPath, [link, ...args], {
      encoding: 'utf8',
      env: { ...process.env, LOG_ROOT: join(tmp, 'logs'), ...env },
    })
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

test('行为回归：符号链接调用 guard.mjs 必须进入主流程（Action-GO #4672）', () => {
  const r = spawnViaSymlink('execute/guard.mjs', ['不存在的子命令探针'])
  // 主流程执行 → 入口 per-run env 校验先于子命令分派：stderr 留痕 + exit 1；
  // 守卫失配则 rc=0、stderr 空
  assert.equal(r.status, 1)
  assert.match(r.stderr, /per-run env/)
})

test('行为回归：符号链接调用 install-bg.mjs 必须进入主流程', () => {
  const r = spawnViaSymlink('execute/install-bg.mjs', [])
  // 主流程执行 → 缺参数分支：stderr 用法 + exit 1
  assert.equal(r.status, 1)
  assert.match(r.stderr, /用法/)
})

test('行为回归：符号链接调用 install-wait.mjs 必须进入主流程', () => {
  const r = spawnViaSymlink('execute/install-wait.mjs', [])
  // 主流程执行 → RUN_ID/LOG 未恢复分支：stderr + exit 1
  assert.equal(r.status, 1)
  assert.match(r.stderr, /RUN_ID\/LOG 未恢复/)
})

test('行为回归：符号链接调用 anchor-entry-docs.mjs 必须进入主流程', () => {
  // 干净 tmp 仓库根（无 AGENTS.md/CLAUDE.md）→ 主流程打印 skipped 行、exit 0；
  // 守卫失配同样 rc=0，但零输出——以 stdout 非空区分
  const tmp = mkdtempSync(join(tmpdir(), 'idd-anchor-'))
  try {
    writeFileSync(join(tmp, 'AGENTS.md'), '# agent entry\n')
    const link = join(tmp, 'anchor-entry-docs.mjs')
    symlinkSync(join(scriptsDir, 'governance', 'anchor-entry-docs.mjs'), link)
    const r = spawnSync(process.execPath, [link, tmp], { encoding: 'utf8', env: { ...process.env } })
    assert.equal(r.status, 0)
    assert.match(r.stdout, /AGENTS\.md/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('行为回归：被测试 import 时不执行主逻辑（守卫不许误放行）', async () => {
  // import guard.mjs（argv[1] 指向本测试文件）——若守卫误放行，子进程会跑 main 并以
  // 非零退出/输出污染本测试；此处以子进程 import 方式验证：仅加载、零主流程痕迹
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import(${JSON.stringify(join(scriptsDir, 'execute', 'guard.mjs'))}).then(() => console.log('imported-ok'))`], {
    encoding: 'utf8',
    env: { ...process.env, LOG_ROOT: join(tmpdir(), 'idd-import-') },
  })
  assert.equal(r.status, 0)
  assert.match(r.stdout, /imported-ok/)
  assert.doesNotMatch(r.stderr, /用法|未知子命令/)
})
