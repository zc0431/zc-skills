// §5 治理模式预检：LENS 轮值（stdout 输出 0-6）+ finding 去重函数（--dedup "<keywords>"）。
// 用法: node governance-preflight.mjs            # 输出 LENS 0-6（避开当日已有全量结论的透镜；7 透镜
//           齐备时回落 stalest——距上次全量最久的透镜，#1087/#1303/#1348）
//       node governance-preflight.mjs --lens-used-today   # 输出当日透镜覆盖 JSON（只读查询）
//         → {date, used[], fullScan[], baseLens, repeat, stalest}——repeat=true 表示 7 透镜全量结论
//           齐备（轻量化增量豁免成立；旧「used.size>0 即轻量化」语义已废弃，#1303）；stalest 为
//           饱和时距上次全量最久的透镜（#1348：增量窗口空时照它全量，找事做义务不可跳过）
//       node governance-preflight.mjs --dedup "关键词 查询"   # 退出码 0=唯一（可开 issue）/1=已存在
// #1303：量别判定契约——治理日志的 LENS 记录行须带显式量别词（`LENS=N（全量…）` / `LENS=N（增量…）`），
//   parseLensScopeFromText 按行内词判定（存量无标记日志保守按增量，详见函数注释）。
// #1348：饱和回落策略——computeLens 饱和时固定 base 的旧行为会让同日第 8+ 轮治理在增量窗口
//   空/仅 docs 时无面可巡而空转 exit clean；pickGovernanceLens 改为 stalest-first，每轮治理
//   run 至少有一个具透镜可全量巡（exit clean 必须由本 run 实际巡检证据支撑）。
// #1094 治理互斥守卫：默认 LENS 模式先查 upstream open PR 中 head 前缀 chore/docs- 的治理 PR——
//   命中即 stderr 输出 governance-busy + PR 清单并退出码 2（agent 契约：exit clean 弃重复巡检）；
//   gh 查询失败 fail-open 放行；--dedup / --lens-used-today 不受守卫影响。
// 资深工程师巡检（强制，叠加在透镜之上）——治理 run 逐条执行（#1345：以项目实际包管理器与
// 脚本名为准——以下为 pnpm/TS 栈形态，非 JS 栈替换为等价命令；TODO grep 的源码后缀亦按栈调整）：
//   pnpm lint --max-warnings=0 ; pnpm test -- --coverage ; pnpm audit --audit-level=high
//   grep -RInE "TODO|FIXME|XXX|HACK" apps packages --include="*.ts" --include="*.tsx" --include="*.vue" | head -50
import { run, REPO_FULL, loadEnvStateFile } from '../core/lib.mjs'
import {existsSync, readdirSync, readFileSync, statSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// #471：caller pollution 防御——以 per-run env 文件为权威源；失败不阻断
if (process.env.LOG_ROOT) loadEnvStateFile(process.env.LOG_ROOT)

// 抽取：UTC 年内第几天（1-based，与 `date -u +%j` 等价）。pure——Date.UTC 锚到 UTC 元旦 0 点。
// 与原 inline 实现一致：Date.UTC(year, 0, 0) = 上年 12 月 31 日，差值恰好是年内偏移 +1。
export function dayOfYearUTC(now) {
  return Math.floor((now.getTime() - Date.UTC(now.getUTCFullYear(), 0, 0)) / 86_400_000)
}

// 抽取：UTC 日期键 YYYY-MM-DD（治理日志目录名，与 `date -u +%Y-%m-%d` 等价）。pure。
export function utcDateKey(now) {
  return now.toISOString().slice(0, 10)
}

// #1087/#1303：lens 轮值 = UTC 年内天数 % 7（0-6）为 base；传入**当日已有全量结论**的透镜集合时，
// 从 base 起环转找首个无全量结论的透镜（增量用过不算覆盖——透镜号用过 ≠ 全量巡过，#1303：
// 同日透镜号用尽但全量结论缺失时，后续 run 须轮到无全量结论的透镜做全量，而非固定 base 增量）。
// 饱和策略（7 个全有全量结论）由 pickGovernanceLens 承接（#1348 stalest-first）；computeLens
// 自身饱和时回落 base，保留为未饱和轮换原语（既有消费方与测试契约不变）。pure。
export function computeLens(now, coveredLenses = []) {
  const base = dayOfYearUTC(now) % 7
  const covered = coveredLenses instanceof Set ? coveredLenses : new Set(coveredLenses)
  for (let i = 0; i < 7; i++) {
    const lens = (base + i) % 7
    if (!covered.has(lens)) return lens
  }
  return base
}

// #1348：找事做义务不可跳过——治理透镜选择统一入口。未饱和：首个无全量结论透镜（同 computeLens）；
// 饱和（7 透镜当日全量结论齐备）：回落 **stalest**（lastFullAt 最旧 = 距上次全量最久的透镜），
// 而非固定 base——增量窗口空/仅 docs 时治理 run 仍有具透镜可全量巡，exit clean 必须由本 run
// 实际巡检证据支撑（主管裁决 2026-08-29：找事做能力不允许跳过，除非项目确实没有可优化点——
// 「确实没有」只能由巡检验证，不能由契约豁免假设）。mtime 并列取较小透镜号（确定性）；
// lastFullAt 缺数据 fail-safe 回落 base。pure。
export function pickGovernanceLens(baseLens, fullScan, lastFullAt) {
  const base = Number.isInteger(baseLens) ? ((baseLens % 7) + 7) % 7 : 0
  const covered = fullScan instanceof Set ? fullScan : new Set(fullScan ?? [])
  for (let i = 0; i < 7; i++) {
    const lens = (base + i) % 7
    if (!covered.has(lens)) return lens
  }
  if (!lastFullAt || lastFullAt.size === 0) return base
  let stalest = null
  let oldest = Infinity
  for (const lens of [0, 1, 2, 3, 4, 5, 6]) {
    const t = lastFullAt.get(lens)
    if (t === undefined) continue
    if (t < oldest) { oldest = t; stalest = lens }
  }
  return stalest ?? base
}

// #1087/#1303：LENS 记录正则——`LENS 2` / `LENS=2` / `LENS: 2` 三种写法；
// `(?![0-9])` 防多位数误匹配（LENS=12 ≠ 1）；值域钳制 [0-6]。lens 号与量别判定共用同一实例，防漂移。
const LENS_RE = /LENS[\s:=]+([0-6])(?![0-9])/
// #1303：增量量别词（「轻量化」「增量」二选一命中即为增量侧）。
const INCREMENTAL_RE = /增量|轻量化/

// #1087：从治理日志文本提取首个 LENS 记录（0-6），无记录返回 null。pure。
// 标题行在文件头，首个命中即权威值。多透镜 override run（一次巡多个透镜）只计首个 LENS 记录——
// 次要透镜的全量结论会丢失、后续 run 可能重复全量（保守方向，不误豁免，#1303）。
export function parseLensFromText(text) {
  const m = String(text).match(LENS_RE)
  return m ? Number(m[1]) : null
}

// #1303：判定 LENS 记录的量别——'full'（全量巡检）/ 'incremental'（轻量化增量）/ null（无 LENS 记录）。pure。
// 行内优先：首个 LENS 匹配所在行含「全量」且无增量词 → full；含增量词 → incremental
// （同含两类词的歧义行——如引用他人「轻量化增量」结论的全量 run——保守取 incremental：
// 宁可后续 run 多做一次全量，不误豁免全量项）。行内无量别词才回退全文判定
// （全文含「全量」且不含增量词 → full；否则一律 incremental——存量无标记日志保守默认同向）。
export function parseLensScopeFromText(text) {
  const s = String(text)
  const m = s.match(LENS_RE)
  if (!m) return null
  const lineStart = s.lastIndexOf('\n', m.index) + 1
  const nl = s.indexOf('\n', m.index)
  const line = s.slice(lineStart, nl === -1 ? s.length : nl)
  const lineFull = line.includes('全量')
  const lineInc = INCREMENTAL_RE.test(line)
  if (lineFull && !lineInc) return 'full'
  if (lineInc) return 'incremental'
  return s.includes('全量') && !INCREMENTAL_RE.test(s) ? 'full' : 'incremental'
}

// #1087/#1303/#1348：扫 <logRoot>/<dateStr>/gov-*.md 提取当日透镜覆盖——used（用过，任意量别）、
// fullScan（有全量结论，轻量化豁免的唯一依据）、lastFullAt（透镜→最新一次全量结论的日志 mtime，
// 饱和回落 stalest 的依据；增量日志不入账）。排除当前 run 自身日志（excludeRunId）；
// 目录缺失/读取失败一律空集合（fail-open——探测是增强不是前置，失败时轮换退化为原 base 行为）。
export function lensCoverageToday(logRoot, dateStr, { excludeRunId } = {}) {
  const used = new Set()
  const fullScan = new Set()
  const lastFullAt = new Map()
  if (!logRoot || !dateStr) return { used, fullScan, lastFullAt }
  let entries
  try {
    entries = readdirSync(join(logRoot, dateStr))
  } catch {
    return { used, fullScan, lastFullAt }
  }
  for (const name of entries) {
    if (!name.startsWith('gov-') || !name.endsWith('.md')) continue
    if (excludeRunId && name.includes(excludeRunId)) continue
    try {
      const file = join(logRoot, dateStr, name)
      const text = readFileSync(file, 'utf8')
      const lens = parseLensFromText(text)
      if (lens === null) continue
      used.add(lens)
      if (parseLensScopeFromText(text) === 'full') {
        fullScan.add(lens)
        const mtime = statSync(file).mtimeMs
        if (!lastFullAt.has(lens) || mtime > lastFullAt.get(lens)) lastFullAt.set(lens, mtime)
      }
    } catch {
      // 单文件读取失败不阻塞整个探测（并发回收/文件锁）
    }
  }
  return { used, fullScan, lastFullAt }
}

// #1087 兼容出口：lensesUsedToday 仅返回用过集合（消费方迁移到 lensCoverageToday 的双集合语义）。
export function lensesUsedToday(logRoot, dateStr, opts = {}) {
  return lensCoverageToday(logRoot, dateStr, opts).used
}

// #1303/#1348：--lens-used-today 的 JSON 形态。repeat 语义收窄为「轻量化豁免成立」——
// 当日 7 透镜均有全量结论（此时增量巡才有跳过全量项的前提，且增量窗口空时须回落 stalest
// 全量——找事做义务，#1348）；#1087 旧语义「不是当日首个 run」由 used.length 观察。
// stalest：饱和时距上次全量最久的透镜（null=未饱和）——增量面空的治理 run 照它做全量。
export function formatLensSummary(dateStr, used, fullScan, baseLens, lastFullAt) {
  const toSorted = (s) => [...(s instanceof Set ? s : new Set(s))].sort()
  const full = toSorted(fullScan)
  const saturated = full.length >= 7
  return {
    date: dateStr,
    used: toSorted(used),
    fullScan: full,
    baseLens,
    repeat: saturated,
    stalest: saturated ? pickGovernanceLens(baseLens, new Set(full), lastFullAt ?? new Map()) : null,
  }
}

// #1094：治理 run 互斥守卫（纯函数）——从 open PR 列表过滤 head 分支为治理命名空间的条目。
// 治理命名空间 = `chore/docs-` 前缀（SKILL.md §5 分支命名约定）；不过滤 author——跨机/跨账号
// 并发治理 run 同样互斥。非数组/畸形元素一律容错返回已有命中（fail-closed 为空不抛）。
export function findGovernancePrs(prs) {
  if (!Array.isArray(prs)) return []
  return prs.filter((p) => typeof p?.headRefName === 'string' && p.headRefName.startsWith('chore/docs-'))
}

// #1094：busy 报告文案（纯函数）——首行带机器可识别标记 governance-busy，随后逐行 PR 清单。
export function formatGovernanceBusy(prs) {
  const lines = [`governance-busy: ${prs.length} 个 open 治理 PR——并发治理 run 互斥早退（#1094），待其合并/关闭后再试`]
  for (const p of prs) lines.push(`  #${p.number} ${p.title} ${p.url ?? ''}`.trimEnd())
  return lines.join('\n')
}

// argv[1] 必须 realpath 归一后再比：经软链（~/.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 CLI 主流程被静默跳过。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
const isCli = process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href

if (isCli) {
  if (process.argv[2] === '--dedup') {
    const kw = process.argv[3]
    if (!kw) { console.error('用法: governance-preflight.mjs --dedup "<keywords>"'); process.exit(1) }
    const n = JSON.parse(run('gh', ['issue', 'list', '--search', `repo:${REPO_FULL} is:open ${kw}`, '--limit', '5', '--json', 'number'], { allowFail: true }).stdout || '[]').length
    process.exit(n === 0 ? 0 : 1) // 0 = 无重复（唯一），可开 issue
  } else {
    // #1094：治理 run 起点互斥（仅默认 LENS 模式——--lens-used-today 是只读查询不拦）。
    // 本 run 尚无 PR，命中必为并发 run，早退不做重复巡检；查询/解析失败 fail-open 放行
    // （守卫是防重复劳动不是正确性闸门）。
    if (!process.argv[2]) {
      const prList = run('gh', ['pr', 'list', '--repo', REPO_FULL, '--state', 'open', '--limit', '50', '--json', 'number,title,headRefName,url'], { allowFail: true })
      let busy = []
      if (prList.ok) {
        try { busy = findGovernancePrs(JSON.parse(prList.stdout || '[]')) } catch { /* fail-open */ }
      }
      if (busy.length > 0) {
        console.error(formatGovernanceBusy(busy))
        process.exit(2)
      }
    }
    const now = new Date()
    const { used, fullScan, lastFullAt } = lensCoverageToday(process.env.LOG_ROOT || join(process.cwd(), '.agents', 'logs'), utcDateKey(now), { excludeRunId: process.env.RUN_ID })
    if (process.argv[2] === '--lens-used-today') {
      console.log(JSON.stringify(formatLensSummary(utcDateKey(now), used, fullScan, dayOfYearUTC(now) % 7, lastFullAt)))
    } else {
      // #1303/#1348：轮换输入集 = 当日已有全量结论的透镜（增量用过不豁免全量项）；
      // 未饱和返回透镜当日必无全量结论——本 run 对其做全量巡检；饱和回落 stalest（#1348
      // 找事做义务——增量窗口空时仍有具透镜可巡，禁止契约豁免直接空转 exit clean）。
      const lens = pickGovernanceLens(dayOfYearUTC(now) % 7, fullScan, lastFullAt)
      if (fullScan.size >= 7) {
        console.error(`# 7 透镜当日全量结论齐备——回落 stalest=${lens}（距上次全量最久，#1348 找事做义务：增量窗口空时禁止 exit clean，照此透镜全量巡）`)
      }
      console.log(lens)
    }
  }
}
