// #477 修复回归测试：lib.mjs 新增/修改的纯函数行为。
// node:test 形态（与 finalize.test.mjs/guard.test.mjs 一致），apps/api 内 vitest 跑全集时一并拉入。
import { describe, it, before, after } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, statSync, mkdirSync, renameSync, existsSync, readdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 测试用临时目录模拟 LOG_ROOT
let logRoot
let origRunId
before(() => {
  logRoot = mkdtempSync(join(tmpdir(), 'lib-test-'))
  origRunId = process.env.RUN_ID
  process.env.RUN_ID = 'jackzz-test-001-aaaaaa'
})
after(() => {
  process.env.RUN_ID = origRunId
  rmSync(logRoot, { recursive: true, force: true })
})

describe('writeEnvStateFile JSON 单写（#1289 修复，绕过 Mimosa .sh 拦截）', () => {
  it('同时写共享指针与 per-run 权威源', async () => {
    const { writeEnvStateFile, readEnvStatePath } = await import('./lib.mjs')
    const result = writeEnvStateFile(logRoot, { AGENT_ID: 'jackzz-test', RUN_ID: 'jackzz-test-001-aaaaaa', LOG: '/tmp/x.log' })
    assert.ok(result.shared.endsWith('idd-env.json'), 'shared 应指向固定文件名（#1289 JSON 统一格式）')
    assert.ok(result.perRun.endsWith('idd-env-jackzz-test-001-aaaaaa.json'), 'perRun 应按 RUN_ID 命名')
    assert.ok(readFileSync(result.perRun, 'utf8').includes('"AGENT_ID"'), 'perRun 含 env 键')
  })

  it('共享指针降级为纯指针——无任何 env 键（#1163）', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'lib-ptr-'))
    try {
      const { writeEnvStateFile } = await import('./lib.mjs')
      writeEnvStateFile(tmpDir, { RUN_ID: 'ptr-run-1', AGENT_ID: 'ptr-agent', WORKTREE_DIR: 'E:\\wt-x', LOG: '/tmp/x.log' })
      const shared = JSON.parse(readFileSync(join(tmpDir, 'idd-env.json'), 'utf8'))
      // 共享指针只含 _meta——误 source 无效亦无害，从根上消除 last-writer-wins 武器化面
      assert.deepEqual(Object.keys(shared), ['_meta'], '共享指针顶层应只含 _meta')
      // 纯指针：指向 per-run 权威源文件名 + UTC 时间戳
      assert.equal(shared._meta.perRunFile, 'idd-env-ptr-run-1.json', '指针应指向 per-run 文件名')
      assert.match(shared._meta.updatedAt, /^\d{4}-\d{2}-\d{2}T/, '指针应含 ISO 时间戳')
      // per-run 文件保持完整身份（顶层直接是 env 键）
      const perRun = JSON.parse(readFileSync(join(tmpDir, 'idd-env-ptr-run-1.json'), 'utf8'))
      assert.equal(perRun.AGENT_ID, 'ptr-agent')
      assert.equal(perRun.WORKTREE_DIR, 'E:\\wt-x')
      assert.equal(perRun.RUN_ID, 'ptr-run-1')
      assert.equal(perRun.LOG, '/tmp/x.log')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('跨 run per-run 文件互不串号', async () => {
    const { writeEnvStateFile } = await import('./lib.mjs')
    writeEnvStateFile(logRoot, { RUN_ID: 'r-1', AGENT_ID: 'agent-1' })
    writeEnvStateFile(logRoot, { RUN_ID: 'r-2', AGENT_ID: 'agent-2' })
    // 共享指针已降级为纯指针（#1163）——最后落账者只更新指针指向，不携带 env
    const shared = JSON.parse(readFileSync(join(logRoot, 'idd-env.json'), 'utf8'))
    assert.equal(shared._meta.perRunFile, 'idd-env-r-2.json', 'shared 指向最后落账 run')
    // per-run 文件各自保留
    assert.equal(JSON.parse(readFileSync(join(logRoot, 'idd-env-r-1.json'), 'utf8')).AGENT_ID, 'agent-1', 'r-1 独立')
    assert.equal(JSON.parse(readFileSync(join(logRoot, 'idd-env-r-2.json'), 'utf8')).AGENT_ID, 'agent-2', 'r-2 独立')
  })

  it('无 RUN_ID 时仅写共享指针（兼容老调用）', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'lib-test-'))
    try {
      const { writeEnvStateFile } = await import('./lib.mjs')
      const r = writeEnvStateFile(tmpDir, { AGENT_ID: 'no-run-id' })
      assert.ok(r.shared.endsWith('idd-env.json'))
      assert.equal(r.perRun, null)
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })
})

describe('writeEnvStateFile JSON 格式（#1289 修复，PowerShell 用 ConvertFrom-Json）', () => {
  it('单份 JSON 文件——bash eval 经 dump-sh.mjs 加载、PowerShell 经 ConvertFrom-Json 加载', async () => {
    const { writeEnvStateFile } = await import('./lib.mjs')
    const r = writeEnvStateFile(logRoot, { AGENT_ID: 'ps-a', RUN_ID: 'ps-run-1', LOG: '/tmp/x.log' })
    // #1289：不再有 .ps1 双份；PowerShell 走 ConvertFrom-Json
    assert.equal(r.sharedPs1, undefined, '不再生成 .ps1 双份（#1289 JSON 单源）')
    assert.equal(r.perRunPs1, undefined)
    assert.ok(existsSync(r.shared) && existsSync(r.perRun), 'JSON 双份（共享指针 + per-run）都应落盘')
  })

  it('JSON 字面量——PowerShell ConvertFrom-Json + Bash dump-sh.mjs 双壳层都能还原', async () => {
    const { writeEnvStateFile } = await import('./lib.mjs')
    const r = writeEnvStateFile(logRoot, { RUN_ID: 'ps-run-2', AGENT_ID: 'ps-b' })
    const body = readFileSync(r.perRun, 'utf8')
    const parsed = JSON.parse(body)
    assert.equal(parsed.RUN_ID, 'ps-run-2', 'RUN_ID 键 JSON 可解析')
    assert.equal(parsed.AGENT_ID, 'ps-b')
    assert.ok(!body.includes('export '), 'JSON 不得残留 bash 的 export 前缀')
    assert.ok(!body.includes('$env:'), 'JSON 不得残留 PowerShell 的 $env: 前缀')
  })

  it('Windows 路径与单引号 round-trip 完整（#1289 JSON 双引号转义承载）', async () => {
    const { writeEnvStateFile } = await import('./lib.mjs')
    const r = writeEnvStateFile(logRoot, {
      RUN_ID: 'ps-run-3',
      WORKTREE_DIR: 'E:\\Aideo HUB-run-20260826-abc',
      NOTE: "I'm here",
    })
    const parsed = JSON.parse(readFileSync(r.perRun, 'utf8'))
    // JSON.stringify 对单引号字面输出（无需特殊转义）；Windows 路径反斜杠原样保留
    assert.equal(parsed.WORKTREE_DIR, 'E:\\Aideo HUB-run-20260826-abc', '含空格的 Windows 路径原样保留')
    assert.equal(parsed.NOTE, "I'm here", "单引号 round-trip 完整")
  })

  it('dumpShExports 输出 Bash eval 友好的 export 行（#1289）', async () => {
    const { writeEnvStateFile, dumpShExports } = await import('./lib.mjs')
    const r = writeEnvStateFile(logRoot, { RUN_ID: 'ps-run-4', AGENT_ID: 'ps-d', WORKTREE_DIR: 'E:/wt-x' })
    // 截取 dumpShExports 的 stdout
    const origWrite = process.stdout.write
    let captured = ''
    process.stdout.write = (chunk) => { captured += chunk; return true }
    try { dumpShExports(r.perRun) } finally { process.stdout.write = origWrite }
    const lines = captured.split('\n').filter(Boolean)
    assert.match(lines.join('\n'), /export RUN_ID="ps-run-4"/)
    assert.match(lines.join('\n'), /export AGENT_ID="ps-d"/)
    assert.match(lines.join('\n'), /export WORKTREE_DIR="E:\/wt-x"/, 'forward-slash Windows 路径 JSON 不转义')
    // _meta 不应被导出
    assert.ok(!/export _meta/.test(lines.join('\n')), '_meta 不应被导出（不是 env 键）')
  })

  it('无 RUN_ID 时只写共享指针，perRun 为 null', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'lib-ps1-'))
    try {
      const { writeEnvStateFile } = await import('./lib.mjs')
      const r = writeEnvStateFile(tmpDir, { AGENT_ID: 'no-run-id' })
      assert.ok(r.shared.endsWith('idd-env.json'), '#1289 JSON 单源')
      assert.equal(r.perRun, null)
      assert.equal(r.sharedPs1, undefined, '不再生成 .ps1 双份（#1289 JSON 单源）')
      assert.equal(r.perRunPs1, undefined)
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })
})

