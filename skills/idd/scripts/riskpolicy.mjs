// #1850 风险分级路由——risk-policy 声明式清单的解析与 diff 分类（纯函数层）。
// 策略是 owner 的业务裁决数据（docs/prod/risk-policy.json，路径可 env 覆盖），skill 只做
// 机制：denyByDefault（领取池过滤 + 交付闸）／declareByDefault（自动执行但必须声明）／
// 清单外 allow（LLM 裁量，归类留痕）。清单缺失 = 全量 allow（fail-open，零配置可跑）。
// 通用性：零 repo 字面；路径模式是数据不是代码（#899/铁律 5）。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULT_POLICY_PATH = 'docs/prod/risk-policy.json'

/** 解析并宽松校验 policy。返回 {deny:[{id,paths}], declare:[...], source}；文件缺失/损坏
 * → null（fail-open 全量 allow，调用方留痕）。 */
export function loadPolicy(repoRoot, { path = DEFAULT_POLICY_PATH } = {}) {
  const file = join(repoRoot, path)
  if (!existsSync(file)) return null
  let raw = null
  try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
  const norm = (list) => (Array.isArray(list) ? list
    .filter((x) => x && typeof x.id === 'string' && Array.isArray(x.paths))
    .map((x) => ({ id: x.id, paths: x.paths.map((p) => String(p).toLowerCase()) })) : [])
  return { deny: norm(raw.denyByDefault), declare: norm(raw.declareByDefault), source: path }
}

/** 路径匹配：pattern 是路径前缀/片段（包含匹配，posix 小写）。 */
const matchPath = (changed, paths) => changed.some((c) => {
  const lc = c.toLowerCase()
  return paths.some((p) => lc.includes(p))
})

/** diff 分类（纯）：变更路径 → {deny:[id], declare:[id]}。deny 优先（同路径同时命中两档按 deny）。 */
export function classifyChangedPaths(changedPaths, policy) {
  const changed = (changedPaths ?? []).map((p) => String(p).toLowerCase())
  if (!policy || changed.length === 0) return { deny: [], declare: [] }
  const deny = policy.deny.filter((c) => matchPath(changed, c.paths)).map((c) => c.id)
  const denyPaths = policy.deny.filter((c) => matchPath(changed, c.paths)).flatMap((c) => c.paths)
  const declare = policy.declare
    .filter((c) => matchPath(changed, c.paths) && !c.paths.some((p) => denyPaths.includes(p)))
    .map((c) => c.id)
  return { deny: [...new Set(deny)], declare: [...new Set(declare)] }
}

/** 路由判定（纯）：deny 类命中而 issue 无 review-required 标签 → 拦截项；有标签即放行。 */
export function routeDecision(classification, labels) {
  const has = (labels ?? []).some((l) => l === 'review-required')
  const violations = has ? [] : classification.deny
    .map((id) => `denyByDefault 命中「${id}」而 issue 无 review-required——重大变更不进无人值守路径（#1850）`)
  return { ok: violations.length === 0, violations, needsReviewRequired: classification.deny.length > 0 && !has }
}
