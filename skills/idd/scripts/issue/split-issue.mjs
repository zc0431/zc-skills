// §4.0 超限拆分：父 issue → n 个子 issue（原生 sub-issue 关系 + step:N + 标题前缀机械继承）。
// 用法: node split-issue.mjs <parentN> <stepsJsonFile>
//   stepsJson 按交付顺序: [{"title":"本步措辞(≤15字)","ac":["验收1","验收2"]}, ...]
// 行为:
//   1) 校验父 issue open；标题核心短语（去掉 type(scope): 后）>20 字 → 报错退出——
//      拆分是唯一允许改父标题的时机，先缩短再拆；子标题前缀 = 父标题整体机械继承，不经 agent 改写
//   2) 逐个创建子 issue：标题 `<父标题> — <step.title>`；继承父标签（剔除生命周期/认领类），追加 step:<i>
//   3) 建立原生 sub-issue 关系（父 issue 的 sub_issues API，父 issue 进度条由此而来）
//   4) 父 issue 评论拆分清单、关闭父 issue（closed = 裁决存档，天然出领取池——epic 类标签不需要）
// stdout: 每行一个子 issue 号（step 升序）；任何失败 boot log 后非零退出（已建部分保留，幂等由人工/下轮清理）
import { readFileSync } from 'node:fs'
import { writeBootLog, run, gh, ghJSON, releaseClaim, ensureLabel, inheritableLabels, syncSleep, REPO_FULL, loadEnvStateFile } from '../core/lib.mjs'

// 标题核心短语 = 去掉 Conventional Commits 前缀后的部分；作为子标题前缀源，>20 字禁止拆分
const TITLE_HEAD = /^[\w.-]+(\([^)]*\))?:\s*/
const titleCore = (t) => t.replace(TITLE_HEAD, '')
const titleOk = (t) => [...titleCore(t)].length <= 20

// #818（Action-GO 孪生）：校验失败必须 stderr 人话 + 非零退出，不得只写 boot log——
// 调用方/调度器只看得到 stderr，boot log 仅作事后审计
const fail = (msg) => { console.error(`split-issue: ${msg}`); writeBootLog(`split-issue: ${msg}`); process.exit(1) }

// --check-title：纯本地预检（不触网络）——拆分前自检父标题是否已缩短到位
if (process.argv[2] === '--check-title') {
  const t = process.argv[3] ?? ''
  if (!t || !titleOk(t)) {
    console.error(t
      ? `核心短语「${titleCore(t)}」超 20 字——拆分是唯一允许改父标题的时机，先缩短再拆`
      : '用法: node split-issue.mjs --check-title "<父标题>"')
    process.exit(1)
  }
  process.exit(0)
}

// #471：caller pollution 防御——以 per-run env 文件为权威源；失败不阻断
if (process.env.LOG_ROOT) loadEnvStateFile(process.env.LOG_ROOT)

