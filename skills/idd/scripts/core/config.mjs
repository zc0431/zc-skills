// Project-level configuration for idd.
// The file is intentionally small: components, verification commands, runtime limits.
// Build-system details stay in the project's own package manifests and task runners.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const CONFIG_VERSION = 1
export const CONFIG_RELATIVE_PATH = '.agents/idd.json'

const PRUNE_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'out', 'coverage', '.turbo', '.next', '.nuxt', '.output', '.cache', '.venv', 'venv', 'target'])

export function parseCommand(value, label = 'command') {
  if (Array.isArray(value)) {
    if (value.length === 0 || value.some((x) => typeof x !== 'string' || x.length === 0)) {
      throw new Error(`${label} 必须是非空字符串数组`)
    }
    return [...value]
  }
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 必须是非空命令`)
  const input = value.trim()
  const out = []
  let word = ''
  let quote = ''
  let escaped = false
  let started = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (escaped) { word += ch; escaped = false; started = true; continue }
    if (ch === '\\' && quote !== "'" && /[\s"'\\]/.test(input[i + 1] ?? '')) { escaped = true; started = true; continue }
    if (quote) {
      if (ch === quote) quote = ''
      else word += ch
      started = true
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue }
    if (/\s/.test(ch)) {
      if (started) { out.push(word); word = ''; started = false }
      continue
    }
    word += ch
    started = true
  }
  if (quote) throw new Error(`${label} 引号未闭合: ${value}`)
  if (escaped) word += '\\'
  if (started) out.push(word)
  if (!out.length) throw new Error(`${label} 解析后为空`)
  return out
}

function nodeTool(dir) {
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(join(dir, 'package-lock.json'))) return 'npm'
  if (existsSync(join(dir, 'yarn.lock'))) return 'yarn'
  if (existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock'))) return 'bun'
  return 'pnpm'
}

function nodeInstall(tool, dir) {
  if (tool === 'npm') return existsSync(join(dir, 'package-lock.json')) ? ['npm', 'ci', '--prefer-offline'] : ['npm', 'install', '--prefer-offline']
  if (tool === 'yarn') return existsSync(join(dir, 'yarn.lock')) ? ['yarn', 'install', '--immutable', '--prefer-offline'] : ['yarn', 'install', '--prefer-offline']
  if (tool === 'bun') return existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock')) ? ['bun', 'install', '--frozen-lockfile'] : ['bun', 'install']
  return existsSync(join(dir, 'pnpm-lock.yaml')) ? ['pnpm', 'install', '--frozen-lockfile', '--prefer-offline'] : ['pnpm', 'install', '--prefer-offline']
}

function pythonReady(dir, { project = false, requirements = false } = {}) {
  const rawRequirements = []
  if (project) {
    try {
      const text = readFileSync(join(dir, 'pyproject.toml'), 'utf8')
      const match = text.match(/^\s*name\s*=\s*["']([^"']+)["']/m)
      if (match) rawRequirements.push(match[1])
    } catch { /* no project name */ }
  }
  if (requirements) {
    try {
      const text = readFileSync(join(dir, 'requirements.txt'), 'utf8')
      let pending = ''
      for (const rawLine of text.split(/\r?\n/)) {
        let line = rawLine.trim()
        if (pending) { line = `${pending} ${line}`.trim(); pending = '' }
        if (line.endsWith('\\')) { pending = line.slice(0, -1).trim(); continue }
        if (!line || line.startsWith('#')) continue
        if (line.startsWith('-')) {
          const editable = line.match(/^(?:-e|--editable)\s+(.+)$/)
          if (!editable) continue
          const egg = editable[1].match(/#egg=([A-Za-z0-9_.-]+)/)
          line = egg ? egg[1] : editable[1]
        }
        line = line.replace(/\s+#.*$/, '').trim()
        if (line) rawRequirements.push(line)
      }
      if (pending) rawRequirements.push(pending.replace(/\s+#.*$/, '').trim())
    } catch { /* no requirements */ }
  }
  const code = "from pip._vendor.packaging.requirements import Requirement; from importlib.metadata import version; reqs=[Requirement(r) for r in " + JSON.stringify([...new Set(rawRequirements)]) + "]; [version(r.name) for r in reqs if r.marker is None or r.marker.evaluate()]"
  return ['python', '-c', code]
}

function detectOne(dir) {
  if (existsSync(join(dir, 'package.json'))) {
    const tool = nodeTool(dir)
    return {
      name: 'node',
      path: '.',
      tool,
      install: nodeInstall(tool, dir),
      ready: ['node', '-e', "require('fs').statSync('node_modules')"],
      verify: [],
    }
  }
  if (existsSync(join(dir, 'pyproject.toml'))) {
    if (existsSync(join(dir, 'uv.lock'))) {
      return { name: 'python', path: '.', tool: 'uv', install: ['uv', 'sync', '--frozen'], ready: ['uv', 'sync', '--check', '--frozen'], verify: [] }
    }
    if (existsSync(join(dir, 'poetry.lock'))) {
      return { name: 'python', path: '.', tool: 'poetry', install: ['poetry', 'install', '--no-interaction'], ready: ['poetry', 'run', 'python', '-m', 'pip', 'check'], verify: [] }
    }
    return { name: 'python', path: '.', tool: 'python', install: ['python', '-m', 'pip', 'install', '-e', '.'], ready: pythonReady(dir, { project: true }), verify: [] }
  }
  if (existsSync(join(dir, 'requirements.txt'))) {
    return { name: 'python', path: '.', tool: 'python', install: ['python', '-m', 'pip', 'install', '-r', 'requirements.txt'], ready: pythonReady(dir, { requirements: true }), verify: [] }
  }
  if (existsSync(join(dir, 'Cargo.toml'))) {
    return { name: 'rust', path: '.', tool: 'cargo', install: ['cargo', 'fetch', '--locked'], ready: ['cargo', 'metadata', '--locked', '--format-version', '1'], verify: [] }
  }
  if (existsSync(join(dir, 'go.mod'))) {
    return { name: 'go', path: '.', tool: 'go', install: ['go', 'mod', 'download'], ready: ['go', 'list', './...'], verify: [] }
  }
  return null
}

function workspacePatterns(dir) {
  const patterns = []
  try {
    const yaml = readFileSync(join(dir, 'pnpm-workspace.yaml'), 'utf8')
    let inPackages = false
    for (const line of yaml.split(/\r?\n/)) {
      if (/^packages:\s*$/.test(line)) { inPackages = true; continue }
      if (inPackages && /^\S/.test(line)) break
      if (inPackages) {
        const match = line.match(/^\s*-\s*["']?([^"'#]+)["']?\s*$/)
        if (match) patterns.push(match[1].trim())
      }
    }
  } catch { /* no pnpm workspace */ }
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    const workspaces = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages
    if (Array.isArray(workspaces)) patterns.push(...workspaces.filter((x) => typeof x === 'string'))
  } catch { /* no npm/yarn workspace */ }
  try {
    const cargo = readFileSync(join(dir, 'Cargo.toml'), 'utf8')
    const members = cargo.match(/members\s*=\s*\[([\s\S]*?)\]/)
    if (members) for (const match of members[1].matchAll(/["']([^"']+)["']/g)) patterns.push(match[1])
  } catch { /* no Cargo workspace */ }
  try {
    const gowork = readFileSync(join(dir, 'go.work'), 'utf8')
    let inUse = false
    for (const line of gowork.split(/\r?\n/)) {
      if (/^use\s*\(/.test(line)) { inUse = true; continue }
      if (inUse && /^\)/.test(line)) { inUse = false; continue }
      if (inUse) {
        const match = line.match(/^\s*["']?([^"'\s]+)["']?\s*$/)
        if (match) patterns.push(match[1])
      } else {
        const match = line.match(/^use\s+["']?([^"'\s]+)["']?\s*$/)
        if (match) patterns.push(match[1])
      }
    }
  } catch { /* no go workspace */ }
  return patterns
}

function globToRegExp(pattern) {
  let out = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') { out += '.*'; i++ }
      else out += '[^/]*'
    } else if (ch === '?') out += '[^/]'
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(out + '$')
}

function expandBraces(pattern) {
  const match = pattern.match(/\{([^{}]+)\}/)
  if (!match) return [pattern]
  const before = pattern.slice(0, match.index)
  const after = pattern.slice(match.index + match[0].length)
  return match[1].split(',').flatMap((part) => expandBraces(before + part + after))
}

function normalizeWorkspacePattern(pattern) {
  return pattern.replace(/^\.\//, '').replace(/\/$/, '')
}

function isWorkspaceMember(root, dir, patterns) {
  if (!patterns.length) return false
  const rel = relative(root, dir).split('\\').join('/')
  const expanded = patterns.flatMap(expandBraces).map(normalizeWorkspacePattern)
  const positive = expanded.filter((p) => !p.startsWith('!'))
  const negative = expanded.filter((p) => p.startsWith('!')).map((p) => p.slice(1))
  return positive.some((p) => globToRegExp(p).test(rel)) && !negative.some((p) => globToRegExp(p).test(rel))
}

export function detectComponents(root) {
  const found = []
  const walk = (dir, depth, inheritedPatterns = []) => {
    if (depth > 3) return
    const one = detectOne(dir)
    const patterns = [...inheritedPatterns, ...(one ? workspacePatterns(dir) : [])]
    if (one) {
      one.path = relative(root, dir).split('\\').join('/') || '.'
      if (one.path !== '.') one.name = one.path.replace(/[^a-zA-Z0-9._-]+/g, '-')
      found.push(one)
    }
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory() || PRUNE_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
      const child = join(dir, entry.name)
      if (isWorkspaceMember(root, child, patterns)) continue
      walk(child, depth + 1, patterns)
    }
  }
  walk(root, 0)
  return found
}

export function validateConfig(config, root = process.cwd()) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('idd 配置必须是对象')
  if (config.version !== CONFIG_VERSION) throw new Error(`idd 配置 version 必须为 ${CONFIG_VERSION}`)
  if (!Array.isArray(config.components)) throw new Error('idd 配置缺少 components 数组')
  const names = new Set()
  const components = config.components.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new Error(`components[${index}] 必须是对象`)
    if (typeof raw.name !== 'string' || !raw.name.trim()) throw new Error(`components[${index}].name 缺失`)
    if (names.has(raw.name)) throw new Error(`组件名重复: ${raw.name}`)
    names.add(raw.name)
    if (typeof raw.path !== 'string' || !raw.path.trim()) throw new Error(`组件 ${raw.name} 缺少 path`)
    const componentPath = raw.path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '') || '.'
    if (isAbsolute(componentPath) || /^[A-Za-z]:\//.test(componentPath) || componentPath.startsWith('//')) throw new Error(`组件 ${raw.name} 的 path 必须是仓库相对路径: ${raw.path}`)
    const abs = resolve(root, componentPath)
    const rel = relative(root, abs)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) throw new Error(`组件 ${raw.name} 的 path 越出仓库: ${raw.path}`)
    const install = raw.install == null ? [] : parseCommand(raw.install, `组件 ${raw.name} install`)
    const ready = raw.ready == null ? [] : parseCommand(raw.ready, `组件 ${raw.name} ready`)
    const verify = raw.verify == null ? [] : (Array.isArray(raw.verify) ? raw.verify : [raw.verify]).map((x) => parseCommand(x, `组件 ${raw.name} verify`))
    return { ...raw, path: componentPath, install, ready, verify }
  })
  const verify = config.verify == null ? [] : (Array.isArray(config.verify) ? config.verify : [config.verify]).map((x) => parseCommand(x, 'verify'))
  return { ...config, components, verify, runtime: config.runtime && typeof config.runtime === 'object' ? config.runtime : {} }
}

export function loadConfig(root = process.cwd(), env = process.env) {
  const path = env.IDD_CONFIG ? resolve(env.IDD_CONFIG) : join(root, CONFIG_RELATIVE_PATH)
  if (!existsSync(path)) {
    return { source: 'detected', path: null, version: CONFIG_VERSION, components: detectComponents(root), verify: [], runtime: {} }
  }
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  return { source: 'file', path, ...validateConfig(raw, root) }
}

export function saveConfig(root, config, { force = false } = {}) {
  const path = join(root, CONFIG_RELATIVE_PATH)
  if (existsSync(path) && !force) throw new Error(`配置已存在: ${path}（使用 --force 覆盖）`)
  const validated = validateConfig(config, root)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(validated, null, 2) + '\n')
  return path
}

export function applyRuntimeEnv(config, env = process.env) {
  const runtime = config.runtime || {}
  const map = {
    maxParallel: 'IDD_MAX_PARALLEL',
    assembleSlots: 'IDD_ASSEMBLE_SLOTS',
    installBg: 'IDD_INSTALL_BG',
    turboForce: 'IDD_TURBO_FORCE',
    finalizeWaitMs: 'IDD_FINALIZE_WAIT_MS',
    wtRoot: 'IDD_WT_ROOT',
    repo: 'IDD_REPO',
    ghConcurrency: 'IDD_GH_CONCURRENCY',
    childTimeoutMs: 'IDD_CHILD_TIMEOUT_MS',
  }
  for (const [key, name] of Object.entries(map)) {
    if (runtime[key] !== undefined && env[name] === undefined) {
      env[name] = typeof runtime[key] === 'boolean' ? (runtime[key] ? '1' : '0') : String(runtime[key])
    }
  }
  return env
}
