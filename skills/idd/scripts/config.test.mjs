import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { CONFIG_VERSION, detectComponents, loadConfig, parseCommand, saveConfig, validateConfig } from './config.mjs'

test('parseCommand: 支持引号与转义，生成参数数组', () => {
  assert.deepEqual(parseCommand('python -c "import sys"'), ['python', '-c', 'import sys'])
  assert.deepEqual(parseCommand("node -e 'console.log(123)'"), ['node', '-e', 'console.log(123)'])
  assert.deepEqual(parseCommand('"C:\\Program Files\\node.exe" --version'), ['C:\\Program Files\\node.exe', '--version'])
  assert.deepEqual(parseCommand(['pnpm', 'install', '--frozen-lockfile']), ['pnpm', 'install', '--frozen-lockfile'])
  assert.throws(() => parseCommand('python -c "unterminated'), /引号未闭合/)
})

test('detectComponents: 识别 Node/Python/Rust/Go 单栈项目', () => {
  const cases = [
    ['node', 'package.json', '{}', 'pnpm'],
    ['python', 'pyproject.toml', '[project]\nname="x"\n', 'python'],
    ['rust', 'Cargo.toml', '[package]\nname="x"\n', 'cargo'],
    ['go', 'go.mod', 'module x\n', 'go'],
  ]
  for (const [name, file, content, tool] of cases) {
    const dir = mkdtempSync(join(tmpdir(), `idd-config-${name}-`))
    try {
      writeFileSync(join(dir, file), content)
      if (name === 'python') writeFileSync(join(dir, 'uv.lock'), '')
      const components = detectComponents(dir)
      assert.equal(components.length, 1)
      assert.equal(components[0].tool, name === 'python' ? 'uv' : tool)
      assert.ok(components[0].install.length > 0)
      assert.ok(components[0].ready.length > 0)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
})

test('detectComponents: 无锁文件的 Node 项目不使用冻结安装参数', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-config-nolock-'))
  try {
    writeFileSync(join(dir, 'package.json'), '{}')
    const [component] = detectComponents(dir)
    assert.deepEqual(component.install, ['pnpm', 'install', '--prefer-offline'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('detectComponents: 多栈 monorepo 生成多个组件且剪枝 node_modules', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-config-multi-'))
  try {
    mkdirSync(join(dir, 'frontend'), { recursive: true })
    mkdirSync(join(dir, 'backend'), { recursive: true })
    mkdirSync(join(dir, 'node_modules', 'fake'), { recursive: true })
    writeFileSync(join(dir, 'frontend', 'package.json'), '{}')
    writeFileSync(join(dir, 'frontend', 'pnpm-lock.yaml'), '')
    writeFileSync(join(dir, 'backend', 'pyproject.toml'), '[project]\nname="x"\n')
    writeFileSync(join(dir, 'backend', 'uv.lock'), '')
    writeFileSync(join(dir, 'node_modules', 'fake', 'package.json'), '{}')
    const components = detectComponents(dir)
    assert.deepEqual(components.map((c) => c.path).sort(), ['backend', 'frontend'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('detectComponents: pip readiness 能发现 requirements 中未安装的包', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-config-pip-ready-'))
  try {
    writeFileSync(join(dir, 'requirements.txt'), 'idd-nonexistent-package-xyz==1.0.0\n')
    const [component] = detectComponents(dir)
    const result = spawnSync(component.ready[0], component.ready.slice(1), { cwd: dir, encoding: 'utf8' })
    assert.notEqual(result.status, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('detectComponents: pip readiness 尊重环境 markers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-config-pip-marker-'))
  try {
    writeFileSync(join(dir, 'requirements.txt'), 'idd-nonexistent-package-xyz; sys_platform == "never"\n')
    const [component] = detectComponents(dir)
    const result = spawnSync(component.ready[0], component.ready.slice(1), { cwd: dir, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('detectComponents: pip readiness 支持行内注释与续行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-config-pip-comment-'))
  try {
    writeFileSync(join(dir, 'requirements.txt'), 'idd-nonexistent-package-xyz \\\n  ; sys_platform == "never" # always false\n')
    const [component] = detectComponents(dir)
    const result = spawnSync(component.ready[0], component.ready.slice(1), { cwd: dir, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('detectComponents: pnpm workspace 只生成根组件，不重复安装成员包', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-config-ws-'))
  try {
    mkdirSync(join(dir, 'packages', 'a'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{}')
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    writeFileSync(join(dir, 'packages', 'a', 'package.json'), '{}')
    const components = detectComponents(dir)
    assert.equal(components.length, 1)
    assert.equal(components[0].path, '.')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('detectComponents: workspace 去重不漏掉非成员组件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-config-ws-mixed-'))
  try {
    mkdirSync(join(dir, 'packages', 'a'), { recursive: true })
    mkdirSync(join(dir, 'services', 'api'), { recursive: true })
    mkdirSync(join(dir, 'other'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{}')
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    writeFileSync(join(dir, 'packages', 'a', 'package.json'), '{}')
    writeFileSync(join(dir, 'services', 'api', 'pyproject.toml'), '[project]\nname="api"\n')
    writeFileSync(join(dir, 'services', 'api', 'uv.lock'), '')
    writeFileSync(join(dir, 'other', 'package.json'), '{}')
    const components = detectComponents(dir)
    assert.deepEqual(components.map((c) => c.path).sort(), ['.', 'other', 'services/api'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('detectComponents: workspace 支持 ./ 前缀与 brace expansion', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-config-ws-glob-'))
  try {
    mkdirSync(join(dir, 'packages', 'a'), { recursive: true })
    mkdirSync(join(dir, 'apps', 'b'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{}')
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - ./packages/*\n  - "{apps,packages}/*"\n')
    writeFileSync(join(dir, 'packages', 'a', 'package.json'), '{}')
    writeFileSync(join(dir, 'apps', 'b', 'package.json'), '{}')
    const components = detectComponents(dir)
    assert.deepEqual(components.map((c) => c.path), ['.'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('saveConfig/loadConfig: 项目配置落盘并加载，默认不覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-config-save-'))
  try {
    const config = { version: CONFIG_VERSION, components: [{ name: 'api', path: 'api', install: 'uv sync --frozen', ready: "uv run python -c 'import sys'", verify: ['uv run pytest'] }], verify: [], runtime: { maxParallel: 2 } }
    const path = saveConfig(dir, config)
    assert.ok(existsSync(path))
    const loaded = loadConfig(dir)
    assert.equal(loaded.source, 'file')
    assert.deepEqual(loaded.components[0].install, ['uv', 'sync', '--frozen'])
    assert.deepEqual(loaded.components[0].verify, [['uv', 'run', 'pytest']])
    assert.throws(() => saveConfig(dir, config), /配置已存在/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('validateConfig: 拒绝路径越界与重复组件名', () => {
  assert.throws(() => validateConfig({ version: 1, components: [{ name: 'x', path: '../outside' }] }), /越出仓库/)
  assert.throws(() => validateConfig({ version: 1, components: [{ name: 'x', path: 'D:/outside' }] }), /相对路径/)
  assert.throws(() => validateConfig({ version: 1, components: [{ name: 'x', path: '.' }, { name: 'x', path: 'x' }] }), /重复/)
  assert.doesNotThrow(() => validateConfig({ version: 1, components: [{ name: 'x', path: '..foo' }] }))
})