const [parentArg, stepsPath] = process.argv.slice(2)
if (!parentArg || !stepsPath) {
  console.error('用法: node split-issue.mjs <parentN> <stepsJsonFile>')
  process.exit(1)
}
const parentN = Number(parentArg.replace(/^#/, ''))

let steps
try { steps = JSON.parse(readFileSync(stepsPath, 'utf8')) } catch (e) {
  fail(`steps JSON 读取/解析失败 (${e.message})`)
}
if (!Array.isArray(steps) || steps.length < 2 || steps.some((s) => !s.title)) {
  fail('steps 须为 ≥2 项数组，每项含 title（ac 可选）')
}

let parent
try { parent = ghJSON('issue', 'view', String(parentN), '--repo', REPO_FULL, '--json', 'number,title,labels,state') }
catch { fail(`父 issue #${parentN} 不存在`) }
if (parent.state !== 'OPEN') fail(`父 issue #${parentN} 已 ${parent.state}——只拆 open issue`)
if (!titleOk(parent.title)) {
  fail(`父标题核心短语「${titleCore(parent.title)}」超过 20 字——拆分是唯一允许改父标题的时机，先缩短再拆`)
}

// 继承标签：剔除生命周期/认领类；优先级与 origin/类型标签原样传给每个子任务
const inherit = inheritableLabels(parent.labels.map((l) => l.name))

const children = []
for (let i = 0; i < steps.length; i++) {
  const step = steps[i]
  const title = `${parent.title} — ${step.title}`
  const acLines = (step.ac ?? []).map((a) => `- [ ] ${a}`).join('\n')
  const body = [
    `主任务 #${parentN} 第 ${i + 1}/${steps.length} 步（原生 sub-issue；标题前缀机械继承自主任务）。`,
    '',
    '## 验收标准',
    acLines || '- [ ] （由认领 run 回填）',
    '',
    `> 拆分自 #${parentN}。系列按 step 顺序串行交付——兄句 issue 未全部 closed 前，pick-issue 状态机不会放出本 issue。`,
  ].join('\n')
  ensureLabel(`step:${i + 1}`, `系列内步序（第 ${i + 1} 步，串行交付）`, 'FBCA04')
  // #730 建者锁延续：子任务优先继承父的 creator:<dev>；父缺此标签（历史 issue）且本机有 DEV_ID 时补打
  const creatorArgs = inherit.some((n) => n.startsWith('creator:')) ? []
    : process.env.DEV_ID ? (() => { run('gh', ['label', 'create', `creator:${process.env.DEV_ID}`, '--description', `建者默认自接（dev=${process.env.DEV_ID}）`, '--color', 'F9D0C4'], { allowFail: true }); return ['--label', `creator:${process.env.DEV_ID}`] })() : []
  const args = ['issue', 'create', '--repo', REPO_FULL, '--title', title, '--body', body,
    '--label', `step:${i + 1}`, ...inherit.flatMap((n) => ['--label', n]), ...creatorArgs]
  const url = gh(...args).stdout.trim().split('\n').pop()
  const childN = Number(/issues\/(\d+)$/.exec(url)?.[1])
  if (!childN) fail(`子 issue 创建成功但编号解析失败 (${url})`)
  // 原生 sub-issue 关系：API 要子 issue 的**数字数据库 id**（不是编号）。
  // 必须走 REST 对象（gh api repos/.../issues/<n> 的 .id）——gh issue view --json id 返回
  // GraphQL base64 node id（I_kwDO…），喂 sub_issue_id 必 422（#388 实测）。
  // 关系是 §2 门控的依赖，allowFail 吞掉会产出无归属子任务（#284 教训）——失败硬退出。
  const childId = ghJSON('api', `repos/${REPO_FULL}/issues/${childN}`).id
  if (!Number.isInteger(childId)) fail(`#${childN} REST 数字 id 解析异常 (${childId})`)
  // #381②：新 issue 的数据库 id 有最终一致性窗口，两次急重试不足（#310 实录：失败后
  // 同参数手动重放立即成功）——指数退避 0/2s/5s/10s 共 4 次尝试
  const BACKOFF_MS = [0, 2000, 5000, 10000]
  let rel = { ok: false }
  for (const delayMs of BACKOFF_MS) {
    if (delayMs > 0) syncSleep(delayMs)
    rel = run('gh', ['api', `repos/${REPO_FULL}/issues/${parentN}/sub_issues`, '-F', `sub_issue_id=${childId}`], { allowFail: true })
    if (rel.ok) break
  }
  if (!rel.ok) {
    console.error(`split-issue: #${childN} sub-issue 关系多次建立失败——已完成子任务编号: ${children.concat(childN).join(', ')}`)
    writeBootLog(`split-issue: #${childN} sub-issue 关系多次建立失败（API 错误体: ${(rel.stderr || '').slice(0, 300)}），已建编号 [${children.concat(childN).join(', ')}] 需人工补挂后重跑`)
    process.exit(1)
  }
  children.push(childN)
}

const list = children.map((n, i) => `- step:${i + 1} #${n} ${steps[i].title}`).join('\n')
run('gh', ['issue', 'close', String(parentN), '--repo', REPO_FULL, '--comment',
  `🤖 已拆分为 ${children.length} 个子任务（每步一个 PR，按 step 串行交付；本 issue 关闭作裁决存档，进度见各子任务）：\n${list}`])

// 父 issue 若带着本次 run 的认领，释放之（closed 后留在池外，但标签清理干净便于追溯）
releaseClaim(parentN, '已拆分为子任务，父 issue 关闭存档')

console.log(children.join('\n'))