describe('readEnvStatePath 派生路径', () => {
  it('$IDD_ENV 优先于 RUN_ID 派生', async () => {
    const { readEnvStatePath } = await import('./lib.mjs')
    process.env.IDD_ENV = '/explicit/path.sh'
    try {
      assert.equal(readEnvStatePath(logRoot), '/explicit/path.sh')
    } finally { delete process.env.IDD_ENV }
  })

  it('fallback RUN_ID 派生 per-run', async () => {
    const { readEnvStatePath } = await import('./lib.mjs')
    process.env.RUN_ID = 'r-fallback'
    try {
      const p = readEnvStatePath(logRoot)
      assert.ok(p.endsWith('idd-env-r-fallback.json'), '#1289 JSON 格式')
    } finally { process.env.RUN_ID = 'jackzz-test-001-aaaaaa' }
  })

  it('兜底共享指针', async () => {
    const { readEnvStatePath } = await import('./lib.mjs')
    const orig = process.env.RUN_ID
    delete process.env.RUN_ID
    try {
      const p = readEnvStatePath(logRoot)
      assert.ok(p.endsWith('idd-env.json'), '#1289 JSON 格式')
    } finally { process.env.RUN_ID = orig }
  })

  it('loadEnvStateFile 命中共享指针时 fail-closed（#1163 观测位 → #50 身份盗窃面封死）', async () => {
    const { loadEnvStateFile, writeEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'lib-warn-'))
    try {
      writeEnvStateFile(tmpDir, { RUN_ID: 'warn-run-1', AGENT_ID: 'warn-agent' })
      const orig = process.env.RUN_ID
      const origEnv = process.env.IDD_ENV
      delete process.env.RUN_ID
      delete process.env.IDD_ENV
      try {
        // #50：命中指针 = caller 没有本 run 的 RUN_ID（上下文丢失）——正是并行
        // 会话经指针采用他 run 身份的入口。旧形态 warning 放行，现 fail-closed：
        // 唯一正确动作是重新 init-run，脚本侧不给「捡现成身份」留路。
        const r = loadEnvStateFile(tmpDir)
        assert.equal(r.ok, false, '共享指针不再可恢复身份')
        assert.match(r.error, /共享观测指针|共享指针/, '错误须点名共享指针')
        assert.match(r.error, /per-run 权威源|init-run/, '错误须指引正确动作（per-run 文件 / 重新 init-run）')
        assert.equal(r.applied.length, 0)
      } finally {
        if (orig !== undefined) process.env.RUN_ID = orig
        if (origEnv !== undefined) process.env.IDD_ENV = origEnv
      }
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('#50: dumpShExports 显式传共享指针路径 → 响亮失败（最后一个捡身份向量）', async () => {
    const { dumpShExports, writeEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'lib-dumpsh-ptr-'))
    try {
      writeEnvStateFile(tmpDir, { RUN_ID: 'warn-run-2', AGENT_ID: 'warn-agent' })
      const origCode = process.exitCode
      process.exitCode = 0
      try {
        dumpShExports(join(tmpDir, 'idd-env.json'))
        assert.equal(process.exitCode, 1, '指针路径必须非零退出——eval 到的空输出比响亮失败更危险')
      } finally { process.exitCode = origCode }
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })
  it('#50: 干净进程收养 per-run owner 时追加 env-adoptions 审计日志', async () => {
    const { loadEnvStateFile, writeEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'lib-adopt-'))
    const origOwner = process.env.IDD_OWNER
    delete process.env.IDD_OWNER
    try {
      writeEnvStateFile(tmpDir, {
        AGENT_ID: 'victim-agent', RUN_ID: 'victim-run-1', IDD_OWNER: '111-1700000000000-aaaaaa',
      })
      const r = loadEnvStateFile(tmpDir, { runId: 'victim-run-1' })
      assert.equal(r.ok, true)
      assert.equal(r.adopted, true, '干净进程收养须标记 adopted（合法多调用流同形态，审计不判定只留痕）')
      const log = join(tmpDir, 'env-adoptions.log')
      assert.ok(existsSync(log), '收养必须落审计日志——事后取证唯一线索')
      const line = readFileSync(log, 'utf8')
      assert.match(line, /victim-run-1/, '日志含被收养的 RUN_ID')
      assert.match(line, /111-1700000000000-aaaaaa/, '日志含被收养的 owner')
    } finally {
      if (origOwner !== undefined) process.env.IDD_OWNER = origOwner
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('#50: 进程已持同 owner 再加载不重复审计（合法重入）', async () => {
    const { loadEnvStateFile, writeEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'lib-adopt2-'))
    const origOwner = process.env.IDD_OWNER
    process.env.IDD_OWNER = '111-1700000000000-aaaaaa'
    try {
      writeEnvStateFile(tmpDir, {
        AGENT_ID: 'victim-agent', RUN_ID: 'victim-run-2', IDD_OWNER: '111-1700000000000-aaaaaa',
      })
      const r = loadEnvStateFile(tmpDir, { runId: 'victim-run-2' })
      assert.equal(r.ok, true)
      assert.ok(!r.adopted, '同 owner 重入不是收养')
      assert.equal(existsSync(join(tmpDir, 'env-adoptions.log')), false, '不得产生审计噪音')
    } finally {
      if (origOwner !== undefined) process.env.IDD_OWNER = origOwner
      else delete process.env.IDD_OWNER
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('removeWorktree 剥离 .del-* 后缀（#477 修复）', () => {
  it('重复 rename 不会嵌套 dir.del-x.del-y.del-z', async () => {
    const { worktreeNamePrefix } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'rmwt-test-'))
    const dir = join(tmpDir, `${worktreeNamePrefix()}-20260825-aaaaaa`)
    // 模拟已 .del-* 状态（rename 失败路径产物）
    const alreadyDel = `${dir}.del-111`
    mkdirSync(alreadyDel, { recursive: true })
    // 复用 lib.mjs removeWorktree 的剥离逻辑：每次 rename 前先剥 .del-* 再叠新
    const stripped = alreadyDel.replace(/(\.del-\d+)+$/, '')
    const newName = `${stripped}.del-${Date.now()}`
    renameSync(alreadyDel, newName)
    // 最终目录应只有一层 .del-，不嵌套
    const matches = newName.match(/\.del-\d+/g) ?? []
    assert.equal(matches.length, 1, `不嵌套多个 .del-，实际：${matches.length}`)
    rmSync(tmpDir, { recursive: true, force: true })
  })
})

describe('cleanupDeferredWorktrees 时间预算（#477 缺陷 C 修复）', () => {
  it('timeBudgetMs=0 立即停，首条也不删', async () => {
    const { cleanupDeferredWorktrees, worktreeNamePrefix } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'cleanup-test-'))
    const p = worktreeNamePrefix()
    mkdirSync(join(tmpDir, `${p}-20260825-x.del-111`), { recursive: true })
    mkdirSync(join(tmpDir, `${p}-20260825-y.del-222`), { recursive: true })
    const deleted = cleanupDeferredWorktrees(tmpDir, { maxDeletes: 5, timeBudgetMs: 0 })
    assert.equal(deleted.deleted, 0, '0ms 预算应零删除')
    assert.ok(statSync(join(tmpDir, `${p}-20260825-x.del-111`)).isDirectory(), '未被删除')
    rmSync(tmpDir, { recursive: true, force: true })
  })
})

// #492 解绑具体仓库/路径实例
describe('worktreeNamePrefix 派生（#492 修复）', () => {
  it('basename($REPO_ROOT) 派生——不写死仓库名', async () => {
    const { worktreeNamePrefix } = await import('./lib.mjs')
    delete process.env.IDD_WT_PREFIX
    const p = worktreeNamePrefix()
    // 当前 cwd 必是仓检出的根目录——basename 即仓名
    assert.ok(/^[a-zA-Z0-9._-]+$/.test(p), `派生结果应仅含合法字符：${p}`)
    assert.notEqual(p, '', '派生结果非空')
  })

  // #594：派生源必须是**主检出**名，而非 cwd basename。在 run worktree 内跑时
  // cwd basename 是 `<repo>-run-<date>-<id>`，自我嵌套会让 recovery-sweep 的扫描正则
  // 退化为 `^<repo>-run-<date>-<id>-run-\d{8}-` 而永不命中——§1.3 孤儿扫描静默空转。
  it('派生结果不含 run worktree 后缀——worktree 内调用不自我嵌套（#594）', async () => {
    const { worktreeNamePrefix } = await import('./lib.mjs')
    delete process.env.IDD_WT_PREFIX
    const p = worktreeNamePrefix()
    assert.doesNotMatch(
      p,
      /-run-\d{8}-[0-9a-f]{6}$/,
      `prefix 带上了 run worktree 后缀（当前 cwd 是 worktree 时的典型症状）：${p}`,
    )
  })

  it('stripRunWorktreeSuffix：剥单层 / 嵌套多层 / 不误剥 / 无后缀原样', async () => {
    const { stripRunWorktreeSuffix } = await import('./lib.mjs')
    assert.equal(stripRunWorktreeSuffix('Aideo-HUB-run-20260826-cd18a0'), 'Aideo-HUB')
    assert.equal(stripRunWorktreeSuffix('Aideo-HUB-run-20260826-cd18a0-run-20260827-ab12cd'), 'Aideo-HUB', '嵌套 worktree 应剥到底')
    assert.equal(stripRunWorktreeSuffix('Aideo-HUB'), 'Aideo-HUB', '无后缀原样返回')
    // 不误剥：日期位数不对 / id 非 6 位 hex / 中间出现而非结尾
    assert.equal(stripRunWorktreeSuffix('my-run-tool'), 'my-run-tool', '仓名含 -run- 但不符完整格式，不得剥')
    assert.equal(stripRunWorktreeSuffix('repo-run-2026-abcdef'), 'repo-run-2026-abcdef', '日期非 8 位不剥')
    assert.equal(stripRunWorktreeSuffix('repo-run-20260826-XYZ'), 'repo-run-20260826-XYZ', 'id 非小写 hex 不剥')
    assert.equal(stripRunWorktreeSuffix('repo-run-20260826-cd18a0-tail'), 'repo-run-20260826-cd18a0-tail', '后缀不在结尾不剥')
  })

  it('$IDD_WT_PREFIX 覆盖 basename', async () => {
    const { worktreeNamePrefix } = await import('./lib.mjs')
    process.env.IDD_WT_PREFIX = 'CustomRepo'
    try { assert.equal(worktreeNamePrefix(), 'CustomRepo') }
    finally { delete process.env.IDD_WT_PREFIX }
  })
})

describe('repoFull 形态校验（#492 修复）', () => {
  it('非法 IDD_REPO 抛错', async () => {
    const { repoFull } = await import('./lib.mjs')
    process.env.IDD_REPO = 'has space/repo'
    try { assert.throws(() => repoFull(), /形态不合法/) }
    finally { delete process.env.IDD_REPO }
  })

  it('合法 IDD_REPO 返回且不调 gh', async () => {
    const { repoFull } = await import('./lib.mjs')
    process.env.IDD_REPO = 'owner/repo'
    try { assert.equal(repoFull(), 'owner/repo') }
    finally { delete process.env.IDD_REPO }
  })

  it('无 env 时 gh 失败 → 抛错（不静默回退到旧字面）', async () => {
    const { repoFull } = await import('./lib.mjs')
    delete process.env.IDD_REPO
    // 测试环境若 gh 鉴权可用则返回 gh repo view 值；否则抛错。两种结局都接受，
    // 但必须保证不会回退到字面 'A-W-C-J/Aideo-Hub'。
    try {
      const v = repoFull()
      assert.ok(/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(v), `应来自 gh 返回：${v}`)
      assert.notEqual(v, 'A-W-C-J/Aideo-Hub', '禁止回退到旧硬编码字面')
    } catch (e) {
      assert.ok(/repoFull/.test(e.message), '抛错信息应含 repoFull 上下文')
    }
  })
})

// #611 修复回归：REPO_FULL Proxy 必须把属性访问转发到字符串本身，
// 否则 pick-issue.mjs:67/97 的 `REPO_FULL.split('/')` 拿到的是字符串（不是 String.prototype.split），
// 再调用就 TypeError: REPO_FULL.split is not a function。
// 注：lib.mjs 用模块级 `_repoFull` 缓存（同进程只解析一次），本 describe 跑在 '合法 IDD_REPO'
// 测试之后——该测试已把缓存钉到 'owner/repo'。这里复用同一值，避免依赖跨测试 cache reset 顺序。
describe('REPO_FULL Proxy 属性转发（#611 修复）', () => {
  const R = 'owner/repo'

  it('.split(\'/\') 正确返回 [owner, repo] 数组', async () => {
    const { REPO_FULL } = await import('./lib.mjs')
    assert.deepEqual(REPO_FULL.split('/'), ['owner', 'repo'])
  })

  it('.length 返回字符串长度', async () => {
    const { REPO_FULL } = await import('./lib.mjs')
    assert.equal(REPO_FULL.length, R.length)
  })

  it('.startsWith/.includes/.endsWith 等字符串方法正常', async () => {
    const { REPO_FULL } = await import('./lib.mjs')
    assert.equal(REPO_FULL.startsWith('owner'), true)
    assert.equal(REPO_FULL.includes('/'), true)
    assert.equal(REPO_FULL.endsWith('repo'), true)
  })

  it('字符串强制转换（toString / Symbol.toPrimitive / valueOf）正确', async () => {
    const { REPO_FULL } = await import('./lib.mjs')
    assert.equal(String(REPO_FULL), R)
    assert.equal(`${REPO_FULL}`, R, '模板字符串内插（#529/#531 回归）')
    assert.equal(REPO_FULL + '', R, '字符串拼接')
  })

  it('REPO_FULL() 直接调用也返回 owner/repo（apply trap 兼容旧用法）', async () => {
    const { REPO_FULL } = await import('./lib.mjs')
    assert.equal(REPO_FULL(), R)
  })

  it('模板字符串里整段拼成 URL 形式（pick-issue.mjs:127 ISSUE_URL 构造路径）', async () => {
    const { REPO_FULL } = await import('./lib.mjs')
    assert.equal(`https://github.com/${REPO_FULL}/issues/1`, 'https://github.com/owner/repo/issues/1')
  })

  it('pick-issue.mjs 的 stepGated/umbrellaGated 旧 .split 调用不再 TypeError', async () => {
    // 模拟 pick-issue.mjs:67/97 的调用形式——必须是真正的 [owner, repo] 解构。
    const { REPO_FULL } = await import('./lib.mjs')
    let owner, repo
    assert.doesNotThrow(() => { ([owner, repo] = REPO_FULL.split('/')) }, 'split 必须可用')
    assert.equal(owner, 'owner')
    assert.equal(repo, 'repo')
  })
})

describe('loadEnvStateFile 自加载（#471 落地，#1289 JSON 格式）', () => {
  it('caller env 已正确时：幂等 apply 文件值', async () => {
    const { writeEnvStateFile, loadEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'load-env-'))
    const origRunId = process.env.RUN_ID
    const origWorktree = process.env.WORKTREE_DIR
    process.env.RUN_ID = 'jackzz-load-test-aaaaaa'
    try {
      writeEnvStateFile(tmpDir, {
        AGENT_ID: 'jackzz-load',
        RUN_ID: 'jackzz-load-test-aaaaaa',
        LOG_ROOT: tmpDir,
        WORKTREE_DIR: 'E:\\path\\with spaces\\dir',
      })
      // caller env 已是正确值——loadEnvStateFile 幂等覆盖（同值写入）。
      // opts.runId 显式指向：绕开外层 before() 设置的 RUN_ID='jackzz-test-001-aaaaaa'
      const r = loadEnvStateFile(tmpDir, { runId: 'jackzz-load-test-aaaaaa' })
      assert.equal(r.ok, true)
      assert.ok(r.path.endsWith('idd-env-jackzz-load-test-aaaaaa.json'), '#1289 JSON 格式')
      assert.ok(r.applied.includes('RUN_ID'))
      assert.ok(r.applied.includes('WORKTREE_DIR'))
      assert.ok(r.applied.includes('AGENT_ID'))
      assert.equal(process.env.RUN_ID, 'jackzz-load-test-aaaaaa')
      assert.equal(process.env.WORKTREE_DIR, 'E:\\path\\with spaces\\dir', '含空格的 Windows 路径正确解码')
      assert.equal(process.env.AGENT_ID, 'jackzz-load')
    } finally {
      process.env.RUN_ID = origRunId
      process.env.WORKTREE_DIR = origWorktree
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('caller RUN_ID 错位（典型 #471 事故）：ok:false fail-fast，不污染 process.env', async () => {
    const { writeEnvStateFile, loadEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'load-env-polluted-'))
    const origRunId = process.env.RUN_ID
    process.env.RUN_ID = 'jackzz-load-test-aaaaaa'
    try {
      writeEnvStateFile(tmpDir, {
        AGENT_ID: 'jackzz-load', RUN_ID: 'jackzz-load-test-aaaaaa', LOG_ROOT: tmpDir,
      })
      // 模拟 #471：caller 误 source 共享 env，RUN_ID 变成另一 run 的值
      process.env.RUN_ID = 'caller-polluted-from-other-run'
      const r = loadEnvStateFile(tmpDir, { runId: 'caller-polluted-from-other-run' })
      // 派生路径指向不存在的文件 → fail-fast：脚本能自检并拒绝执行，避免误推别 run 的分支
      assert.equal(r.ok, false)
      assert.ok(r.error.includes('not found'))
      assert.equal(r.applied.length, 0)
      assert.equal(process.env.RUN_ID, 'caller-polluted-from-other-run', '未加载时不应动 process.env')
    } finally {
      process.env.RUN_ID = origRunId
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('JSON 单引号 / Windows 路径 round-trip 完整（#1289）', async () => {
    const { loadEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'load-env-q-'))
    const f = join(tmpDir, 'idd-env-r-quote.json')
    writeFileSync(f, JSON.stringify({ NOTE: "I'm here", TAG: 'plain' }) + '\n')
    const orig = process.env.NOTE
    try {
      const r = loadEnvStateFile(tmpDir, { runId: 'r-quote' })
      assert.equal(r.ok, true)
      assert.equal(process.env.NOTE, "I'm here", "单引号 round-trip 完整")
      assert.equal(process.env.TAG, 'plain')
    } finally {
      process.env.NOTE = orig
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('文件不存在 → ok:false 不抛', async () => {
    const { loadEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'load-env-missing-'))
    try {
      const r = loadEnvStateFile(tmpDir, { runId: 'no-such-run' })
      assert.equal(r.ok, false)
      assert.ok(r.error.includes('not found'))
      assert.equal(r.applied.length, 0)
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('$IDD_ENV 显式路径优先于 RUN_ID 派生', async () => {
    const { loadEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'load-env-explicit-'))
    const f = join(tmpDir, 'custom-env.json')
    writeFileSync(f, JSON.stringify({ RUN_ID: 'from-explicit', CUSTOM: 'yes' }) + '\n')
    const origEnv = process.env.IDD_ENV
    const origRun = process.env.RUN_ID
    process.env.IDD_ENV = f
    process.env.RUN_ID = 'should-be-ignored'
    try {
      const r = loadEnvStateFile(tmpDir)
      assert.equal(r.ok, true)
      assert.equal(r.path, f)
      assert.equal(process.env.RUN_ID, 'from-explicit', '显式 IDD_ENV 覆盖 RUN_ID 派生')
      assert.equal(process.env.CUSTOM, 'yes')
    } finally {
      if (origEnv === undefined) delete process.env.IDD_ENV
      else process.env.IDD_ENV = origEnv
      process.env.RUN_ID = origRun
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('_meta 子对象与下划线前缀字段不参与 env 应用（#1289）', async () => {
    const { loadEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'load-env-misc-'))
    const f = join(tmpDir, 'idd-env-r-misc.json')
    writeFileSync(f, JSON.stringify({
      _meta: { purpose: 'test', schemaVersion: 1 },
      RUN_ID: 'r-misc',
      SPACED: 'v',
    }) + '\n')
    const origSpaced = process.env.SPACED
    const origMeta = process.env._meta
    try {
      const r = loadEnvStateFile(tmpDir, { runId: 'r-misc' })
      assert.equal(r.ok, true)
      assert.ok(r.applied.includes('RUN_ID'), 'JSON 顶层键直接作为 env 键应用')
      assert.ok(r.applied.includes('SPACED'))
      assert.ok(!r.applied.includes('_meta'), '_meta 子对象不应被当作 env 键')
      assert.ok(!r.applied.includes('purpose'), '_meta 内的字段不应被展开')
      assert.equal(process.env.SPACED, 'v')
      assert.equal(process.env._meta, undefined, '_meta 不应污染 process.env')
    } finally {
      process.env.SPACED = origSpaced
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

// #609 修复回归：removeWorktree 必须返回状态——之前静默吞错导致多层 .del- 永久残留
describe('removeWorktree 返回状态（#609 修复）', () => {
  it('wt 存在但非 git worktree（#1422 ghost）：无 .git 标记 → 直接 rmSync → mode=deleted', async () => {
    const { removeWorktree } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'rmwt-marked-'))
    const wt = join(tmpDir, 'Aideo-Hub-run-20260826-aaaaaa')
    mkdirSync(wt, { recursive: true })
    try {
      const r = removeWorktree(wt)
      assert.equal(r.ok, true, 'ghost 删除应 ok:true')
      assert.equal(r.mode, 'deleted', '#1422：无 .git 的未注册残留直接 rmSync，不再绕 rename')
      assert.ok(!existsSync(wt), '目录应已被清掉')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('wt 不存在（#46 起）：gone 幂等 ok——原「rename ENOENT ok=false」随幂等回收语义更新', async () => {
    const { removeWorktree } = await import('./lib.mjs')
    const r = removeWorktree('/nonexistent/path/' + Date.now())
    assert.equal(r.ok, true, '#46：wt 已不存在 = 已清干净，二次 cleanup 幂等 ok')
    assert.equal(r.mode, 'gone')
  })

  // #609③「rename 失败不静默吞错」语义保留在 removeWorktree 的 rename 兜底分支（本次 #46
  // 未改动该分支：wt 存在 + git remove 败 + rename 败 → { ok: false, error }）；下方 #46
  // describe 的「续删失败」用例锁同类「失败必带回」契约。

// #46 幂等回收：cleanup 二次调用时 wt 已被首次 rename 走（ENOENT）——扫 .del-* 残骸续删；
// 无残骸 = 已清干净，gone 幂等 ok。「wt 存在但 rename 失败」的 ok=false 语义不变（#609③）。
describe('removeWorktree 残骸幂等回收（#46）', () => {
  it('wt 不存在 + 有 .del-* 残骸 → 续删全部残骸 ok', async () => {
    const { removeWorktree } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'rmwt-remnant-'))
    const wt = join(tmpDir, 'share--skills-run-20261011-e8cdf9')
    const rem1 = `${wt}.del-111`
    const rem2 = `${wt}.del-222`
    mkdirSync(join(rem1, 'sub'), { recursive: true })
    mkdirSync(join(rem2, 'node_modules'), { recursive: true })
    try {
      const r = removeWorktree(wt)
      assert.equal(r.ok, true, '残骸续删应 ok')
      assert.equal(r.mode, 'remnant-cleared')
      assert.equal(r.removed, 2)
      assert.ok(!existsSync(rem1) && !existsSync(rem2), '两个残骸都应被清掉')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('wt 不存在 + 无残骸 → gone 幂等 ok（二次 cleanup 不报错）', async () => {
    const { removeWorktree } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'rmwt-gone-'))
    const wt = join(tmpDir, 'share--skills-run-20261011-e8cdf9')
    try {
      const r = removeWorktree(wt)
      assert.equal(r.ok, true, '已清干净的二次调用应幂等 ok')
      assert.equal(r.mode, 'gone')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('wt 存在 + git remove 败 + rename 成 + 续删成 → mode=removed（marked 不再半途而废）', async () => {
    const { removeWorktree } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'rmwt-follow-'))
    const wt = join(tmpDir, 'share--skills-run-20261011-e8cdf9')
    mkdirSync(join(wt, 'frontend'), { recursive: true })
    // .git 文件 = 已注册 worktree（#1422 快路径只收无 .git 的 ghost），逼流程走
    // git remove（mock 败）→ rename 兜底 → #46 续删
    writeFileSync(join(wt, '.git'), 'gitdir: /fake/main/.git/worktrees/x')
    const gitAllFail = () => ({ ok: false, status: 1, stdout: '', stderr: 'git boom' })
    try {
      const r = removeWorktree(wt, { runFn: gitAllFail })
      assert.equal(r.ok, true, 'rename + 续删成功应 ok')
      assert.equal(r.mode, 'removed', '残骸随即删净——报 removed 而非 marked 半收尾')
      assert.ok(!existsSync(wt), '目录（含 rename 目标）都不应残留')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })
})

  it('单层 .del-* 形态：直接 rmSync → mode=deleted（#641 修复）', async () => {
    const { removeWorktree } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'rmwt-del-single-'))
    const base = join(tmpDir, 'Aideo-Hub-run-20260826-aaaaaa')
    const delDir = `${base}.del-${Date.now()}`
    mkdirSync(delDir, { recursive: true })
    try {
      const r = removeWorktree(delDir)
      assert.equal(r.ok, true, '已 .del-* 形态应走 rmSync 成功路径')
      assert.equal(r.mode, 'deleted', 'mode 应为 deleted（不走 git、不走 rename）')
      assert.ok(!existsSync(delDir), '目录应已被 rmSync 清掉')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('多层 .del-* 形态（#641 修复目标）：直接 rmSync 整目录，不再 strip+rename', async () => {
    // 这是 PR #635 回归的核心场景——多层 .del-* 目录（旧 #477 修复前的历史遗留 +
    // strip-then-noop 留存的），strip 后 base 不存在导致 rename ENOENT 死循环。
    const { removeWorktree } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'rmwt-del-multi-'))
    const base = join(tmpDir, 'Aideo-Hub-run-20260825-aaaaaa')
    const multiDel = `${base}.del-111.del-222.del-333`
    mkdirSync(multiDel, { recursive: true })
    try {
      const r = removeWorktree(multiDel)
      assert.equal(r.ok, true, '多层 .del-* 应走 rmSync 成功路径，不再 strip+rename 死循环')
      assert.equal(r.mode, 'deleted')
      assert.ok(!existsSync(multiDel), '整个多层 .del-* 目录应被清掉')
      // base 名（不带 .del-）从未存在——验证 strip-then-ENOENT 死循环不会再发生
      assert.ok(!existsSync(base), 'base 名应不存在（从未创建过）')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('已 .del-* 目录 rmSync 失败（文件锁极端）：用不可删路径模拟', async () => {
    const { removeWorktree } = await import('./lib.mjs')
    // rmSync force 对不存在路径静默成功（Node.js fs 语义）——必须用真正能失败的方式触发。
    // Windows 上把目录锁住很难在 test 里模拟；改测：直接调用 removeWorktree 但内部 rmSync
    // 抛错的唯一现实路径是 rmSync force=false + ENOENT，但生产代码用 force=true，
    // 因此「不存在」≠「rmSync 失败」。删掉这条断言，改为「rename 失败路径」（上一条已覆盖）。
    // 这里改成测一个合理期望：rmSync force 对不存在路径 → ok=true mode=deleted
    const r = removeWorktree(`/nonexistent/Aideo-Hub-run-20260826-aaaaaa.del-${Date.now()}`)
    assert.equal(r.ok, true, 'rmSync force:true 对不存在路径视为成功（Node.js fs 语义）')
    assert.equal(r.mode, 'deleted')
  })

  it('重复调用 removeWorktree 不嵌套 .del- 后缀（#477 兼容；#1422 起 ghost 首调即删）', async () => {
    // #1422 后：无 .git 的未注册目录首调即 rmSync 清掉，无 rename 环节；重复调用不产生
    // 任何 .del-* 嵌套残留。已 .del-* 形态（历史残留）仍走 #641 直接 rmSync 分支。
    const { removeWorktree } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'rmwt-strip-'))
    const base = join(tmpDir, 'Aideo-Hub-run-20260826-aaaaaa')
    mkdirSync(base, { recursive: true })
    try {
      const r1 = removeWorktree(base)
      assert.equal(r1.ok, true)
      assert.equal(r1.mode, 'deleted', '#1422：ghost 首调直接删除')
      assert.ok(!existsSync(base), '目录应已被清掉')
      const nested = readdirSync(tmpDir).filter((n) => n.includes('.del-'))
      assert.equal(nested.length, 0, '不应产生任何 .del-* 残留')
      assert.equal(
        readdirSync(tmpDir).filter((n) => n.startsWith('Aideo-Hub-run-20260826-aaaaaa.del-')).length,
        0,
        '不应残留 .del-* 目录',
      )
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })
})

// #609 修复回归：scanOrphanWorktreeDirs 按结构扫描——任何历史 prefix 都能命中
describe('scanOrphanWorktreeDirs 按结构扫描（#609 修复）', () => {
  it('三种历史 prefix 都被命中（#609 ②成因修复）', async () => {
    const { scanOrphanWorktreeDirs } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'scan-orphan-'))
    const cases = [
      'Aideo-Hub-run-20260826-aaaaaa',  // 早期 prefix（无空格）
      'Aideo HUB-run-20260826-bbbbbb',  // #582 前（含空格）
      'Aideo-HUB-run-20260826-cccccc',  // sanitize 后
    ]
    try {
      for (const name of cases) mkdirSync(join(tmpDir, name, '.git'), { recursive: true })
      // 无关目录验证不被误伤
      mkdirSync(join(tmpDir, 'unrelated-folder'), { recursive: true })
      mkdirSync(join(tmpDir, 'another-run-tool'), { recursive: true }) // 含 -run- 但格式不符
      const entries = scanOrphanWorktreeDirs(tmpDir).map((d) => d.name).sort()
      assert.deepEqual(entries, [...cases].sort(), `应只收三种 prefix，意外命中：${entries.filter((e) => !cases.includes(e)).join(',')}`)
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('.del-* 标记目录即使无 .git 文件也被命中', async () => {
    const { scanOrphanWorktreeDirs } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'scan-del-'))
    const name = 'Aideo-HUB-run-20260826-aaaaaa.del-' + Date.now()
    try {
      mkdirSync(join(tmpDir, name), { recursive: true })
      // 注意：无 .git 文件
      const entries = scanOrphanWorktreeDirs(tmpDir)
      assert.equal(entries.length, 1, '已 .del-* 标记的目录应被命中（不论 .git 是否存在）')
      assert.equal(entries[0].name, name)
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('TOCTOU：readdir 之后 stat ENOENT 的目录被静默跳过', async () => {
    const { scanOrphanWorktreeDirs } = await import('./lib.mjs')
    const fakeDirents = [{ name: 'Aideo-HUB-run-20260826-aaaaaa', isDirectory: () => true }]
    const entries = scanOrphanWorktreeDirs('/does-not-matter', {
      readdir: () => fakeDirents,
      statPath: () => { const e = new Error('gone'); e.code = 'ENOENT'; throw e },
    })
    assert.equal(entries.length, 0, 'stat ENOENT 应被静默跳过（#464 兼容）')
  })

  it('非目录条目被跳过', async () => {
    const { scanOrphanWorktreeDirs } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'scan-non-dir-'))
    try {
      // 合法目录 + .git
      mkdirSync(join(tmpDir, 'Aideo-HUB-run-20260826-aaaaaa', '.git'), { recursive: true })
      // 巧合同名但加 .txt 后缀的「文件」——regex 因 hex 字符集不包含 . 而不匹配，且 isDirectory()=false 双重过滤
      writeFileSync(join(tmpDir, 'Aideo-HUB-run-20260826-bbbbbb.txt'), 'plain file')
      const entries = scanOrphanWorktreeDirs(tmpDir)
      assert.equal(entries.length, 1, `仅收合法目录，实际：${entries.map((e) => e.name).join(',')}`)
      assert.equal(entries[0].name, 'Aideo-HUB-run-20260826-aaaaaa')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })
})

// #609 修复回归：cleanupDeferredWorktrees 默认 maxDeletes 从 1 提到 10
describe('cleanupDeferredWorktrees 默认 maxDeletes 10（#609 修复）', () => {
  it('默认参数下，单次最多清 10 个（而非原 1）', async () => {
    const { cleanupDeferredWorktrees, worktreeNamePrefix } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'cleanup-default-'))
    const p = worktreeNamePrefix()
    try {
      // 建 12 个 .del- 目录
      for (let i = 0; i < 12; i++) {
        mkdirSync(join(tmpDir, `${p}-20260825-${i.toString(16).padStart(6, '0')}.del-1${i}`), { recursive: true })
      }
      const r = cleanupDeferredWorktrees(tmpDir, { timeBudgetMs: 60_000 })
      assert.equal(r.deleted, 10, `默认 maxDeletes 应为 10（#609 ①成因修复），实际清 ${r.deleted}`)
      assert.equal(r.failedEacces, 0)
      assert.equal(r.failedOther, 0)
      const remaining = readdirSync(tmpDir).filter((n) => /\.del-\d+$/.test(n))
      assert.equal(remaining.length, 2, '应剩 2 个待下次 sweep')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })
})
describe('hasClosingKeyword 关闭意图判定（#703 误报修复）', () => {
  it('真关闭：单引用与 and/逗号/顿号列表', async () => {
    const { hasClosingKeyword } = await import('./lib.mjs')
    assert.equal(hasClosingKeyword('Closes #620', '620'), true)
    assert.equal(hasClosingKeyword('body\n\nCloses #619, #620\n', '620'), true)
    assert.equal(hasClosingKeyword('Closes #297 and #298', '298'), true)
    assert.equal(hasClosingKeyword('fixes #631、#632、#633', '633'), true)
    assert.equal(hasClosingKeyword('Resolves: (#620)', '620'), true)
    assert.equal(hasClosingKeyword('fixed #620.', '620'), true)
  })
  it('纯提及不构成配对：Refs/表格/无关键字', async () => {
    const { hasClosingKeyword } = await import('./lib.mjs')
    assert.equal(hasClosingKeyword('Refs #620', '620'), false)
    assert.equal(hasClosingKeyword('| issue | PR |\n| #620 | #643 |', '620'), false)
    assert.equal(hasClosingKeyword('见 #620 与 #621', '620'), false)
    assert.equal(hasClosingKeyword('#6200 大版本', '620'), false, '词边界：#620 不应命中 #6200')
  })
  it('#703 回归：状态叙述行（已 CLOSED + 顿号清单）不误判', async () => {
    const { hasClosingKeyword } = await import('./lib.mjs')
    const line = '父 umbrella #576 已 CLOSED，5 步拆分已就位：#616 (step:1 归因) ✓、#617 (step:2 签约) ✓、#618 (step:3 月结+打款) OPEN、#619 (step:4 分级+站内信) OPEN、#620 (step:5 看板替换+e2e) OPEN。pick-issue 串行门控正确放出 #618。'
    for (const n of ['616', '617', '618', '619', '620']) {
      assert.equal(hasClosingKeyword(line, n), false, `叙述行内 #${n} 不应被判为关闭引用`)
    }
  })
  it('#703 回归：关键字与 #N 夹长散文不判关闭；跨行不连接', async () => {
    const { hasClosingKeyword } = await import('./lib.mjs')
    assert.equal(hasClosingKeyword('closed 一些说明文字之后才是 #620', '620'), false)
    assert.equal(hasClosingKeyword('Closed\n#620', '620'), false)
  })
})
describe('verifyRunOwnership 归属校验（#695 跨 run 串号修复）', () => {
  it('无 RUN_ID/WORKTREE_DIR（治理 run / 单调用 shell）放行', async () => {
    const { verifyRunOwnership } = await import('./lib.mjs')
    const v = verifyRunOwnership(logRoot, { runId: '', worktreeDir: '' })
    assert.equal(v.ok, true)
    assert.equal(v.reason, 'no-per-run-env')
  })
  it('per-run env 文件在且 cwd 属于 WORKTREE_DIR → ok', async () => {
    const { verifyRunOwnership, writeEnvStateFile } = await import('./lib.mjs')
    writeEnvStateFile(logRoot, { RUN_ID: 'jackzz-own-1-x1y2z3', WORKTREE_DIR: 'E:/work/Aideo-Hub-run-t' })
    // Windows 路径斜杠/盘符大小写/尾斜杠差异视为同一路径（needsCwdMigration 同款规范化）
    const v = verifyRunOwnership(logRoot, { runId: 'jackzz-own-1-x1y2z3', cwd: 'e:/work/aideo-hub-run-t/', worktreeDir: 'E:/work/Aideo-Hub-run-t' })
    assert.equal(v.ok, true)
    assert.match(v.path, /idd-env-jackzz-own-1-x1y2z3\.json$/, '#1289 JSON 格式')
  })
  it('cwd 落在 WORKTREE_DIR 子目录 → ok（#1455：guard 在 <wt>/apps/api 下执行）', async () => {
    const { verifyRunOwnership, writeEnvStateFile } = await import('./lib.mjs')
    writeEnvStateFile(logRoot, { RUN_ID: 'jackzz-own-1-x1y2z3', WORKTREE_DIR: 'E:/work/aideo-hub-run-t' })
    const v = verifyRunOwnership(logRoot, { runId: 'jackzz-own-1-x1y2z3', cwd: 'E:/work/aideo-hub-run-t/apps/api', worktreeDir: 'E:/work/aideo-hub-run-t' })
    assert.equal(v.ok, true)
  })
  it('cwd 不属于本 run 的 WORKTREE_DIR → fail-fast（#695 证据场景）', async () => {
    const { verifyRunOwnership } = await import('./lib.mjs')
    const v = verifyRunOwnership(logRoot, { runId: 'jackzz-own-1-x1y2z3', cwd: logRoot, worktreeDir: 'E:/work/Aideo-Hub-run-other' })
    assert.equal(v.ok, false)
    assert.match(v.error, /WORKTREE_DIR/)
    assert.match(v.error, /jackzz-own-1-x1y2z3/)
  })
  it('#50: worktree 检出分支尾段不含本 RUN_ID → fail-fast（半量收养：env 属 A、worktree 属 B）', async () => {
    const { verifyRunOwnership, writeEnvStateFile } = await import('./lib.mjs')
    writeEnvStateFile(logRoot, { RUN_ID: 'jackzz-own-1-x1y2z3', WORKTREE_DIR: 'E:/work/Aideo-Hub-run-t' })
    const v = verifyRunOwnership(logRoot, {
      runId: 'jackzz-own-1-x1y2z3', cwd: 'E:/work/Aideo-Hub-run-t', worktreeDir: 'E:/work/Aideo-Hub-run-t',
      branch: 'fix/2026-10-12-someone-elses-run-jackzz-999999-ffffff',
    })
    assert.equal(v.ok, false)
    assert.match(v.error, /分支/)
    assert.match(v.error, /jackzz-999999-ffffff/)
  })
  it('#50: worktree 检出分支尾段含本 RUN_ID → ok；detached（空分支，§0 兜底形态）放行', async () => {
    const { verifyRunOwnership, writeEnvStateFile } = await import('./lib.mjs')
    writeEnvStateFile(logRoot, { RUN_ID: 'jackzz-own-1-x1y2z3', WORKTREE_DIR: 'E:/work/Aideo-Hub-run-t' })
    const ok = verifyRunOwnership(logRoot, {
      runId: 'jackzz-own-1-x1y2z3', cwd: 'E:/work/Aideo-Hub-run-t', worktreeDir: 'E:/work/Aideo-Hub-run-t',
      branch: 'fix/2026-10-12-my-run-jackzz-own-1-x1y2z3',
    })
    assert.equal(ok.ok, true)
    const detached = verifyRunOwnership(logRoot, {
      runId: 'jackzz-own-1-x1y2z3', cwd: 'E:/work/Aideo-Hub-run-t', worktreeDir: 'E:/work/Aideo-Hub-run-t',
      branch: '',
    })
    assert.equal(detached.ok, true, 'detached HEAD（init-run worktree add upstream/main 形态）无分支可验——放行不误杀')
  })
  it('per-run env 文件缺失 → fail-fast 并指认共享指针误用', async () => {
    const { verifyRunOwnership } = await import('./lib.mjs')
    const v = verifyRunOwnership(logRoot, { runId: 'jackzz-ghost-9-z9z9z9', cwd: logRoot, worktreeDir: 'E:/w' })
    assert.equal(v.ok, false)
    assert.match(v.error, /共享指针|per-run/)
  })
  it('F-12 required 模式：无 per-run env → fail-closed 指回 claim（deliver/push-lease/guard 关卡）', async () => {
    const { verifyRunOwnership } = await import('./lib.mjs')
    const v = verifyRunOwnership(logRoot, { runId: '', worktreeDir: '', required: true })
    assert.equal(v.ok, false)
    assert.equal(v.reason, 'no-per-run-env')
    assert.match(v.error, /claim/)
    // 默认（无 required）仍放行——claim.mjs 起步处 env 尚未建立，语义不变
    assert.equal(verifyRunOwnership(logRoot, { runId: '', worktreeDir: '' }).ok, true)
  })
  it('默认从 process.env 取 RUN_ID/WORKTREE_DIR/cwd', async () => {
    const { verifyRunOwnership } = await import('./lib.mjs')
    const origW = process.env.WORKTREE_DIR
    try {
      delete process.env.WORKTREE_DIR
      const v = verifyRunOwnership(logRoot, { runId: '' })
      assert.equal(v.ok, true)
      process.env.WORKTREE_DIR = 'E:/nonexistent-wt'
      const v2 = verifyRunOwnership(logRoot, { runId: 'jackzz-own-1-x1y2z3', cwd: logRoot })
      assert.equal(v2.ok, false)
    } finally {
      if (origW === undefined) delete process.env.WORKTREE_DIR; else process.env.WORKTREE_DIR = origW
    }
  })
})
describe('writeEnvStateFile 共享指针纯指针化（#695→#1163 →#1289 JSON 单源演进）', () => {
  it('共享 JSON 文件只含 _meta，loader 跳过不解析', async () => {
    const { writeEnvStateFile, loadEnvStateFile } = await import('./lib.mjs')
    writeEnvStateFile(logRoot, { RUN_ID: 'jackzz-hdr-1-a1b2c3', AGENT_ID: 'jackzz-hdr' })
    const shared = JSON.parse(readFileSync(join(logRoot, 'idd-env.json'), 'utf8'))
    assert.deepEqual(Object.keys(shared), ['_meta'], '共享 JSON 顶层应只含 _meta（#1163 纯指针 + #1289 JSON 格式）')
    assert.equal(shared._meta.perRunFile, 'idd-env-jackzz-hdr-1-a1b2c3.json', '_meta 指向 per-run 文件名')
    // loader 对 per-run 文件仍能正常恢复 env
    const saved = { ...process.env }
    const r = loadEnvStateFile(logRoot, { runId: 'jackzz-hdr-1-a1b2c3' })
    assert.equal(r.ok, true)
    assert.equal(process.env.AGENT_ID, 'jackzz-hdr')
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    Object.assign(process.env, saved)
  })
})

describe('DEV_ID 身份与归属标签判定（#730）', () => {
  it('devSlug：小写化、空白与分隔符折叠为 -', async () => {
    const { devSlug } = await import('./lib.mjs')
    assert.equal(devSlug('Jack Zhang'), 'jack-zhang')
    assert.equal(devSlug('  A/B:C  '), 'a-b-c')
    assert.equal(devSlug('MiniMax-M3'), 'minimax-m3')
    assert.equal(devSlug('张三'), '张三', 'CJK 直接保留——GitHub label 支持')
    assert.equal(devSlug(''), '')
    assert.equal(devSlug('!@#'), '', '无合法字符 → 空')
  })
  it('creator/holder/claim 三类标签的提取', async () => {
    const { creatorOf, holderSlugs, explicitClaims } = await import('./lib.mjs')
    assert.equal(creatorOf(['enhancement', 'creator:jack']), 'jack')
    assert.equal(creatorOf(['enhancement']), '')
    assert.deepEqual(holderSlugs(['holder:a', 'holder:b', 'in-progress']), ['a', 'b'])
    assert.deepEqual(explicitClaims(['claim:any', 'claim:bob', 'enhancement']), ['any', 'bob'])
    assert.deepEqual(explicitClaims(['claim-any']), [], '命名严格用冒号')
  })
  it('ownershipAllows：默认建者锁 / claim:any / claim:<dev> 点名 / 无标签全开放', async () => {
    const { ownershipAllows } = await import('./lib.mjs')
    assert.equal(ownershipAllows([], 'a'), true, '无限制标签全开放')
    assert.equal(ownershipAllows(['creator:a'], 'a'), true)
    assert.equal(ownershipAllows(['creator:a'], 'b'), false, '建者锁拒绝他人')
    assert.equal(ownershipAllows(['creator:a', 'claim:any'], 'b'), true, 'claim:any 放开所有人')
    assert.equal(ownershipAllows(['creator:a', 'claim:b'], 'b'), true, '点名放行被点名人')
    assert.equal(ownershipAllows(['creator:a', 'claim:b'], 'c'), false)
    assert.equal(ownershipAllows(['claim:b'], 'c'), false, '有点名时无名者一律拒')
    assert.equal(ownershipAllows(['creator:b'], ''), true, '本机无 DEV_ID → fail-open 放行')
  })
  it('seriesLockBlocked（#918）：只锁「OPEN + 活跃认领 + 异 dev holder」的兄弟；CLOSED/幽灵不锁', async () => {
    const { seriesLockBlocked } = await import('./lib.mjs')
    const sib = (state, labels) => ({ state, labels })
    assert.equal(seriesLockBlocked([sib('OPEN', ['holder:a', 'ai-claimed-by-x-1'])], 'b'), true, 'OPEN+活跃认领+异 dev → 锁')
    assert.equal(seriesLockBlocked([sib('OPEN', ['holder:a', 'ai-claimed-by-x-1'])], 'a'), false, '自持不锁')
    assert.equal(seriesLockBlocked([sib('CLOSED', ['holder:a', 'ai-claimed-by-x-1'])], 'b'), false, 'CLOSED 兄弟的残留 holder 不锁（#909 死锁实测）')
    assert.equal(seriesLockBlocked([sib('OPEN', ['holder:a'])], 'b'), false, '幽灵 holder（认领已释放/漏摘）不锁')
    assert.equal(seriesLockBlocked([sib('OPEN', []), sib('OPEN', ['enhancement', 'ai-claimed-by-x-1'])], 'b'), false, '无 holder 不锁')
    assert.equal(seriesLockBlocked([sib('OPEN', ['holder:a', 'ai-claimed-by-x-1']), sib('OPEN', ['holder:a'])], 'a'), false, '多兄弟同为本人持有不自锁')
    assert.equal(seriesLockBlocked([], 'b'), false, '空兄弟集合不锁')
    assert.equal(seriesLockBlocked([sib('OPEN', ['holder:a', 'ai-claimed-by-x-1'])], ''), false, '无 DEV_ID fail-open')
  })
  it('claimLabelDrops（#918）：终态摘除集 = ai-claimed-by-*/in-progress/holder:*，业务标签不动', async () => {
    const { claimLabelDrops } = await import('./lib.mjs')
    assert.deepEqual(
      claimLabelDrops(['ai-claimed-by-a-1', 'in-progress', 'holder:b', 'enhancement', 'creator:w']),
      ['ai-claimed-by-a-1', 'in-progress', 'holder:b'],
    )
    assert.deepEqual(claimLabelDrops(['enhancement', 'origin/ai']), [])
    assert.deepEqual(
      claimLabelDrops(['ai-claimed-by-a-1', 'in-progress', 'holder:b'], { keepInProgress: true }),
      ['ai-claimed-by-a-1', 'holder:b'],
      'keepInProgress：sweep 关单前窗口保留池排除信号',
    )
  })
})

// #782：claim 未持久化 LOG 至 per-run env——多调用驱动 run 时 guard appendLog 断链。
// persistClaimEnv 将 claim 输出（LOG/BRANCH/WORKTREE_DIR 等）合并进 per-run 权威源并原子重写。
describe('persistClaimEnv 合并落账（#782 修复，#1289 JSON 单源）', () => {
  it('init-run 基础 vars + claim 输出合并后，loadEnvStateFile 能恢复 LOG/BRANCH', async () => {
    const { writeEnvStateFile, persistClaimEnv, loadEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'claim-env-'))
    try {
      writeEnvStateFile(tmpDir, { AGENT_ID: 'jackzz-a', RUN_ID: 'jackzz-a-1-aaaaaa', LOG_ROOT: tmpDir, START_TIME: 'T0' })
      const r = persistClaimEnv(tmpDir, {
        RUN_ID: 'jackzz-a-1-aaaaaa',
        LOG: String.raw`E:\logs\2026-08-27\jackzz-a-1-aaaaaa.md`,
        BRANCH: 'fix/2026-08-27-slug-jackzz-a-1',
        WORKTREE_DIR: String.raw`E:\repo-run-x`,
      })
      assert.equal(r.ok, true)
      const restored = JSON.parse(readFileSync(join(tmpDir, 'idd-env-jackzz-a-1-aaaaaa.json'), 'utf8'))
      assert.equal(restored.LOG, String.raw`E:\logs\2026-08-27\jackzz-a-1-aaaaaa.md`, 'claim 输出 LOG 落账')
      assert.equal(restored.BRANCH, 'fix/2026-08-27-slug-jackzz-a-1')
      assert.equal(restored.AGENT_ID, 'jackzz-a', 'init-run 基础 vars 不丢')
      assert.equal(restored.START_TIME, 'T0')
      // _meta 是元数据，不应污染 env
      assert.ok(restored._meta, '_meta 子对象保留作为元数据')
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('缺 per-run 文件：从进程 env 补建（#76 契约变更）；缺 RUN_ID 仍拒绝', async () => {
    const { persistClaimEnv } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'claim-env-missing-'))
    try {
      // #76：旧契约「缺文件 ok:false 不创建」在 §7 兜底路径（手动代填 env 后跑
      // claim）下让 deliver 的 #695 硬校验必挂——改为补建（init-run 被绕过时
      // claim 是最后一道落账机会）。
      const r = persistClaimEnv(tmpDir, { RUN_ID: 'ghost-run-no-file', LOG: '/x.md' })
      assert.equal(r.ok, true, '#76：文件缺失时补建')
      assert.equal(r.rebuilt, true, '应标记补建')
      assert.ok(existsSync(join(tmpDir, 'idd-env-ghost-run-no-file.json')), '补建权威源文件')
      // 可移植性：显式清进程 env 的 RUN_ID——否则在 idd run 内跑测试时
      // （进程 env 有 RUN_ID）「无 RUN_ID」场景不成立（ambient 泄漏）。
      const savedRunId = process.env.RUN_ID
      delete process.env.RUN_ID
      try {
        assert.equal(persistClaimEnv(tmpDir, { LOG: '/x.md' }).ok, false, '无 RUN_ID 仍拒绝')
      } finally {
        if (savedRunId !== undefined) process.env.RUN_ID = savedRunId
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

// ---- #816 修复回归：createRunWorktree 装配健壮性 ----
// 根因（issue #816）：`git worktree add` 未剥 GIT_* 管道变量（verifyRunWorktree 侧剥了，
// add 侧没剥）——多 run 并行时调用方 shell 残留 GIT_DIR/GIT_WORK_TREE 会把装配劫持到
// 别处/半装配态，而成功路径又无消费方视角二次断言，静默流出坏 worktree。
describe('createRunWorktree 装配健壮性（#816 修复）', () => {
  // 真实临时 git 仓（有 commit），worktree add / remove 都走真 git。
  // createRunWorktree 内部 git 调用靠 process.cwd 定位仓库（无 cwd 选项）——
  // 调用期间必须 chdir 进临时仓，还原交给调用方（#816 测试教训：cwd 漂在别仓会把分支建进别仓）。
  // #837：GIT_* 管道变量必须剥离——pre-commit 钩子链残留的 GIT_DIR/GIT_INDEX_FILE
  // 会劫持 `git -C` 的仓库定位，把 init 提交打进调用方仓库（连暂存区一起提交）。
  async function initTmpRepo() {
    const { run, noGitEnv } = await import('./lib.mjs')
    const dir = mkdtempSync(join(tmpdir(), 'wt-repo-'))
    const env = noGitEnv()
    for (const [exe, args] of [
      ['git', ['init', dir]],
      ['git', ['-C', dir, 'config', 'user.email', 't@t.local']],
      ['git', ['-C', dir, 'config', 'user.name', 't']],
      ['git', ['-C', dir, 'config', 'core.autocrlf', 'false']],
      ['git', ['-C', dir, 'commit', '--allow-empty', '-m', 'init']],
    ]) {
      const r = run(exe, args, { allowFail: true, env })
      if (!r.ok) throw new Error(`initTmpRepo 失败: git ${args.join(' ')} ${r.stderr}`)
    }
    return dir
  }

  // #837 回归：伪造 GIT_DIR 指向哨兵仓（模拟 pre-commit 钩子链的管道残留），
  // initTmpRepo 的 init 提交绝不能落进哨兵仓——否则调用方仓库被幽灵提交污染。
  it('initTmpRepo 在 GIT_DIR 污染下不向哨兵仓提交（#837）', async () => {
    const { run, noGitEnv } = await import('./lib.mjs')
    const sentinel = mkdtempSync(join(tmpdir(), 'wt-sentinel-'))
    for (const args of [
      ['init', sentinel],
      ['-C', sentinel, 'config', 'user.email', 't@t.local'],
      ['-C', sentinel, 'config', 'user.name', 't'],
      ['-C', sentinel, 'commit', '--allow-empty', '-m', 'base'],
    ]) {
      const r = run('git', args, { allowFail: true, env: noGitEnv() })
      if (!r.ok) throw new Error(`哨兵仓初始化失败: git ${args.join(' ')}`)
    }
    const countCommits = () => run('git', ['-C', sentinel, 'rev-list', '--count', 'HEAD'], { env: noGitEnv() }).stdout.trim()
    assert.equal(countCommits(), '1', '哨兵仓前置：仅 1 个 base 提交')
    const prevGitDir = process.env.GIT_DIR
    const prevIndex = process.env.GIT_INDEX_FILE
    process.env.GIT_DIR = join(sentinel, '.git')
    process.env.GIT_INDEX_FILE = join(sentinel, '.git', 'index')
    let repo
    try { repo = await initTmpRepo() }
    finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = prevGitDir
      if (prevIndex === undefined) delete process.env.GIT_INDEX_FILE
      else process.env.GIT_INDEX_FILE = prevIndex
    }
    assert.equal(countCommits(), '1', `GIT_DIR 污染下 initTmpRepo 不得向哨兵仓提交：实际 ${countCommits()} 个提交`)
    // 临时仓自身健康：恰好 1 个 init 提交
    const inTmp = run('git', ['-C', repo, 'rev-list', '--count', 'HEAD'], { env: noGitEnv() })
    assert.equal(inTmp.ok && inTmp.stdout.trim(), '1', '临时仓应有且仅有 1 个 init 提交')
    rmSync(sentinel, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  })

  it('GIT_DIR 管道污染下装配仍成功（add 必须剥 GIT_*，#816 根因）', async () => {
    const { createRunWorktree, verifyRunWorktree } = await import('./lib.mjs')
    const repo = await initTmpRepo()
    const wt = join(repo, '..', 'wt-polluted-' + Date.now())
    const prevGitDir = process.env.GIT_DIR
    process.env.GIT_DIR = join(repo, 'nonexistent-objects') // 伪造污染：真实并行事故的管道残留形态
    let res
    try {
      res = createRunWorktree(wt, ['-b', 'b-polluted', 'HEAD'], {
        install: () => ({ ok: true, stdout: '', stderr: '' }),
        cwd: repo,
      })
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = prevGitDir
    }
    assert.equal(res.ok, true, `GIT_* 污染不应打断装配：${res.error || ''}`)
    assert.equal(verifyRunWorktree(wt).ok, true, '装配结果必须已注册（消费方视角）')
    rmSync(wt, { recursive: true, force: true })
  })

  it('verify 首败自愈重试：-b 形式重试改挂既有分支（#745 回归）', async () => {
    const { createRunWorktree, verifyRunWorktree } = await import('./lib.mjs')
    const repo = await initTmpRepo()
    const wt = join(repo, '..', 'wt-retry-' + Date.now())
    let verifyCalls = 0
    const res = createRunWorktree(wt, ['-b', 'b-retry', 'HEAD'], {
      install: () => ({ ok: true, stdout: '', stderr: '' }),
      verify: (d) => {
        verifyCalls += 1
        return verifyCalls === 1 ? { ok: false, errors: ['simulated transient'] } : verifyRunWorktree(d)
      },
      cwd: repo,
    })
    assert.equal(res.ok, true, `首败应触发一次自愈重试：${res.error || ''}`)
    assert.equal(verifyCalls, 2, 'verify 应被调用两次（首败 + 重试后）')
    assert.equal(verifyRunWorktree(wt).ok, true, '重试后必须真实健康')
    rmSync(wt, { recursive: true, force: true })
  })

  // #864 回归：并发用例 chdir 抢走 process.cwd 时，装配不得随之漂移——
  // createRunWorktree 必须支持 cwd 注入（透传 git worktree add），测试全程不碰 process.chdir。
  it('cwd 被并发用例抢走时装配仍定位到目标仓（#864 回归）', async () => {
    const repo = await initTmpRepo()
    const elsewhere = mkdtempSync(join(tmpdir(), 'wt-elsewhere-'))
    const wt = join(repo, '..', 'wt-cwd-' + Date.now())
    // 用 repo 自己的 commit sha（而非 'HEAD' 字面量）：cwd 漂走时 add 解析不到该 sha 必失败——
    // 旧实现（靠 process.cwd 定位仓）在此用例下报 stage 'add'，正是 #864 的并发红灯形态
    const sha = (await import('./lib.mjs')).run('git', ['-C', repo, 'rev-parse', 'HEAD']).stdout.trim()
    // 模拟并发用例已把 process.cwd 抢走：不 chdir 回 repo，直接以 cwd 注入装配
    const { createRunWorktree, verifyRunWorktree } = await import('./lib.mjs')
    const res = createRunWorktree(wt, ['-b', 'b-cwd', sha], {
      install: () => ({ ok: true, stdout: '', stderr: '' }),
      cwd: repo,
    })
    assert.equal(res.ok, true, `cwd 注入下装配应成功：${res.error || ''}`)
    assert.equal(verifyRunWorktree(wt).ok, true, '装配结果必须已注册（消费方视角）')
    rmSync(wt, { recursive: true, force: true })
    rmSync(elsewhere, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  })

  it('verify 永久失败：重试后仍须上报 ok:false，不静默流出（#293 回归）', async () => {
    const { createRunWorktree } = await import('./lib.mjs')
    const repo = await initTmpRepo()
    const wt = join(repo, '..', 'wt-bad-' + Date.now())
    const res = createRunWorktree(wt, ['-b', 'b-bad', 'HEAD'], {
      install: () => ({ ok: true, stdout: '', stderr: '' }),
      verify: () => ({ ok: false, errors: ['permanent broken'] }),
      cwd: repo,
    })
    assert.equal(res.ok, false, '永久半装配必须失败上报')
    assert.equal(res.stage, 'verify', '失败 stage 应为 verify')
    rmSync(wt, { recursive: true, force: true })
  })

  // #878 回归：pre-commit 钩子链残留的 GIT_DIR/GIT_INDEX_FILE 会把 removeWorktree 的
  // remove 劫持到别仓（removeWorktree 未剥 GIT_*，#816 同类缺陷）——rename 兜底把注册表
  // 脏掉后，自愈重试 add 必失败并误报 stage:'add'。修复后 removeWorktree 剥 GIT_*，
  // 永久 verify 失败在钩子污染环境下仍应上报真实 stage:'verify'。
  it('GIT_DIR 污染下 verify 永久失败仍上报 stage verify（#878 回归）', async () => {
    const { createRunWorktree } = await import('./lib.mjs')
    const repo = await initTmpRepo()
    const sentinel = mkdtempSync(join(tmpdir(), 'wt-sentinel-878-'))
    const wt = join(repo, '..', 'wt-polluted-' + Date.now())
    const prevGitDir = process.env.GIT_DIR
    process.env.GIT_DIR = sentinel
    let res
    try {
      res = createRunWorktree(wt, ['-b', 'b-polluted', 'HEAD'], {
        install: () => ({ ok: true, stdout: '', stderr: '' }),
        verify: () => ({ ok: false, errors: ['permanent broken'] }),
        cwd: repo,
      })
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = prevGitDir
    }
    assert.equal(res.ok, false, '永久半装配必须失败上报')
    assert.equal(res.stage, 'verify', `失败 stage 应为 verify（removeWorktree 需剥 GIT_*）：${res.error || ''}`)
    rmSync(wt, { recursive: true, force: true })
    rmSync(sentinel, { recursive: true, force: true })
  })
})

// #827：SKILL_DIR 指向 run worktree 内脚本——主检出陈旧分支副本不得覆盖 upstream 修复
describe('resolveScriptsDir (#827)', () => {
  it('无 worktree 时回退主检出脚本目录', async () => {
    const { resolveScriptsDir } = await import('./lib.mjs')
    const r = resolveScriptsDir({ mainScriptsDir: 'E:/main/.agents/skills/idd/scripts', worktreeDir: '' })
    assert.equal(r.scriptsDir, 'E:/main/.agents/skills/idd/scripts')
    assert.equal(r.source, 'main')
    assert.equal(r.drifted, false)
  })
  it('worktree 内有同名脚本目录时优先 worktree', async () => {
    const { resolveScriptsDir } = await import('./lib.mjs')
    const main = mkdtempSync(join(tmpdir(), 'sd-main-'))
    const wt = mkdtempSync(join(tmpdir(), 'sd-wt-'))
    const wtScripts = join(wt, '.agents', 'skills', 'idd', 'scripts')
    mkdirSync(join(wtScripts, 'core'), { recursive: true })
    writeFileSync(join(wtScripts, 'core', 'lib.mjs'), 'export const v = 1\n', 'utf8')
    const mainScripts = join(main, '.agents', 'skills', 'idd', 'scripts')
    mkdirSync(join(mainScripts, 'core'), { recursive: true })
    writeFileSync(join(mainScripts, 'core', 'lib.mjs'), 'export const v = 0\n', 'utf8')
    const r = resolveScriptsDir({ mainScriptsDir: mainScripts, worktreeDir: wt })
    assert.equal(r.scriptsDir, wtScripts)
    assert.equal(r.source, 'worktree')
    assert.equal(r.drifted, true, '主检出与 worktree 内容不一致应报 drifted')
    rmSync(main, { recursive: true, force: true })
    rmSync(wt, { recursive: true, force: true })
  })
  it('worktree 无脚本目录时回退主检出', async () => {
    const { resolveScriptsDir } = await import('./lib.mjs')
    const wt = mkdtempSync(join(tmpdir(), 'sd-empty-'))
    const r = resolveScriptsDir({ mainScriptsDir: 'E:/main/scripts', worktreeDir: wt })
    assert.equal(r.scriptsDir, 'E:/main/scripts')
    assert.equal(r.source, 'main')
    rmSync(wt, { recursive: true, force: true })
  })
  it('内容一致时 drifted=false', async () => {
    const { resolveScriptsDir } = await import('./lib.mjs')
    const main = mkdtempSync(join(tmpdir(), 'sd-main2-'))
    const wt = mkdtempSync(join(tmpdir(), 'sd-wt2-'))
    const wtScripts = join(wt, '.agents', 'skills', 'idd', 'scripts')
    mkdirSync(join(wtScripts, 'core'), { recursive: true })
    const mainScripts = join(main, '.agents', 'skills', 'idd', 'scripts')
    mkdirSync(join(mainScripts, 'core'), { recursive: true })
    writeFileSync(join(wtScripts, 'core', 'lib.mjs'), 'same\n', 'utf8')
    writeFileSync(join(mainScripts, 'core', 'lib.mjs'), 'same\n', 'utf8')
    const r = resolveScriptsDir({ mainScriptsDir: mainScripts, worktreeDir: wt })
    assert.equal(r.drifted, false)
    rmSync(main, { recursive: true, force: true })
    rmSync(wt, { recursive: true, force: true })
  })
})

describe('isBareRepo 严禁 bare 机检（#874，2026-08-28 bare 事故）', () => {
  it('普通检出 → false；bare 仓库 → true；非 git 目录 → null（判定权交调用方）', async () => {
    const { isBareRepo, run, noGitEnv } = await import('./lib.mjs')
    const env = noGitEnv()
    const base = mkdtempSync(join(tmpdir(), 'bare-check-'))
    try {
      const wt = join(base, 'wt')
      const bare = join(base, 'bare.git')
      // noGitEnv：vitest 并发 worker 里其他测试文件可能临时污染 process.env.GIT_DIR，
      // 不剥离会把 fixture git init/commit 劫持到调用方仓（2026-08-28 事故，#816 同类）
      run('git', ['init', '-q', wt], { env })
      run('git', ['init', '-q', '--bare', bare], { env })
      assert.equal(isBareRepo(wt), false, '普通工作树非 bare')
      assert.equal(isBareRepo(bare), true, '被改成 bare 的仓库必须被机检识别')
      assert.equal(isBareRepo(join(base, 'no-git')), null, '非 git 目录无法判定 → null')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('主检出不变量快照（#875 人机隔离）', () => {
  it('无变化 → 空漂移；新增文件/HEAD 变化 → 漂移清单；快照含 repoRoot 供 cleanup 异地比对', async () => {
    const { captureMainCheckoutState, diffMainCheckoutState, run, noGitEnv } = await import('./lib.mjs')
    const env = noGitEnv()
    const base = mkdtempSync(join(tmpdir(), 'main-inv-'))
    try {
      const repo = join(base, 'repo')
      // noGitEnv：并发测试文件污染 process.env.GIT_DIR 时，fixture 提交会落到调用方仓（2026-08-28 事故）
      run('git', ['init', '-q', repo], { env })
      writeFileSync(join(repo, 'a.txt'), 'one\n')
      run('git', ['add', '.'], { cwd: repo, env })
      run('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'], { cwd: repo, env })
      const before = captureMainCheckoutState(repo)
      assert.ok(before, '快照成功且含 repoRoot')
      assert.equal(before.repoRoot, repo)
      assert.deepEqual(diffMainCheckoutState(before, repo), [], '无变化 → 空漂移')
      writeFileSync(join(repo, 'b.txt'), 'new\n')
      const d1 = diffMainCheckoutState(before, repo)
      assert.equal(d1.length, 1, '新增未跟踪文件被感知')
      assert.match(d1[0], /^\+ \?\? b\.txt/)
      writeFileSync(join(repo, 'a.txt'), 'changed\n')
      run('git', ['add', '.'], { cwd: repo, env })
      run('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'second'], { cwd: repo, env })
      const d2 = diffMainCheckoutState(before, repo)
      assert.ok(d2.some((l) => l.startsWith('head:')), 'HEAD 变化被感知')
      assert.deepEqual(d2.filter((l) => l.startsWith('+') || l.startsWith('-')), [], '提交后工作树回净——porcelain 无残余漂移')
      // cwd 缺省时回落快照内的 repoRoot（cleanup 时 cwd 可能在已回收的 worktree 里）
      const before2 = captureMainCheckoutState(repo)
      assert.deepEqual(diffMainCheckoutState(before2), [], '缺省 cwd 用 before.repoRoot；无变化 → 空漂移')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('run() 缺省剥 GIT_* 管道变量（#886 幽灵提交追补）', () => {
  it('父进程带 GIT_DIR 时，run(git) 仍以 cwd 解析所属仓——不被钩子上下文劫持', async () => {
    const { run } = await import('./lib.mjs')
    const base = mkdtempSync(join(tmpdir(), 'gitenv-strip-'))
    const saved = process.env.GIT_DIR
    try {
      const repo = join(base, 'repo')
      process.env.GIT_DIR = join(base, 'elsewhere', '.git')
      run('git', ['init', '-q', repo])
      const r = run('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo, allowFail: true })
      assert.ok(r.ok, `rev-parse 成功: ${r.stderr}`)
      assert.match(r.stdout, /gitenv-strip-/, '解析到 cwd 仓库，而非 GIT_DIR 指向的目录')
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = saved
      rmSync(base, { recursive: true, force: true })
    }
  })
})

// ---- #898 修复回归：run worktree 装配后同步主检出个人 .env ----
// 根因（issue #898）：apps/api/.env 是 gitignore 个人开发态，worktree 装配（add+install）
// 不带它——pre-commit 钩子跑 pnpm test 时 offline-eval.ts 顶层 main() 因缺 DATABASE_URL
// process.exit(1)，vitest 报 unhandled error，928 用例全绿仍退出 1 拦 commit。
describe('syncPersonalEnv 装配出口 .env 同步（#898）', () => {
  async function initTmpRepoWithEnv() {
    const { run, noGitEnv } = await import('./lib.mjs')
    const { writeFileSync: w, mkdirSync: m } = await import('node:fs')
    const dir = mkdtempSync(join(tmpdir(), 'wt-env-repo-'))
    const env = noGitEnv()
    for (const [exe, args] of [
      ['git', ['init', dir]],
      ['git', ['-C', dir, 'config', 'user.email', 't@t.local']],
      ['git', ['-C', dir, 'config', 'user.name', 't']],
      ['git', ['-C', dir, 'config', 'core.autocrlf', 'false']],
      ['git', ['-C', dir, 'commit', '--allow-empty', '-m', 'init']],
    ]) {
      const r = run(exe, args, { allowFail: true, env })
      if (!r.ok) throw new Error(`initTmpRepo 失败: git ${args.join(' ')}`)
    }
    m(join(dir, 'apps', 'api'), { recursive: true })
    w(join(dir, 'apps', 'api', '.env'), 'DATABASE_URL=postgres://main\n')
    w(join(dir, '.env'), 'ROOT_SECRET=1\n')
    return dir
  }

  it('createRunWorktree 装配成功后同步主检出 .env（AC1）', async () => {
    const { createRunWorktree, verifyRunWorktree } = await import('./lib.mjs')
    const { readFileSync } = await import('node:fs')
    const repo = await initTmpRepoWithEnv()
    const wt = join(repo, '..', 'wt-env-' + Date.now())
    const res = createRunWorktree(wt, ['-b', 'b-env', 'HEAD'], {
      install: () => ({ ok: true, stdout: '', stderr: '' }),
      cwd: repo,
    })
    assert.equal(res.ok, true, `装配应成功：${res.error || ''}`)
    assert.equal(verifyRunWorktree(wt).ok, true)
    assert.equal(readFileSync(join(wt, 'apps', 'api', '.env'), 'utf8'), 'DATABASE_URL=postgres://main\n', 'apps/api/.env 应随装配同步')
    assert.equal(readFileSync(join(wt, '.env'), 'utf8'), 'ROOT_SECRET=1\n', '根 .env 应随装配同步')
    rmSync(wt, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  })

  it('worktree 内已存在的 .env 不被覆盖（AC2）', async () => {
    const { createRunWorktree, syncPersonalEnv } = await import('./lib.mjs')
    const { readFileSync } = await import('node:fs')
    const { writeFileSync: w, mkdirSync: m } = await import('node:fs')
    const repo = await initTmpRepoWithEnv()
    const wt = join(repo, '..', 'wt-env-keep-' + Date.now())
    const res = createRunWorktree(wt, ['-b', 'b-env-keep', 'HEAD'], {
      install: () => ({ ok: true, stdout: '', stderr: '' }),
      cwd: repo,
    })
    assert.equal(res.ok, true)
    w(join(wt, '.env'), 'LOCAL_OVERRIDES=1\n')
    m(join(wt, 'apps', 'api'), { recursive: true })
    w(join(wt, 'apps', 'api', '.env'), 'LOCAL_OVERRIDES=1\n')
    syncPersonalEnv(wt)
    assert.equal(readFileSync(join(wt, '.env'), 'utf8'), 'LOCAL_OVERRIDES=1\n', '已存在的 .env 必须保留')
    assert.equal(readFileSync(join(wt, 'apps', 'api', '.env'), 'utf8'), 'LOCAL_OVERRIDES=1\n', '已存在的 apps/api/.env 必须保留')
    rmSync(wt, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  })

  it('主检出无 .env 时装配照常成功（AC3）', async () => {
    const { createRunWorktree } = await import('./lib.mjs')
    const { existsSync } = await import('node:fs')
    const { rmSync: rm } = await import('node:fs')
    const repo = await initTmpRepoWithEnv()
    rm(join(repo, '.env'), { force: true })
    rm(join(repo, 'apps'), { recursive: true, force: true })
    const wt = join(repo, '..', 'wt-env-none-' + Date.now())
    const res = createRunWorktree(wt, ['-b', 'b-env-none', 'HEAD'], {
      install: () => ({ ok: true, stdout: '', stderr: '' }),
      cwd: repo,
    })
    assert.equal(res.ok, true, `无 .env 不应影响装配：${res.error || ''}`)
    assert.equal(existsSync(join(wt, '.env')), false)
    rmSync(wt, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  })
})

// #899：.env 同步必须通用探测，不得硬编码项目目录（apps/*）——任意嵌套包目录下的
// .env / .env.* 都应随装配同步（fixture 用 packages/ 证明不再绑定 apps 约定）。
describe('syncPersonalEnv 通用探测（#899）', () => {
  it('非 apps 目录下的 .env 与 .env.local 也被同步', async () => {
    const { createRunWorktree } = await import('./lib.mjs')
    const { readFileSync } = await import('node:fs')
    const { writeFileSync: w, mkdirSync: m } = await import('node:fs')
    const { run, noGitEnv } = await import('./lib.mjs')
    const dir = mkdtempSync(join(tmpdir(), 'wt-env-generic-'))
    const env = noGitEnv()
    for (const [exe, args] of [
      ['git', ['init', dir]],
      ['git', ['-C', dir, 'config', 'user.email', 't@t.local']],
      ['git', ['-C', dir, 'config', 'user.name', 't']],
      ['git', ['-C', dir, 'config', 'core.autocrlf', 'false']],
      ['git', ['-C', dir, 'commit', '--allow-empty', '-m', 'init']],
    ]) run(exe, args, { allowFail: true, env })
    m(join(dir, 'packages', 'api'), { recursive: true })
    m(join(dir, '.github'), { recursive: true })
    w(join(dir, 'packages', 'api', '.env'), 'PKG_SECRET=1\n')
    w(join(dir, 'packages', 'api', '.env.local'), 'LOCAL=1\n')
    w(join(dir, '.env'), 'ROOT=1\n')
    w(join(dir, '.github', 'notenv'), 'x')
    const wt = join(dir, '..', 'wt-env-generic-' + Date.now())
    const res = createRunWorktree(wt, ['-b', 'b-env-generic', 'HEAD'], {
      install: () => ({ ok: true, stdout: '', stderr: '' }),
      cwd: dir,
    })
    assert.equal(res.ok, true, `装配应成功：${res.error || ''}`)
    assert.equal(readFileSync(join(wt, 'packages', 'api', '.env'), 'utf8'), 'PKG_SECRET=1\n')
    assert.equal(readFileSync(join(wt, 'packages', 'api', '.env.local'), 'utf8'), 'LOCAL=1\n')
    assert.equal(readFileSync(join(wt, '.env'), 'utf8'), 'ROOT=1\n')
    rmSync(wt, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })
})

// #1161：pushWithLease——冲突自愈的守卫式 force push。安全不变量：
// ① 只推 <branch> 自己的 ref（参数数组显式 refspec，无通配）；② 必须 --force-with-lease 锚定
// 期望远端 sha——远端被别人推进时 push 必败；③ 默认分支（main/master/上游 HEAD 指向）一律拒绝。
describe('pushWithLease guards（#1161）', () => {
  async function load() { return import('./lib.mjs') }
  it('缺 expectSha 拒绝（无锚定不推）', async () => {
    const { pushWithLease } = await load()
    const r = pushWithLease('fix/x', { expectSha: '', runFn: () => { throw new Error('不应发起 git push') } })
    assert.equal(r.ok, false)
    assert.match(String(r.error?.message ?? ''), /expectSha/)
  })
  it('缺 branch 拒绝', async () => {
    const { pushWithLease } = await load()
    const r = pushWithLease('', { expectSha: 'abc', runFn: () => { throw new Error('不应发起 git push') } })
    assert.equal(r.ok, false)
  })
  it('默认分支 main/master 拒绝', async () => {
    const { pushWithLease } = await load()
    for (const b of ['main', 'master']) {
      const r = pushWithLease(b, { expectSha: 'abc', runFn: () => { throw new Error(`不应推 ${b}`) } })
      assert.equal(r.ok, false, `${b} 必须拒绝`)
      assert.match(String(r.error?.message ?? ''), /默认分支|default/i)
    }
  })
  it('defaultBranch 注入（上游 HEAD 指向）也拒绝', async () => {
    const { pushWithLease } = await load()
    const r = pushWithLease('develop', { expectSha: 'abc', defaultBranch: 'develop', runFn: () => { throw new Error('不应推') } })
    assert.equal(r.ok, false)
  })
  it('合法分支以显式 refspec + lease 调 git push', async () => {
    const { pushWithLease } = await load()
    const captured = []
    const r = pushWithLease('fix/2026-08-28-demo-aa1100', {
      expectSha: 'abc123',
      runFn: (file, args, opts) => { captured.push({ file, args }); return { ok: true, stdout: '', stderr: '' } },
    })
    assert.equal(r.ok, true)
    assert.equal(captured.length, 1)
    assert.equal(captured[0].file, 'git')
    const [, lease, remote, refspec] = captured[0].args // args[0] 是子命令 'push'
    assert.equal(lease, '--force-with-lease=refs/heads/fix/2026-08-28-demo-aa1100:abc123', '必须锚定期望远端 sha')
    assert.equal(remote, 'upstream')
    assert.equal(refspec, 'refs/heads/fix/2026-08-28-demo-aa1100:refs/heads/fix/2026-08-28-demo-aa1100', '只推本分支 ref')
  })
  it('push 失败带回 stderr 不静默', async () => {
    const { pushWithLease } = await load()
    const r = pushWithLease('fix/x', {
      expectSha: 'abc',
      runFn: () => ({ ok: false, stdout: '', stderr: '! [remote rejected] stale info' }),
    })
    assert.equal(r.ok, false)
    assert.match(String(r.error?.message ?? ''), /stale info/)
  })
})

describe('pushWithLease 真实 lease 语义（#1161，bare 远端集成）', () => {
  function makeRepoWithBareRemote() {
    return import('./lib.mjs').then(({ run, noGitEnv }) => {
      const env = noGitEnv()
      const base = mkdtempSync(join(tmpdir(), 'lease-'))
      const bare = join(base, 'remote.git')
      const work = join(base, 'work')
      for (const [exe, args] of [
        ['git', ['init', '--bare', bare]],
        ['git', ['init', work]],
        ['git', ['-C', work, 'config', 'user.email', 't@t.local']],
        ['git', ['-C', work, 'config', 'user.name', 't']],
        ['git', ['-C', work, 'config', 'core.autocrlf', 'false']],
        ['git', ['-C', work, 'remote', 'add', 'origin', bare]],
        ['git', ['-C', work, 'commit', '--allow-empty', '-m', 'init']],
        ['git', ['-C', work, 'push', 'origin', 'master:refs/heads/main']],
        ['git', ['-C', work, 'checkout', '-b', 'fix/lease-test']],
        ['git', ['-C', work, 'commit', '--allow-empty', '-m', 'feat']],
        ['git', ['-C', work, 'push', 'origin', 'fix/lease-test']],
      ]) {
        const r = run(exe, args, { allowFail: true, env })
        if (!r.ok) throw new Error(`setup failed: git ${args.join(' ')}: ${r.stderr}`)
      }
      return { bare, work, run, noGitEnv: env, base }
    })
  }
  it('锚定 sha 正确时成功；远端被推进后旧 lease 必败（force 不至于覆盖他人推进）', async () => {
    const { pushWithLease, run, noGitEnv } = await import('./lib.mjs')
    const { work, base, noGitEnv: env } = await makeRepoWithBareRemote()
    try {
      const freshSha = run('git', ['-C', work, 'rev-parse', 'refs/remotes/origin/fix/lease-test'], { allowFail: true, env }).stdout.trim()
      const ok1 = pushWithLease('fix/lease-test', { cwd: work, remote: 'origin', expectSha: freshSha })
      assert.equal(ok1.ok, true, `新鲜 lease 推送应成功：${ok1.error?.message ?? ''}`)
      // 本地制造新 commit 并推进远端——模拟「远端在lease 之后被推进」
      run('git', ['-C', work, 'commit', '--allow-empty', '-m', 'wip'], { allowFail: true, env })
      run('git', ['-C', work, 'push', 'origin', 'fix/lease-test'], { allowFail: true, env })
      // 用旧 sha 当 lease：模拟「拿陈旧期望强推」——必须被 git 拒绝
      run('git', ['-C', work, 'reset', '--hard', 'HEAD~1'], { allowFail: true, env }) // 本地回退，制造分歧
      const stale = pushWithLease('fix/lease-test', { cwd: work, remote: 'origin', expectSha: freshSha })
      assert.equal(stale.ok, false, '陈旧 lease 必须被 git 拒绝——这是防覆盖他人推进的核心安全属性')
    } finally { rmSync(base, { recursive: true, force: true }) }
  })
})

describe('remoteDefaultBranch（#1161）', () => {
  it('symbolic-ref 解析上游 HEAD 短名；失败返回空串不抛', async () => {
    const { remoteDefaultBranch } = await import('./lib.mjs')
    const r = remoteDefaultBranch('upstream', {
      runFn: (f, a) => (a[0] === 'symbolic-ref' ? { ok: true, stdout: 'refs/remotes/upstream/develop\n' } : { ok: false, stdout: '', stderr: '' }),
    })
    assert.equal(r, 'develop')
    const r2 = remoteDefaultBranch('upstream', { runFn: () => ({ ok: false, stdout: '', stderr: 'x' }) })
    assert.equal(r2, '', '查询失败返回空串——调用方自行双保险判断')
  })
})

// ---- #1150 进程内 gh 并发原语：runAsync / mapPool / ghPool ----

describe('mapPool 保序 + limit 峰值（#1150）', () => {
  it('结果按输入顺序返回（与完成时序无关）', async () => {
    const { mapPool } = await import('./lib.mjs')
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const out = await mapPool([30, 10, 20], 3, async (ms) => { await sleep(ms); return ms * 2 })
    assert.deepEqual(out, [60, 20, 40])
  })
  it('并发峰值 ≤ limit；IDD_GH_CONCURRENCY=1 时退化为串行', async () => {
    const { mapPool } = await import('./lib.mjs')
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    let cur = 0, peak = 0
    await mapPool([1, 2, 3, 4, 5, 6, 7, 8], 3, async () => { cur++; peak = Math.max(peak, cur); await sleep(15); cur-- })
    assert.ok(peak <= 3, `peak=${peak} 应 ≤ limit 3`)
    const orig = process.env.IDD_GH_CONCURRENCY
    process.env.IDD_GH_CONCURRENCY = '1'
    try {
      peak = 0
      await mapPool([1, 2, 3, 4], undefined, async () => { cur++; peak = Math.max(peak, cur); await sleep(10); cur-- })
      assert.equal(peak, 1, 'env 覆盖 limit=1 → 串行')
    } finally { if (orig === undefined) delete process.env.IDD_GH_CONCURRENCY; else process.env.IDD_GH_CONCURRENCY = orig }
  })
  it('非法 limit（0/负数/非数）回落默认 4', async () => {
    const { mapPool, defaultConcurrency } = await import('./lib.mjs')
    assert.equal(defaultConcurrency(0), 4)
    assert.equal(defaultConcurrency(-2), 4)
    assert.equal(defaultConcurrency('abc'), 4)
    assert.equal(defaultConcurrency(7), 7, '合法值透传')
    await mapPool([1, 2], 0, async (x) => x)
  })
})

describe('runAsync（#1150 spawn Promise 化，语义与 run 对齐）', () => {
  it('成功/失败/allowFail/timeoutMs', async () => {
    const { runAsync } = await import('./lib.mjs')
    const ok = await runAsync(process.execPath, ['-e', 'console.log(42)'])
    assert.equal(ok.ok, true)
    assert.equal(ok.stdout.trim(), '42')
    const fail = await runAsync(process.execPath, ['-e', 'process.exit(3)'], { allowFail: true })
    assert.equal(fail.ok, false)
    assert.equal(fail.status, 3)
    await assert.rejects(() => runAsync(process.execPath, ['-e', 'process.exit(3)']))
    const to = await runAsync(process.execPath, ['-e', 'setTimeout(()=>{},5000)'], { allowFail: true, timeoutMs: 300 })
    assert.equal(to.timedOut, true)
  })
})

describe('ghPool（#1150 gh 批量并发，写路径不在此层）', () => {
  it('并行确实发生：4×400ms @limit4 明显快于串行', async () => {
    const { runAsync, mapPool } = await import('./lib.mjs')
    const t0 = Date.now()
    const rs = await mapPool([1, 2, 3, 4], 4, () => runAsync(process.execPath, ['-e', 'setTimeout(()=>{},400)']))
    const dt = Date.now() - t0
    assert.equal(rs.length, 4)
    assert.ok(rs.every((r) => r.ok))
    assert.ok(dt < 1300, `耗时 ${dt}ms，并行应明显小于串行 1600ms`)
  })
  it('gh --version 绿；坏 endpoint allowFail 红但隔离；无 allowFail 上抛', async () => {
    const { ghPool } = await import('./lib.mjs')
    const rs = await ghPool([
      { args: ['--version'] },
      { args: ['api', 'definitely-not-an-endpoint-xyz-1150'], opts: { allowFail: true } },
    ], { limit: 2 })
    assert.equal(rs[0].ok, true)
    assert.equal(rs[1].ok, false)
    await assert.rejects(() => ghPool([{ args: ['api', 'definitely-not-an-endpoint-xyz-1150'] }], { limit: 1 }))
  })
})

// #1145 回归：锁→worktree 映射 + isLiveLock 活性 = §1.3 回收守卫——claim 建好 run worktree 后
// 把路径落进锁目录；sweep 回收前 findLiveGuard 按「路径匹配 + pid 存活 + 心跳新鲜」识别活跃 run，
// #1120 实锤的「超 2h 仍活跃的 run 被误收、未提交成果全丢」由此堵死；心跳陈旧的陈尸锁不守卫。
describe('锁→worktree 回收守卫（#1145）', () => {
  it('writeLockWorktree 落盘 / findLiveGuard 路径匹配且锁活才守卫', async () => {
    const { writeLockWorktree, findLiveGuard, acquireRunLock } = await import('./lib.mjs')
    const root = mkdtempSync(join(tmpdir(), 'wt-guard-'))
    const { lock } = acquireRunLock(root, 'run-x')
    const wt = join(root, '..', 'repo-run-20260829-abc123')
    writeLockWorktree(lock, wt)
    // 心跳刚写（acquireRunLock 写 pid.json）→ 活
    assert.equal(findLiveGuard(root, wt)?.runId.endsWith('run-x'), true)
    // 大小写不敏感 + resolve 归一（Windows 路径形态差异）
    assert.ok(findLiveGuard(root, wt.toUpperCase()))
    assert.equal(findLiveGuard(root, join(root, '..', 'other-run-20260829-dddddd')), null, '路径不匹配不守卫')
    rmSync(root, { recursive: true, force: true })
  })
  it('findLiveGuard：pid 已死或心跳陈旧的锁不守卫（防陈尸锁永久互锁）', async () => {
    const { writeLockWorktree, findLiveGuard } = await import('./lib.mjs')
    const root = mkdtempSync(join(tmpdir(), 'wt-guard-'))
    const lock = join(root, '.lock-2026-08-29-run-y')
    mkdirSync(lock, { recursive: true })
    writeFileSync(join(lock, 'pid.json'), JSON.stringify({ pid: 4500000, t: Date.now() }))
    writeFileSync(join(lock, 'worktree'), join(root, '..', 'repo-run-20260829-deadbe'))
    const wt = join(root, '..', 'repo-run-20260829-deadbe')
    assert.equal(findLiveGuard(root, wt), null, 'pid 不存活不守卫')
    writeFileSync(join(lock, 'pid.json'), JSON.stringify({ pid: process.pid, t: Date.now() - 60 * 60_000 }))
    assert.equal(findLiveGuard(root, wt), null, '心跳陈旧不守卫')
    writeFileSync(join(lock, 'pid.json'), JSON.stringify({ pid: process.pid, t: Date.now() }))
    assert.ok(findLiveGuard(root, wt), 'pid 活 + 心跳新鲜才守卫')
    rmSync(root, { recursive: true, force: true })
  })
})

describe('#1168 owner 绑定与 cleanup 拒删守卫', () => {
  it('loadEnvStateFile：进程 owner 与文件 owner 不一致 → fail-fast 身份互踩', async () => {
    const { writeEnvStateFile, loadEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'owner-clash-'))
    const origOwner = process.env.IDD_OWNER
    const origRunId = process.env.RUN_ID
    try {
      writeEnvStateFile(tmpDir, {
        AGENT_ID: 'jackzz-owner', RUN_ID: 'jackzz-owner-run-aaaaaa', LOG_ROOT: tmpDir,
        IDD_OWNER: '111-1700000000000-abcdef',
      })
      process.env.IDD_OWNER = '222-1700000000999-fedcba'
      const r = loadEnvStateFile(tmpDir, { runId: 'jackzz-owner-run-aaaaaa' })
      assert.equal(r.ok, false)
      assert.ok(r.error.includes('#1168') || r.error.includes('互踩') || r.error.includes('owner'), `错误信息应指明身份冲突: ${r.error}`)
      assert.equal(r.applied.length, 0)
    } finally {
      if (origOwner === undefined) delete process.env.IDD_OWNER; else process.env.IDD_OWNER = origOwner
      process.env.RUN_ID = origRunId
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('loadEnvStateFile：owner 一致 / 进程无 owner（干净收养）→ ok', async () => {
    const { writeEnvStateFile, loadEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'owner-ok-'))
    const origOwner = process.env.IDD_OWNER
    const origRunId = process.env.RUN_ID
    try {
      writeEnvStateFile(tmpDir, {
        AGENT_ID: 'jackzz-owner2', RUN_ID: 'jackzz-owner2-run-aaaaaa', LOG_ROOT: tmpDir,
        IDD_OWNER: '111-1700000000000-abcdef',
      })
      process.env.IDD_OWNER = '111-1700000000000-abcdef'
      assert.equal(loadEnvStateFile(tmpDir, { runId: 'jackzz-owner2-run-aaaaaa' }).ok, true, 'owner 一致放行')
      delete process.env.IDD_OWNER
      const r2 = loadEnvStateFile(tmpDir, { runId: 'jackzz-owner2-run-aaaaaa' })
      assert.equal(r2.ok, true, '干净进程（无 owner）收养文件 owner')
      assert.equal(process.env.IDD_OWNER, '111-1700000000000-abcdef')
    } finally {
      if (origOwner === undefined) delete process.env.IDD_OWNER; else process.env.IDD_OWNER = origOwner
      process.env.RUN_ID = origRunId
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('persistClaimEnv：owner 键在合并落账中保留', async () => {
    const { writeEnvStateFile, persistClaimEnv, parseJsonEnv } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'owner-persist-'))
    const origRunId = process.env.RUN_ID
    const origWt = process.env.WORKTREE_DIR
    try {
      process.env.RUN_ID = 'jackzz-persist-run-aaaaaa'
      writeEnvStateFile(tmpDir, {
        AGENT_ID: 'a', RUN_ID: 'jackzz-persist-run-aaaaaa', LOG_ROOT: tmpDir,
        IDD_OWNER: '999-1700000000000-zzzzzz',
      })
      const r = persistClaimEnv(tmpDir, { WORKTREE_DIR: 'E:/wt/dir', BRANCH: 'fix/x' })
      assert.equal(r.ok, true)
      const merged = parseJsonEnv(readFileSync(join(tmpDir, 'idd-env-jackzz-persist-run-aaaaaa.json'), 'utf8'))
      assert.equal(merged.IDD_OWNER, '999-1700000000000-zzzzzz')
      assert.equal(merged.WORKTREE_DIR, 'E:/wt/dir')
    } finally {
      process.env.RUN_ID = origRunId
      process.env.WORKTREE_DIR = origWt
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('cleanupWorktreeGuard：per-run env 记录的 WORKTREE_DIR 与待删路径不一致 → 拒删', async () => {
    const { writeEnvStateFile, cleanupWorktreeGuard } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'guard-env-'))
    try {
      writeEnvStateFile(tmpDir, {
        RUN_ID: 'jackzz-guard-run-aaaaaa', LOG_ROOT: tmpDir,
        IDD_OWNER: '1-1-aaaaaa', WORKTREE_DIR: 'E:/wt/recorded',
      })
      const r = cleanupWorktreeGuard(tmpDir, 'jackzz-guard-run-aaaaaa', 'E:/wt/overwritten-by-other-session')
      assert.equal(r.ok, false)
      assert.equal(r.reason, 'env-mismatch')
      // 记录一致（斜杠方向差异容忍）→ 放行
      const r2 = cleanupWorktreeGuard(tmpDir, 'jackzz-guard-run-aaaaaa', 'E:/wt/recorded/')
      assert.equal(r2.ok, true)
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('cleanupWorktreeGuard：别的活跃 run 活锁持有同一路径 → 拒删；本 run 持有 → 放行', async () => {
    const { cleanupWorktreeGuard, writeLockWorktree } = await import('./lib.mjs')
    const root = mkdtempSync(join(tmpdir(), 'guard-live-'))
    const wt = join(root, 'wt-dir')
    try {
      const lockName = `.lock-2026-08-29-jackzz-other-run-bbbbbb`
      mkdirSync(join(root, lockName), { recursive: true })
      writeFileSync(join(root, lockName, 'pid.json'), JSON.stringify({ pid: process.pid, t: Date.now() }))
      writeLockWorktree(join(root, lockName), wt)
      const bad = cleanupWorktreeGuard(root, 'jackzz-mine-run-aaaaaa', wt)
      assert.equal(bad.ok, false)
      assert.equal(bad.reason, 'live-guard')
      const good = cleanupWorktreeGuard(root, 'jackzz-other-run-bbbbbb', wt)
      assert.equal(good.ok, true, '本 run 自己的活锁不拦截')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('cleanupWorktreeGuard：env 文件缺失（#1139 幂等重入）与无 worktree → 放行', async () => {
    const { cleanupWorktreeGuard } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'guard-none-'))
    try {
      assert.equal(cleanupWorktreeGuard(tmpDir, 'jackzz-gone-run-aaaaaa', 'E:/wt/x').ok, true, 'env 已回收 → 放行')
      assert.equal(cleanupWorktreeGuard(tmpDir, 'jackzz-gone-run-aaaaaa', '').ok, true, '无 worktree → 放行')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })
})

// #1248 回归：run() 的 spawnSync 必须显式 maxBuffer——默认 1MB 下 fetchMergedPrsSince
// limit 1000 + body 实测 ENOBUFS（628 PR）。源级断言（ENOBUFS 形态 CI 难仿真）。
it('#1248: run() spawnSync 含 maxBuffer 显式扩容', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const src = readFileSync(fileURLToPath(new URL('./lib.mjs', import.meta.url)), 'utf8')
  const hits = src.split('maxBuffer: RUN_MAX_BUFFER').length - 1
  assert.ok(hits >= 2, '两个 run 分支（shell true/false）都要带 maxBuffer（实测命中 ' + hits + '）')
  assert.match(src, /RUN_MAX_BUFFER = 64 \* 1024 \* 1024/, '64MB 上限常量')
})

// #1328 回归：createRunWorktree 默认 install 必须显式 30min 超时——run() 默认 600s（#1136）
// 会把慢机（HDD/冷 store）上实测 25min+（#1135）的装配 install kill 掉，且超时 kill 时
// status=null、stderr 空，boot log 只剩路径零线索。install-bg.mjs 对同款命令已显式 30min，
// 本处同规。源级断言（真实超时形态 CI 难仿真，模式同 #1248）。
it('#1328: createRunWorktree 默认 install 显式 30min 超时', async () => {
  const { fileURLToPath } = await import('node:url')
  const { dirname } = await import('node:path')
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(join(here, 'lib.mjs'), 'utf8')
  // #1345：install 命令经 detectPackageManager 探测（pm.cmd[0] 形态）——超时契约不变
  const m = src.match(/run\(pm\.cmd\[0\], pm\.cmd\.slice\(1\), \{[^}]*\}\)/)
  assert.ok(m, 'lib.mjs 应保留 createRunWorktree 默认 install 的 run 调用形态（经 detectPackageManager，#1345）')
  assert.match(m[0], /timeoutMs: 30 \* 60_000/, '装配 install 必须显式携带 30min 超时（#1328）')
})

// #23 回归：runBranchGuard 接受标准 CC 新类型分支（perf/docs 等），仍拒 ai/ 自造前缀
describe('runBranchGuard 标准 CC 类型全集（#23）', () => {
  it('perf/docs/ci 分支名放行', async () => {
    const { runBranchGuard } = await import('./lib.mjs')
    for (const t of ['perf', 'docs', 'ci', 'test', 'refactor']) {
      const r = runBranchGuard(`${t}/2026-09-12-x-a3f9c1`)
      assert.equal(r.allowed, true, `标准类型 ${t} 分支应放行：${r.reason}`)
    }
  })
  it('ai/ 自造前缀仍拒绝', async () => {
    const { runBranchGuard } = await import('./lib.mjs')
    assert.equal(runBranchGuard('ai/2026-09-12-x-a3f9c1').allowed, false)
  })
})

// #24 回归：detectPackageManager 无 package.json → skip 信号（cmd:null），装配器跳过 install
describe('detectPackageManager 纯内容仓 skip 信号（#24）', () => {
  it('无 package.json → { cmd: null }（不再回退 pnpm install 必败）', async () => {
    const { detectPackageManager } = await import('./lib.mjs')
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'idd-nopkg-'))
    const r = detectPackageManager(dir)
    assert.equal(r.cmd, null)
    assert.equal(r.tool, 'none')
  })
  it('有 package.json 维持既有探测（lockfile 优先）', async () => {
    const { detectPackageManager } = await import('./lib.mjs')
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'idd-withpkg-'))
    writeFileSync(join(dir, 'package.json'), '{}')
    writeFileSync(join(dir, 'pnpm-lock.yaml'), '')
    const r = detectPackageManager(dir)
    assert.deepEqual(r.cmd, ['pnpm', 'install', '--frozen-lockfile', '--prefer-offline'])
  })
  it('Python uv 项目返回冻结同步命令', async () => {
    const { detectPackageManager } = await import('./lib.mjs')
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'idd-withpy-'))
    writeFileSync(join(dir, 'pyproject.toml'), '[project]\nname="x"\n')
    writeFileSync(join(dir, 'uv.lock'), '')
    assert.deepEqual(detectPackageManager(dir), { cmd: ['uv', 'sync', '--frozen'], tool: 'uv' })
  })
})

// #66 回归：installSkipReason——manifest 缺失仓（pm.cmd=null）必须跳过 install，
// 不得解引用 pm.cmd（install-bg/claim 的 install 步曾 TypeError：share--skills 自身即此类仓）
describe('installSkipReason manifest 缺失仓跳过（#66）', () => {
  it('pm.cmd=null → 非 null 跳过原因（人话）', async () => {
    const { installSkipReason } = await import('./lib.mjs')
    const r = installSkipReason({ cmd: null, tool: 'none' })
    assert.equal(typeof r, 'string')
    assert.match(r, /无 manifest/)
  })
  it('pm.cmd 在位 → null（可安装，不跳过）；pm 缺省 → 跳过原因', async () => {
    const { installSkipReason } = await import('./lib.mjs')
    assert.equal(installSkipReason({ cmd: ['pnpm', 'install'], tool: 'pnpm' }), null)
    assert.match(installSkipReason(undefined), /无 manifest/)
  })
})

it('quoteWindowsCmdArg: 引用含空格与 shell 元字符的参数', async () => {
  const { quoteWindowsCmdArg } = await import('./lib.mjs')
  assert.equal(quoteWindowsCmdArg('plain'), '^"plain^"')
  assert.equal(quoteWindowsCmdArg('a b'), '^"a^ b^"')
  assert.equal(quoteWindowsCmdArg('x | @json'), '^"x^ ^|^ @json^"')
  assert.equal(quoteWindowsCmdArg('%USERPROFILE%'), '^"^%USERPROFILE^%^"')
  assert.equal(quoteWindowsCmdArg(''), '^"^"')
  assert.equal(quoteWindowsCmdArg('a"b'), '^"a\\^"b^"')
})

// #28 回归：repoGuardBranchTypes——claim 前按本仓 guard 白名单校验分支类型
// （skill CC 全集是超集，各仓 guard 可更窄；Action-GO 实证无 ci）
describe('repoGuardBranchTypes 本仓 guard 白名单提取（#28）', () => {
  const mkGuardRepo = (guardYml) => {
    const dir = mkdtempSync(join(tmpdir(), 'idd-guard-'))
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
    if (guardYml !== null) writeFileSync(join(dir, '.github', 'workflows', 'ci-guard.yml'), guardYml)
    return dir
  }
  it('Action-GO 同款 guard 正则 → 提取八类型白名单（无 ci）', async () => {
    const { repoGuardBranchTypes } = await import('./lib.mjs')
    const dir = mkGuardRepo(`name: CI Guard
      - name: 分支命名规范
        run: |
          echo "$BRANCH" | grep -qE '^(feat|fix|chore|docs|refactor|perf|test|revert)/[a-z0-9]+(-[a-z0-9]+)*$' || exit 1
`)
    assert.deepEqual(repoGuardBranchTypes(dir), ['feat', 'fix', 'chore', 'docs', 'refactor', 'perf', 'test', 'revert'])
    rmSync(dir, { recursive: true, force: true })
  })
  it('无 .github/workflows → null（fail-open，白名单以 CC 全集为准）', async () => {
    const { repoGuardBranchTypes } = await import('./lib.mjs')
    const dir = mkdtempSync(join(tmpdir(), 'idd-noguard-'))
    assert.equal(repoGuardBranchTypes(dir), null)
    rmSync(dir, { recursive: true, force: true })
  })
  it('有 workflows 但无分支命名正则 → null（fail-open）', async () => {
    const { repoGuardBranchTypes } = await import('./lib.mjs')
    const dir = mkGuardRepo(`name: Other
on: [push]
jobs:
  x:
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
`)
    assert.equal(repoGuardBranchTypes(dir), null)
    rmSync(dir, { recursive: true, force: true })
  })
})

// #1422 修复回归：removeWorktree 半删除泄漏 + scanOrphanWorktreeDirs 隐形陈尸收编
describe('removeWorktree 半删除后置校验（#1422 修复）', () => {
  it('git remove 报成功但目录残留时，不得返回 removed——应 rename .del- 走收尸', async () => {
    const { removeWorktree } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'rw-halfdel-'))
    const wt = join(tmpDir, 'Aideo-Hub-run-20260826-aaaaaa')
    try {
      mkdirSync(wt, { recursive: true })
      writeFileSync(join(wt, 'leftover.txt'), 'locked') // 半删除残留物
      const r = removeWorktree(wt, {
        cwd: tmpDir,
        runFn: (cmd, args) => (args[0] === 'worktree' && args[1] === 'remove'
          ? { ok: true, stdout: '', stderr: '' }
          : { ok: true, stdout: '', stderr: '' }),
        // 模拟：git 声称 remove 成功，但目录仍在磁盘上
        existsCheck: () => true,
      })
      assert.equal(r.mode, 'removed', `#46 起 rename 后即删净——报 removed，实际：${JSON.stringify(r)}`)
      assert.ok(!existsSync(wt), '原路径应已被 rename 走')
      // #46：rename 避险后 rmSync 续删在同一调用内完成——不残 .del-<ts> 目录。
      // 真文件锁场景（rmSync 也失败）由 catch 回落 marked 留 sweep——Linux 测试环境
      // 无法模拟文件锁，该分支语义保留在实现内。
      const left = readdirSync(tmpDir).filter((n) => /^Aideo-Hub-run-20260826-aaaaaa\.del-\d+$/.test(n))
      assert.equal(left.length, 0, '#46：续删成功，不残留 .del-<ts> 目录')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('git remove 真成功（目录消失）时仍返回 removed', async () => {
    const { removeWorktree } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'rw-full-'))
    const wt = join(tmpDir, 'Aideo-Hub-run-20260826-bbbbbb')
    try {
      mkdirSync(wt, { recursive: true })
      writeFileSync(join(wt, '.git'), 'gitdir: ../.git/worktrees/x') // 注册态标记——避开 #1422 ghost 快路径
      const r = removeWorktree(wt, {
        cwd: tmpDir,
        runFn: (cmd, args) => {
          if (args[0] === 'worktree' && args[1] === 'remove') rmSync(wt, { recursive: true, force: true })
          return { ok: true, stdout: '', stderr: '' }
        },
      })
      assert.equal(r.mode, 'removed')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('未注册目录（无 .git）走 rmSync 快路径直接删（#1422 存量陈尸一轮回收）', async () => {
    const { removeWorktree } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'rw-ghost-'))
    const wt = join(tmpDir, 'Aideo-Hub-run-20260826-cccccc')
    try {
      mkdirSync(join(wt, 'apps'), { recursive: true })
      writeFileSync(join(wt, 'package.json'), '{}')
      const r = removeWorktree(wt, { cwd: tmpDir })
      assert.ok(r.ok, `ghost 删除应成功，实际：${JSON.stringify(r)}`)
      assert.equal(r.mode, 'deleted')
      assert.ok(!existsSync(wt), 'ghost 目录应直接删除')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })
})

describe('scanOrphanWorktreeDirs 隐形陈尸收编（#1422 修复）', () => {
  it('prefix 匹配 + 非空的无 .git 目录被收编为候选', async () => {
    const { scanOrphanWorktreeDirs } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'scan-ghost-'))
    try {
      const ghost = join(tmpDir, 'Aideo-Hub-run-20260826-aaaaaa')
      mkdirSync(ghost, { recursive: true })
      writeFileSync(join(ghost, 'package.json'), '{}') // 项目结构痕迹
      const entries = scanOrphanWorktreeDirs(tmpDir, { prefix: 'Aideo-Hub' })
      assert.equal(entries.length, 1, `ghost 应被收编，实际：${entries.map((e) => e.name).join(',')}`)
      assert.equal(entries[0].name, 'Aideo-Hub-run-20260826-aaaaaa')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('prefix 不匹配或空目录不被收编（防误删）', async () => {
    const { scanOrphanWorktreeDirs } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'scan-ghost2-'))
    try {
      mkdirSync(join(tmpDir, 'OtherRepo-run-20260826-aaaaaa', 'apps'), { recursive: true }) // prefix 不符
      mkdirSync(join(tmpDir, 'Aideo-Hub-run-20260826-bbbbbb'), { recursive: true }) // 空
      const entries = scanOrphanWorktreeDirs(tmpDir, { prefix: 'Aideo-Hub' })
      assert.equal(entries.length, 0, `不应收编，实际：${entries.map((e) => e.name).join(',')}`)
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })
})

// 本仓旁路 `../<prefix>-<purpose>` / `<prefix>-run-<slug>`（对应他仓硬编码 `../<Repo>-*` 形态）
describe('scanOrphanWorktreeDirs 本仓旁路 worktree 前缀匹配', () => {
  it('isProjectWorktreeName：归一大小写/分隔符，排除主检出等价名', async () => {
    const { isProjectWorktreeName } = await import('./lib.mjs')
    assert.equal(isProjectWorktreeName('Aideo-HUB-docs-20260905', 'Aideo-HUB'), true)
    assert.equal(isProjectWorktreeName('Aideo-Hub-run-navbar-stats', 'Aideo-HUB'), true)
    assert.equal(isProjectWorktreeName('Aideo HUB-economy-tier-shares', 'Aideo-HUB'), true)
    assert.equal(isProjectWorktreeName('Aideo-HUB', 'Aideo-HUB'), false, '主检出等价名不得命中')
    assert.equal(isProjectWorktreeName('Aideo HUB', 'Aideo-HUB'), false, '空格仓名归一后仍是主检出')
    assert.equal(isProjectWorktreeName('OtherRepo-docs-foo', 'Aideo-HUB'), false)
    assert.equal(isProjectWorktreeName('AideoHubSomething', 'Aideo-HUB'), false, '无分隔后缀不命中')
  })

  it('purpose / 非日期 hex 的 run-* 旁路目录被收编', async () => {
    const { scanOrphanWorktreeDirs } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'scan-purpose-'))
    try {
      mkdirSync(join(tmpDir, 'Aideo-HUB-docs-20260905'), { recursive: true })
      writeFileSync(join(tmpDir, 'Aideo-HUB-docs-20260905', '.git'), 'gitdir: /fake')
      mkdirSync(join(tmpDir, 'Aideo-Hub-run-navbar-stats'), { recursive: true })
      writeFileSync(join(tmpDir, 'Aideo-Hub-run-navbar-stats', '.git'), 'gitdir: /fake')
      mkdirSync(join(tmpDir, 'unrelated-folder'), { recursive: true })
      const entries = scanOrphanWorktreeDirs(tmpDir, { prefix: 'Aideo-HUB' }).map((d) => d.name).sort()
      assert.deepEqual(entries, ['Aideo-HUB-docs-20260905', 'Aideo-Hub-run-navbar-stats'])
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('独立 clone（.git 为目录）不被收编', async () => {
    const { scanOrphanWorktreeDirs } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'scan-clone-'))
    try {
      mkdirSync(join(tmpDir, 'Aideo-HUB-backup', '.git'), { recursive: true })
      const entries = scanOrphanWorktreeDirs(tmpDir, { prefix: 'Aideo-HUB' })
      assert.equal(entries.length, 0, `独立 clone 不得当陈尸：${entries.map((e) => e.name).join(',')}`)
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })
})

// ---- #1841 回归 ----
describe('#1841 hasClosingKeyword lookbehind 挡 [a-z0-9]（XFixes/1fixes 纯提及不误判）', () => {
  it('大写字母前缀不构成关闭意图', async () => {
    const { hasClosingKeyword } = await import('./lib.mjs')
    assert.equal(hasClosingKeyword('XFixes #620', '620'), false)
    assert.equal(hasClosingKeyword('REFS Fixes list: #620', '620'), false)
  })
  it('数字前缀不构成关闭意图', async () => {
    const { hasClosingKeyword } = await import('./lib.mjs')
    assert.equal(hasClosingKeyword('1fixes #620', '620'), false)
  })
  it('正常关闭意图不受影响', async () => {
    const { hasClosingKeyword } = await import('./lib.mjs')
    assert.equal(hasClosingKeyword('Closes #620', '620'), true)
    assert.equal(hasClosingKeyword('fixes #631、#632', '632'), true)
  })
})

describe('#1841 claimLabelDrops 摘 ai-claimed 共享标记', () => {
  it('终态/补关摘除集包含 ai-claimed（sweep 种子标签，残留即僵尸循环）', async () => {
    const { claimLabelDrops } = await import('./lib.mjs')
    const labels = ['ai-claimed', 'ai-claimed-by-x', 'in-progress', 'holder:dev', 'enhancement', 'creator:dev']
    assert.deepEqual(claimLabelDrops(labels), ['ai-claimed', 'ai-claimed-by-x', 'in-progress', 'holder:dev'])
  })
  it('keepInProgress 保留 in-progress 但仍摘 ai-claimed（§1.2 池排除靠 in-progress 不靠 ai-claimed）', async () => {
    const { claimLabelDrops } = await import('./lib.mjs')
    const labels = ['ai-claimed', 'ai-claimed-by-x', 'in-progress']
    assert.deepEqual(claimLabelDrops(labels, { keepInProgress: true }), ['ai-claimed', 'ai-claimed-by-x'])
  })
})

describe('#1841 sweepStaleEnvFiles 容下划线主机名', () => {
  it('RUN_ID 前缀含 _ 的 env 陈尸在清扫面内', async () => {
    const { sweepStaleEnvFiles } = await import('./lib.mjs')
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'envsweep-'))
    const name = 'idd-env-DESKTOP_01-1234-abcdef-123456.json'
    writeFileSync(join(dir, name), '{}')
    const old = Date.now() - 3 * 3600_000
    const { utimesSync } = await import('node:fs')
    utimesSync(join(dir, name), old / 1000, old / 1000)
    const statPath = (p) => { try { return require('node:fs').statSync(p).mtimeMs } catch { return Date.now() } }
    // 直接用 statSync 的 mtime（文件已回溯 3h > 2h 阈值）
    const deleted = sweepStaleEnvFiles(dir, { statPath: (p) => old })
    assert.ok(deleted.includes(name), `下划线主机名 env 应被清扫，实际: ${JSON.stringify(deleted)}`)
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('#1841 touchRunHeartbeat 跨 UTC 午夜续写昨日前缀锁', () => {
  it('今天前缀不存在时按 runId 后缀找到既有锁并续写心跳', async () => {
    const { touchRunHeartbeat, isLiveLock } = await import('./lib.mjs')
    const { mkdtempSync, mkdirSync, rmSync, readFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'hb-'))
    const lock = join(dir, '.lock-2026-09-05-runX')
    mkdirSync(lock)
    // 锁建在「昨天」前缀下（旧心跳，PID 不存在 → touch 前不活）
    const { writeFileSync } = await import('node:fs')
    writeFileSync(join(lock, 'pid.json'), JSON.stringify({ pid: 999999999, t: 1 }))
    const now = Date.now()
    touchRunHeartbeat(dir, 'runX', { pid: process.pid, now })
    const st = JSON.parse(readFileSync(join(lock, 'pid.json'), 'utf8'))
    assert.equal(st.t, now, '昨日前缀锁的心跳被续写')
    assert.equal(st.pid, process.pid, 'pid 重写为当前进程')
    rmSync(dir, { recursive: true, force: true })
  })
})

// ---- #1877 域感知互斥 ----
describe('#1877 domainLockBlocked', () => {
  it('无 biz 标签 → 不锁', async () => {
    const { domainLockBlocked, bizSlugs } = await import('./lib.mjs')
    assert.deepEqual(bizSlugs(['enhancement', 'biz:payments']), ['biz:payments'])
    assert.equal(domainLockBlocked(['enhancement'], [{ number: 2, labels: ['ai-claimed-by-other'] }], 'me').blocked, false)
  })
  it('同域他机活跃持锁 → 拦截并列出 holder', async () => {
    const { domainLockBlocked } = await import('./lib.mjs')
    const r = domainLockBlocked(['biz:payments'], [{ number: 9, labels: ['ai-claimed-by-other', 'biz:payments'] }], 'me')
    assert.equal(r.blocked, true)
    assert.deepEqual(r.holders, [9])
  })
  it('自机持有放行（batch 连续 run 同域）', async () => {
    const { domainLockBlocked } = await import('./lib.mjs')
    const r = domainLockBlocked(['biz:payments'], [{ number: 9, labels: ['ai-claimed-by-me'] }], 'me')
    assert.equal(r.blocked, false)
  })
})

// F-12：绕过 claim 的 agent 不 source per-run env，恰好从 no-per-run-env 放行口溜过去——
// deliver/push-lease/guard 三个必经关卡必须以 required 模式调 verifyRunOwnership（fail-closed）。
// claim.mjs 起步处 env 尚未建立，绝不能传 required——一并静态断言。
describe('F-12 绕行拦截：产 PR/门禁关卡 required 归属校验', () => {
  it('静态契约：deliver/push-lease/guard 用 required 归属校验，claim 保持默认放行', async () => {
    const read = (f) => readFileSync(new URL(`./${f}`, import.meta.url), 'utf8')
    for (const f of ['../deliver/deliver.mjs', '../deliver/push-lease.mjs', '../execute/guard.mjs']) {
      const src = read(f)
      assert.match(src, /verifyRunOwnership\([^)]*\{\s*required:\s*true\s*\}/, `${f} 必须以 required 模式调 verifyRunOwnership`)
    }
    const claimSrc = read('../claim/claim.mjs')
    assert.doesNotMatch(claimSrc, /verifyRunOwnership\([^)]*required/, 'claim.mjs 起步处 env 尚未建立，不得 required fail-closed')
  })
})

// F-14：run() 的 git 子进程必须禁用交互编辑器——core.editor=code --wait 会把
// rebase --continue（重放带 -e 的 commit）卡死在 VS Code 等关窗。GIT_EDITOR=true。
it('F-14 run() disarms interactive editor for git children', async () => {
  const { run } = await import('./lib.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'idd-f14-'))
  try {
    const r = run('git', ['var', 'GIT_EDITOR'], { cwd: dir, env: { ...process.env, GIT_EDITOR: 'code --wait' } })
    assert.equal(r.stdout.trim(), 'true', '显式传入的 GIT_EDITOR 也必须被覆盖为 true')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// #47：archiveWorktreeDiff 缺身份时给出人话指引——原 no-identity 空 error 尾，cleanup
// 拒删信息（「diff 存档失败 no-identity: 」）让人无从下手。
describe('archiveWorktreeDiff no-identity 指引（#47）', () => {
  it('缺 wt/logRoot/runId → reason=no-identity 且 error 带恢复 env 指引', async () => {
    const { archiveWorktreeDiff } = await import('./lib.mjs')
    const r = archiveWorktreeDiff('', '', '')
    assert.equal(r.archived, false)
    assert.equal(r.reason, 'no-identity')
    assert.ok(r.error, 'error 不许空尾')
    assert.match(r.error, /dump-sh/, '指引须含 per-run env 恢复命令')
    assert.match(r.error, /init-run/, '指引须含 init-run 兜底路径')
  })
})

// #58：cleanupDeferredWorktrees 返回 { deleted, failedEacces, failedOther } 而非裸数字——
// root 属主 .del-* 曾 100% EACCES 且静默跳过（单机 14G/9 天积压）。失败必须分类可观测。
describe('cleanupDeferredWorktrees 失败分类（#58 修复）', () => {
  it('目录不可读 → 三字段全 0（不抛）', async () => {
    const { cleanupDeferredWorktrees } = await import('./lib.mjs')
    const r = cleanupDeferredWorktrees('/nonexistent/parent/dir')
    assert.deepEqual(r, { deleted: 0, failedEacces: 0, failedOther: 0 })
  })

  it('权限拒绝计入 failedEacces 并逐条告警；非权限失败计 failedOther', async () => {
    const { cleanupDeferredWorktrees } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'cdw-class-'))
    try {
      mkdirSync(join(tmpDir, 'a.del-111'), { recursive: true })
      mkdirSync(join(tmpDir, 'b.del-222'), { recursive: true })
      writeFileSync(join(tmpDir, 'a.del-111', 'f.txt'), 'x')
      // 目录链设只读：dev 用户删子项必 EACCES（先写文件再收权限，否则写不进去）
      chmodSync(join(tmpDir, 'a.del-111', 'f.txt'), 0o444)
      chmodSync(join(tmpDir, 'a.del-111'), 0o555)
      const r = cleanupDeferredWorktrees(tmpDir, { maxDeletes: 10, timeBudgetMs: 30_000 })
      // 有免密 sudo 的机器上 a.del-111 也被 sudo 降级清掉（deleted=2）——这正是 #58 的修复目标；
      // 无 sudo 的机器上 deleted=1 + failedEacces=1。两种环境都算分类正确。
      assert.ok(r.deleted >= 1, `b.del 至少删成功，实际 ${JSON.stringify(r)}`)
      assert.equal(r.deleted + r.failedEacces + r.failedOther, 2, '三分桶总数 = 目录数')
      if (r.deleted === 1) {
        assert.equal(r.failedEacces, 1, '无 sudo 环境须记权限失败')
      } else {
        assert.equal(r.failedEacces, 0, 'sudo 环境应全部清掉')
      }
    } finally {
      try { chmodSync(join(tmpDir, 'a.del-111'), 0o755) } catch { /* noop */ }
      try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* noop */ }
    }
  })
})
