// #58：forceRemoveTree——rmSync 权限失败（EACCES/EPERM）时的跨平台降级链。
// 病灶：cleanupDeferredWorktrees / sweepOrphanWorktreeDirs 的 rmSync catch 是「静默跳过」，
// root 属主 .del-*（docker 以 root 建 venv）100% EACCES → 永久积压且运维不可见（单机实测 14G/9 天）。
import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('forceRemoveTree 权限降级链（#58 修复）', () => {
  it('目录不存在 → gone 幂等（不调 rmSync 也不报错）', async () => {
    const { forceRemoveTree } = await import('./lib.mjs')
    const r = forceRemoveTree('/nonexistent/path/for/force-remove-tree-test')
    assert.equal(r.ok, true)
    assert.equal(r.mode, 'gone')
  })

  it('自有目录（dev 属主）→ rmSync 直接成功，mode=removed', async () => {
    const { forceRemoveTree } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'frt-own-'))
    const target = join(tmpDir, 'sub')
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'f.txt'), 'x')
    const r = forceRemoveTree(target)
    assert.equal(r.ok, true)
    assert.equal(r.mode, 'removed')
    assert.equal(existsSync(target), false)
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('只读目录（0444 + 目录无 w 位）→ 降级链兜住，ok=true', async () => {
    const { forceRemoveTree } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'frt-ro-'))
    const target = join(tmpDir, 'sub')
    mkdirSync(target, { recursive: true })
    const f = join(target, 'f.txt')
    writeFileSync(f, 'x')
    chmodSync(f, 0o444)
    chmodSync(target, 0o555) // 目录本身无 w 位——rmSync 删子项必 EACCES
    const r = forceRemoveTree(target)
    // root 跑测试时 rmSync 直接成功（root 无视权限位）——两种 mode 都算降级链生效
    assert.equal(r.ok, true, `应成功，实际: ${JSON.stringify(r)}`)
    assert.ok(['removed', 'chmod'].includes(r.mode), `mode 须为 removed/chmod，实际: ${r.mode}`)
    assert.equal(existsSync(target), false)
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('POSIX：rmSync EACCES → chmod -R u+w 重试（有 sudo 时续降级）——真实降级链断言', async () => {
    const { forceRemoveTree, run } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'frt-seq-'))
    const target = join(tmpDir, 'sub')
    mkdirSync(join(target, 'nested'), { recursive: true })
    writeFileSync(join(target, 'nested', 'f.txt'), 'x')
    // 让 rmSync 必失败：目标目录链设只读（0555/0444）。父目录保持 0755——
    // unlink 权限取决于父目录（真实场景 .del-* 的父目录 /home/dev/work 必然可写），
    // 把父目录也设只读会让 chmod -R <target> 修不到真正阻塞点，测出的不是降级链缺陷。
    chmodSync(join(target, 'nested', 'f.txt'), 0o444)
    chmodSync(join(target, 'nested'), 0o555)
    chmodSync(target, 0o555)
    const calls = []
    // 真实 runFn：记录调用序列，同时真实执行（降级链才能生效）
    const runFn = (file, args, opts) => {
      calls.push([file, ...args])
      return run(file, args, opts)
    }
    const r = forceRemoveTree(target, { runFn })
    // chmod -R u+w 是 POSIX 第一级降级，必然能清掉「自有文件只读」场景——
    // 与机器有无 sudo 无关。无 sudo 的 CI runner 上到此为止即成功。
    assert.equal(r.ok, true, `降级链应最终成功，实际: ${JSON.stringify(r)}`)
    if (r.mode !== 'removed') {
      const chmodCall = calls.find((c) => c[0] === 'chmod')
      assert.ok(chmodCall, `应有 chmod 调用，实际序列: ${JSON.stringify(calls)}`)
      assert.deepEqual(chmodCall.slice(0, 2), ['chmod', '-R'], 'chmod 须递归')
      assert.ok(['chmod', 'sudo'].includes(r.mode), `mode 须为 chmod/sudo，实际: ${r.mode}`)
      if (r.mode === 'sudo') {
        const sudoCall = calls.find((c) => c[0] === 'sudo')
        assert.ok(sudoCall, `mode=sudo 须有 sudo 调用，实际序列: ${JSON.stringify(calls)}`)
        assert.equal(sudoCall[1], '-n', 'sudo 必须 -n 非交互（无 NOPASSWD 时立即失败不挂起）')
      }
    }
    assert.equal(existsSync(target), false)
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* noop */ }
  })

  it('root 属主目录（docker 以 root 建 venv 的实证形态）→ sudo -n 降级成功，mode=sudo', async () => {
    // 本机 dev 有免密 sudo 时验真实降级；无 sudo 环境跳过（不假绿）。
    const { forceRemoveTree, run } = await import('./lib.mjs')
    const sudoOk = run('sudo', ['-n', 'true'], { allowFail: true }).ok
    if (!sudoOk) {
      console.log('  (跳过：本机无免密 sudo，root 属主场景无法在测试内构造)')
      return
    }
    const tmpDir = mkdtempSync(join(tmpdir(), 'frt-root-'))
    try {
      chmodSync(tmpDir, 0o777) // 让 root 能在里面建目录
      const target = join(tmpDir, 'sub')
      mkdirSync(target, { recursive: true })
      writeFileSync(join(target, 'f.txt'), 'x')
      // 用 sudo 把 target 改成 root 属主——复现 .del-* 内 root venv 形态
      const chown = run('sudo', ['-n', 'chown', '-R', 'root:root', target], { allowFail: true })
      if (!chown.ok) { console.log('  (跳过：sudo chown 失败)'); return }
      // dev 用户 rmSync 必 EACCES
      const r = forceRemoveTree(target)
      assert.equal(r.ok, true, `sudo 降级应成功，实际: ${JSON.stringify(r)}`)
      assert.equal(r.mode, 'sudo', `须走 sudo 降级，实际 mode: ${r.mode}`)
      assert.equal(existsSync(target), false)
    } finally {
      try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* noop */ }
    }
  })

  it('降级全失败 → ok=false 且 error 带权限问题与目录名（不静默）', async () => {
    const { forceRemoveTree, resolveExeProbe } = await import('./lib.mjs')
    const hasSudo = resolveExeProbe('sudo')
    const tmpDir = mkdtempSync(join(tmpdir(), 'frt-fail-'))
    const target = join(tmpDir, 'sub')
    mkdirSync(join(target, 'nested'), { recursive: true })
    writeFileSync(join(target, 'nested', 'f.txt'), 'x')
    // 目标链只读 + 父目录可写（unlink 取决于父目录，见 POSIX 用例注释）
    chmodSync(join(target, 'nested', 'f.txt'), 0o444)
    chmodSync(join(target, 'nested'), 0o555)
    chmodSync(target, 0o555)
    // 注入 runFn：真实记录但不执行任何有效动作——chmod/sudo 都「成功」却不改文件系统。
    // 降级链重试 rmSync 仍失败（权限位没变）→ 走完全部降级 → ok=false。
    const calls = []
    const runFn = (file, args) => {
      calls.push([file, ...args])
      return { ok: true, stdout: '', stderr: '', status: 0, timedOut: false }
    }
    const r = forceRemoveTree(target, { runFn })
    if (r.mode === 'removed') {
      // 环境以 root 跑时 rmSync 无视权限位——降级链不被触发，跳过本断言
      try { chmodSync(tmpDir, 0o755) } catch { /* noop */ }
      try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* noop */ }
      return
    }
    assert.equal(r.ok, false)
    assert.ok(r.error, '失败必须带 error——禁止静默')
    assert.match(String(r.error.message), /EACCES|EPERM|permission|denied/i, `error 须指明权限问题，实际: ${r.error.message}`)
    assert.match(String(r.error.message), /sub/, 'error 须含目标目录名（让人能定位）')
    // chmod 是 POSIX 第一级降级，任何环境都应被尝试
    assert.ok(calls.some((c) => c[0] === 'chmod'), `应尝试 chmod，实际: ${JSON.stringify(calls)}`)
    // sudo 只在环境存在时尝试（CI runner 可能无 sudo 二进制）
    if (hasSudo) {
      assert.ok(calls.some((c) => c[0] === 'sudo' && c[1] === '-n'), `应尝试 sudo -n，实际: ${JSON.stringify(calls)}`)
    } else {
      assert.ok(!calls.some((c) => c[0] === 'sudo'), `无 sudo 环境不应尝试 sudo，实际: ${JSON.stringify(calls)}`)
    }
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* noop */ }
  })
})
