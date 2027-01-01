# idd 治理模式（GOVERNANCE 册）

> **何时加载**：pick-issue 输出 `governance`（领取池为空）时读本册。§5.1 业务文档体系、
> §5.2 入口文档锚定、LENS 轮换透镜表与治理 run 全流程在此——主册其余部分引用的
> §5.1/§5.2/LENS 锚点均指向本文。治理 run 不走 claim（不认领 issue、不碰锁），但**工作面
> 与认领 run 同规——一次性 run worktree**（见 §5 正文）。

## 5. 治理模式（领取池为空）

治理 run 绝不碰本地文件锁（§3.1）、绝不认领领取池 issue，因此可与同机的认领 run 并行；但**工作面与认领 run 同规——一次性 run worktree**（§7 人机隔离/#875：巡检命令 `pnpm lint/test/audit` 与文档修改一律不落主检出，主人本地开发不被打断）。**干净主检出上拿 worktree 的唯一入口**：init-run 带 `--worktree` 标志（#66/L11——`node "$SKILL_DIR/cli/idd.mjs" init --worktree`；脏树/非 main 分支时 init-run 本就自动建，干净树上靠该标志强制；§7 禁手工 `git worktree`，入口必须脚本化）。**init 只装配 worktree，不安装依赖**；治理 run 在首个依赖命令前必须显式执行 `node "$SKILL_DIR/cli/idd.mjs" install`。治理产出的**纯文档修改**（`docs/prod/` 状态同步、迁移、勘误）在治理 worktree 建分支——命名 `chore/docs-<date>-<slug>-${RUN_ID}`（遵守 §3 的类型前缀规范，禁用 `ai/`）——经 §6 的 PR 流程交付，不需要 §3 的认领。**治理 run 交付文档 PR 时 deliver 不得传 finding issue 号**——传非数字占位 `gov`（`PR_N=$(node "$SKILL_DIR/cli/idd.mjs" deliver gov "<chore/docs…标题>" "$LOG")`）；deliver 对数字目标做 ISSUE_N 一致性校验（#1089）：治理 run 传任何数字 N 一律 fail-fast，防 `Closes` 强注令 finding 开单即关。**严禁在主检出建分支或改文件**——旧规「在当前检出建分支」作废（#875 实锤：切走主人分支、弄脏主人工作区的直接违例）。

```bash
LOG="$LOG_ROOT/$(date -u +%Y-%m-%d)/gov-${RUN_ID}.md"; mkdir -p "$(dirname "$LOG")"
LENS=$(node "$SKILL_DIR/cli/idd.mjs" governance-preflight)   # 输出 0-6
# 巡检命令清单见 governance-preflight.mjs 头部注释；finding 去重：node "$SKILL_DIR/cli/idd.mjs" governance-preflight --dedup "<keywords>"（退出码 0=唯一可开）
# #1094 治理互斥守卫：preflight 先查 upstream open PR 中 head 前缀 chore/docs- 的治理 PR，命中即退出码 2 + stderr `governance-busy`（PR 清单）——
#   agent 收到后照常写 gov 日志、记 `## 交付: none — exit clean（governance-busy，见 PR 链接）` 早退，不做重复巡检；gh 查询失败 fail-open 放行。
```

按 **UTC 年内天数 % 7** 轮换透镜，让连续几天看到不同角度；**同日治理 run 自动避开当日已有全量结论的透镜**（#1087/#1303：脚本扫 `<LOG_ROOT>/<UTC 今日>/gov-*.md` 的 LENS 记录与量别标记，从 base 起环转到首个**无全量结论**的透镜——透镜号被增量用过不算覆盖；探测失败 fail-open 回落原行为）。**7 个全有全量结论时回落 `stalest`（距上次全量最久的透镜，按全量日志 mtime 判定），而非固定 base**（#1348：饱和后固定 base 会让同日第 8+ 轮治理在增量窗口空时无面可巡、空转 exit clean）。`--lens-used-today` 输出当日透镜覆盖 JSON（`{date, used, fullScan, baseLens, repeat, stalest}`，#1303/#1348）——`used` 为用过集合（任意量别，仅供观测）、`fullScan` 为有全量结论的透镜集合、`repeat=true` 表示 **7 透镜全量结论齐备（轻量化豁免成立）**、`stalest` 为饱和时距上次全量最久的透镜（未饱和为 null），供下述轻量化与找事做决策。

**治理日志的 LENS 行必须带显式量别词**（#1303 契约）：`LENS=N（全量…）` / `LENS=N（增量…）`——后续 run 的 fullScan 探测按 LENS 记录行内的量别词判定（`parseLensScopeFromText` 行内优先、全文回退、歧义与无标记保守按增量）；漏写量别词的日志会被保守视为增量、不产生全量结论，导致该透镜被后续 run 重复全量巡检。

**找事做义务不可跳过（#1348，主管裁决 2026-08-29）**：没 issue 接就找事做是治理模式的**存在理由**，不允许被任何契约豁免——除非项目确实没有可以优化更新的点，而「确实没有」只能由**本 run 的实际巡检**验证，不能由「当日已巡过」的假设代替。因此**每轮治理 run 至少完成一个真实巡检面**，`exit clean` 必须由本 run 巡检证据（巡了哪个面、结论如何）支撑，禁止未巡先退。

**同日重复治理 run 的轻量化**（`repeat=true`，即当日 7 透镜均已有全量结论时）：轻量化只免「重复」，不免「扫描义务」——①增量窗口**有代码交付**时，巡检聚焦**增量**（只扫自上次治理 run 以来新合并的 PR `git log --since=<上次治理 run 时间>` 与其触达面，跳过与同日前次 run 结论重复的全量项），增量巡即本 run 巡检面；②增量窗口**空或仅 docs PR** 时**禁止直接 exit clean**——回落 `stalest` 透镜做全量巡检（找事做义务，#1348）。README 记账照常执行（攒批评论至 readme-backlog issue，见下文本节；无 open docs PR 即不产生）；无新 finding 时 `exit clean` 不开 docs PR（§8 变体收尾）——但 exit clean 的前提永远是①或②至少完成其一。`repeat=false` 时**禁止轻量化**——本 run 对选中透镜（当日尚无全量结论）做全量扫描，即使同日已有多次治理 run（#1303：2026-08-29 实测 18 轮治理在透镜号用尽后全部退化为 baseLens 增量巡，PM/UIUX/安全/美工透镜全天零产出——「透镜号用过」不构成全量项豁免依据）。当日 20 个治理 run 全 LENS=2 且结论高度重复的空转（2026-08-28 实测）由此收敛：轮换保证角度不重复，轻量化保证代价不重复，stalest 回落保证饱和后仍有新鲜角度。

| LENS | 透镜 | 扫什么 | 产出 issue 形态 |
|---|---|---|---|
| 0 | **PM（产品）** | `git log --since="14 days ago" --oneline` 对照仓库根 `<全局 PRD 文件名>.md`，找产品机会与方向偏移 | problem → user → metric → first-cut AC |
| 1 | **UI/UX（交互）** | 前端 / UI 包（agent 按仓库结构自行识别承载页面与组件的目录）：组件不一致、empty/loading/error 态缺失、可达性（label 关联、对比度、键盘导航）；对照各业务 `spec.md` 的「界面状态矩阵」——文档承诺的状态没实现、或代码有文档没有的状态，都是发现；另做披露面缺口巡检（#1100）：新近交付能力 vs 用户可达披露面（页面入口/帮助页/llms.txt/sitemap）——能力已交付但无任何用户可达说明即发现 | file path + 最小复现 |
| 2 | **架构** | 分层是否被绕过（跨包直连）、重复造轮子、循环依赖、`packages/*` 边界漂移、与仓库根 `<全局技术栈文件>.md` 的一致性 | 现状 → 目标结构 → 迁移第一步 |
| 3 | **工程** | CI 配置腐化、脚本失灵（`start-all` 等）、类型缺口（`as any` 热点）、测试覆盖断层、monorepo 任务图（turbo/pnpm workspace）配置漂移；**测试架构复核（§4.C 防陈旧自检）**——对照当期生态基线复核测试分层/框架选型与 `tech.md` 测试小节的漂移；**文档-实现一致性（#1851）**——抽查 SKILL.md/ARCHITECTURE.md 被改段落与实现双向核对、用例-矩阵对账（spec.md 用例映射 vs 测试文件 `spec:<ID>` 标记）与 [待] 存量收敛趋势、ADR 与现状矛盾 | 文档修订 PR / skill-defect issue |
| 4 | **安全** | 越权（IDOR）、注入、rate-limit 缺失、PII/secret 落日志、前端暴露受控内容（参考 #90 STS、#161 水印的教训） | 攻击面描述 + 修复方向，绝不放 exploit 细节 |
| 5 | **美工（视觉）** | 设计 token 漂移、暗色模式断层、图标风格混杂、品牌规范偏离；对照各业务 `spec.md` 的「视觉约定」——未登记的偏离即发现 | 截图/diff 证据 + 对齐目标 |
| 6 | **业务覆盖** | 对照 `docs/prod/`（§5.1）：README `todo/reject` 项是否有代码偷偷实现了（状态漂移）、`done` 项是否代码已删/改坏、代码里有但文档没有的业务（**遗漏检测**）；场景 ID 用例映射覆盖率盘点（prod-consistency [info] 清单攒批补课，#1751）；`docs/prod/` 不存在时执行 bootstrap/迁移 | 业务名 + 漂移类型 + 双向对齐建议 |

每个透镜单次 run 开 ≤ 3 个 issue；LENS=6 的状态漂移还要顺手改对应业务 `prd.md` 并在 issue 中注明（走 §6 文档 PR）；README 部分**不顺手改**——按本节攒批规则评论记账到 readme-backlog issue。**每个发现开 issue 前先去重**（`governance-preflight.mjs --dedup`，非零=已存在，跳过并记日志 `dedup: finding '<name>' already tracked`）。finding 用 `templates/finding-issue.md` 模板（或 `.github/ISSUE_TEMPLATE/finding.md`）。治理发现由 agent 提出——一律 `--label "origin/ai"`（§3.4 的自审 + 通知规则同样适用）。

**每次 run 叠加资深工程师巡检（强制）**：先执行 `node "$SKILL_DIR/cli/idd.mjs" install` 确保组件依赖就绪，再运行项目配置的验证/审计命令；无 `.agents/idd.json` 时沿用 `pnpm lint --max-warnings=0`、`pnpm test -- --coverage`、`pnpm audit --audit-level=high`。TODO/FIXME/HACK grep 照常执行（命令清单见 `scripts/governance/governance-preflight.mjs` 注释）。

**README 总文档攒批（#1435，#453 单写者的攒批形态）**：治理 run 是 `docs/prod/README.md` 的**唯一写者**，但**不再每 run 落盘**——改为「评论记账 → 阈值触发单 PR 批量落盘」，消灭轻量化增量巡只补记 1 笔也开完整 docs PR 的噪音：

- **记账**：每轮治理 run 把待记条目（①变更日志补记——自上次以来合并的交付，从各业务 `prd.md` 状态段/PR 标题摘录；②表行对齐——业务状态行与 `prd.md` 漂移）按**记要规则（#1757）**过滤：变更记录只允许三类内容——**要点**（交付/裁决/新约定 + issue 号）、**关注点**（偏离/风险/遗留/新 finding/语义收窄）、**需要更新的点**（文档/配置/流程随之变更处）；**例行验证通过态禁止入账**（lint 0 警告、audit 无高危、测试全绿、prod-consistency 通过、anchor ok、TODO 扫描无标记、符号/token/图标零残留等）——它们由守卫与 CI 持续保证，记录不构成增量信息。判据一句话：**删掉这条读者会错过什么？答不出即噪音**。「测试 N 例绿」仅在测试本身是交付主体（新守卫/回归锁定）时记按 `templates/readme-log-entry.md` 模板**评论**到积攒 issue A——label `readme-backlog`（在 §2 领取池排除清单内，不存在时 `gh label create readme-backlog --description "README 变更积攒池（治理 run 评论记账，攒批统一落盘，同时间仅一个 open）" --color "FBCA04"`），标题 `[readme-backlog] README 变更积攒 #<序号>`；**每 run 至多评论一次**（一条评论含本轮全部条目），记账前按 PR 号对既有评论去重，**不 claim**。无 open 的 A 时当场创建（`gh issue list --label readme-backlog --state open` 判空即唯一性守卫）。
- **触发（治理 run 开头的前置检查，任一即本 run 处理）**：未处理条目 ≥20 ‖ `prod-consistency.mjs` 报表行漂移 ‖ A 开启 >7 天。
- **处理（顺序执行，崩溃任何时点只余「旧 A 多活」）**：①先开新 A（正文 = 旧 A 未处理条目清单，注明接续自旧 A——处理窗口内新增评论不丢）；②巡检义务照常（#1348 不豁免）；③摘录全部条目落盘**单个 docs PR**（deliver 传 `gov`；PR body 禁 `Closes #A`——#1089）；④合并确认后显式 `gh issue close` 旧 A。
- **例外（免攒批）**：bootstrap/迁移的结构性 README 变更（§5.1 情形 2/3）走原 docs PR，不记账。
- 认领 run 仍不碰 README（见 §4.A 步骤 6）；唯一写者从「任意治理 run」收敛为「处理 A 的治理 run」——#453 同日级联冲突头号源不复活。

**硬上限：每次 run 开 issue 不超过 5 个**。超出的记入 `$LOG#overflow` 留给下一次 run（有价值的按双轨规则进 deferred 储备池）。治理 run 随后直接跳到 §8。

### 5.1 业务文档体系（`docs/prod/`：总文档 + 模板 + 每业务三件套）——agent CI/CD 的「活体规格」

**目录结构**：

```
docs/prod/
├── README.md              # 业务总文档：全景索引（骨架见 templates/prod-readme.md）
├── deferred.md            # deferred 储备池：有价值但暂不排期的事项，与 deferred 标签 issue 双轨对应
├── template-prd.md        # ← 实际模板在 skill 的 templates/ 目录，bootstrap 时复制过来
├── template-spec.md
├── template-tech.md
├── biz-a/                 # 每个业务一个目录
│   ├── prd.md             # 产品需求（目标/用户/验收/状态）
│   ├── spec.md            # 详细设计/流程
│   └── tech.md            # 技术文档（技术栈/表/字段/接口/配置）
└── biz-b/…
```

三份模板正文在 `templates/template-{prd,spec,tech}.md`（只有标题骨架，内容一律由具体实现的 agent 填充）。**spec 模板的核心交付物是场景行为矩阵**：每个功能一张表，行 = 场景（角色 × 状态 × 时序：游客/普通用户/管理员 × 正常/边界/异常 × 首次/重复/并发），列 = **ID**、场景、前置条件、预期行为、异常与降级、**用例映射**。不必穷举，但每个功能的**角色差异、配额/权限边界、并发重复**三类必须有行。实现与测试逐行对照——测试用例与矩阵行一一对应；评审时新场景先加行再写代码。**场景 ID 规则（#1751）**：ID 形态 `<SEG>-<SEG>[-<SEG>...]-NN`（大写段+两位数字尾段，如 `PAY-NOTIFY-01`），一经分配**不可复用、不可重排**——删行即删 ID，新行只追加新号；测试文件内用行注释 `// spec:<ID>` 标记所覆盖场景，`prod-consistency.mjs` 双向对账（悬空标记强制红；行缺映射输出 [info] 清单由 LENS=6 攒批补课，不挡 CI）。**tech 模板的选型必须列 ≥2 个候选对比**（例外：小改动可写「n/a — 小改动，无选型空间」）；spec 的决策记录同理（例外同前）。**决策记录无候选比较视为无效记录**。

**状态×角色正交矩阵的增量设计纪律（#1539 沉淀，实证形态：TAKEDOWN 素材对作者泄漏——原始设计给了「作者自见全部状态」，增量状态 TAKEDOWN 直接复用该条款，无矩阵行、无边界评审，直到用户回归才暴露）**：凡实体带**状态机**（枚举值随生命周期增长：如素材 PUBLISHED/REVIEW/DRAFT/TAKEDOWN）且行为随**角色/视角**分化（可见性/可操作性），必须维护一张**状态×角色正交总纲矩阵**（如 `docs/prod/assets/spec.md`「素材可见性状态×角色矩阵」）。纪律三条：

1. **先加行再写代码（原始设计与增量设计同责）**：新增枚举值、新增状态跃迁、新增公开消费端点（端点=矩阵的一列）、新增角色=任一维度增量，AC 必须引用矩阵行——「补了哪行/改了哪行/回归了哪些既有行」写进验收清单；矩阵没动的实现视同场景矩阵漂移（评审 ⚠️ 档）。
2. **测试与矩阵行一一对应 + 既有行回归**：每个矩阵行至少一个执行级测试用例（文件内用例名带场景 ID，如「PAY-NOTIFY-01 验签失败：FAIL 应答不结算」——#1751 起 ID 取代脆弱的行号位置锚）；增量改动**不仅要测新增行，还要锁定被增量条款波及的既有行**——增量条款（如「作者自见」）被收紧/收窄时，原等价类的边界值（作者本人、其他用户、未登录 × 各状态）逐格回归，防止「新增状态正确、既有状态被连带破坏」的静默回归。
3. **语义收窄须显式裁决**：改动某格行为（如收回作者对某状态的可见权）= 能力收窄，AC 里写明被收回的行为去向（如作者侧知情迁往自查视图）并在 `prd.md` 状态段留裁决记录——不许只改代码不改矩阵、只改矩阵不留痕。

**域内主题索引与检索纪律（#1751）**：

- **主题索引**：各业务 `prd.md` 头部（状态行之后）维护「主题索引」小节——每行 = 一个**能独立成搜索词**的主题（如 credits 域的「支付渠道」「退款」），列 = 主题 | 锚点（spec 小节链接/场景 ID）| 关键词 | 场景 ID。**只放指针与关键词，不放行为描述**——行为契约的唯一事实源是 spec 场景矩阵，索引写行为即双源漂移。认领 run 新增主题随功能 PR 在此加行；模板见 `templates/template-prd.md`。
- **检索顺序（文档优先）**：业务问题检索路径 = `docs/prod/README.md` 定位业务域 → 域 `prd.md` 主题索引定位主题 → 场景 ID 直达 spec 矩阵行为契约 → 仍有疑问才读代码验证（代码是**行为终审**）。适用面：答疑、方案评审、行为裁决**文档优先**；认领 run 改代码前只读本 issue 涉及的场景段（场景 ID 支持局部读），不要求通读全矩阵。
- **忠实代码（沉淀纪律）**：写/改文档时，行为描述必须来自**已验证的实现事实**（读过实现/跑过测试/复现过行为），不凭设计意图补「应该如此」；文档与代码冲突时改文档对齐代码——若代码本身是错的，开 issue 修代码，不许让文档将就错误实现。

**每业务三件套的职责**：

| 文件 | 回答的问题 | 生命周期 |
|---|---|---|
| `prd.md` | 为什么做、给谁做、验收标准是什么、当前状态（done/wip/todo/reject 的**权威持有者**） | 活体——状态与裁决记录随 PR 更新（**按记要规则 #1757**：只记要点/关注点/需更新点，例行验证通过态不入账） |
| `spec.md` | 完整业务流程（主流程/分支）、数据模型、接口契约、边界异常、交互 | 设计期定稿，实质偏离时在「决策记录」追加，不静默改正文 |
| `tech.md` | 技术栈、代码在哪个包、**用了哪些表/加了哪些字段**、接口实现位置、配置项与迁移、**测试架构（框架/环境/分层归属/运行命令，§4.C 文档自治的承载位）** | 活体——涉及表结构/接口/配置/测试形态的 PR 必须同步 |

`README.md`（总文档）是地图：每业务一行（名称 + 状态 + 三件套链接 + 一句话流程），加阶段规划与变更日志。状态与各业务 `prd.md` 头部严格一致，冲突以 `prd.md` 为准。**README 由治理 run 单写、攒批落盘**（#453/#1435）：认领 run 只写业务三件套（`prd.md` 状态段承载变更条目），表行/变更日志的漂移由治理 run 评论记账到 readme-backlog issue、阈值触发单 PR 收口（机制见 §5 攒批节）。

**deferred 储备池 `deferred.md`（双轨制）**：收纳已识别但**暂不排期**的事项——后续功能想法、待验证假设、跨业务全生命周期缺口。与业务状态的关系：`todo`（后续会做）≠ `deferred`（有价值但暂不排期）≠ `reject`（经评审否决）；也与 §2 领取池区分——未排期 vs 可领取队列。**记录规则（双轨）**：发现此类事项 → ①记入 `deferred.md`（分类 + 一句话理由），②**同时开 issue**（`--label "deferred" --label "origin/ai"`，正文含价值与启动条件）——issue 是工作流第一公民，只在文档里记的事项会被循环漏掉。`deferred` 标签表示储备项：主池空时按 p0→p1→p2→无标签落入领取池，认领时摘标；标签不存在时先 `gh label create deferred --description "有价值但暂不排期（docs/prod/deferred.md 同步登记）" --color "C2E0C6"`。**提前启动**：`/idd —target "#N"` 点名仍可插队解锁。启动后从 `deferred.md` 移除并在 README 变更日志记一笔（走 §5 攒批记账，由后续治理 run 落盘）；LENS=6 定期双向回顾——文档与 issue 逐条对齐（文档有 issue 无 → 补开；issue 有文档无 → 补文档），过时的标 `reject` 注明原因后关 issue、移除条目。

**第 0 层——全局输入文档（上游，不属于 `docs/prod/`）**：仓库根 `<全局 PRD 文件名>.md`（产品方向——README 阶段规划来源、§4.0「PRD 对齐」维度、LENS=0 依据）与 `<全局技术栈文件>.md`（全局技术选型约束——各业务 `tech.md` 的选型必须落在它范围内）。下层与上层冲突时上层胜出，作为 §4.0 的 🛑 档输入。

**Bootstrap 与迁移规则**（governance run 或首个涉及该业务的 claim run 执行）：

1. **`docs/prod/` 已存在** → 照常读写，不重建结构。
2. **不存在，但项目内有类似文档**（`docs/specs/*.md`、`docs/api-protocol.md` 等）→ **迁移**：按业务域拆分到 `docs/prod/<biz>/`；一份原文只对应一个业务就直接搬为该业务的 `spec.md`（或按深度归 `prd.md`），跨业务的拆开。**保持原文一字不改**；缺的小节按模板补空标题待填，不凭空编造。原文件删除前留「已迁移至」指引或同 PR 删除并在 README 变更日志记一笔；**迁移与内容补充分两个 PR**，迁移 PR 只搬不改。一次 run 只迁移一个业务域。
3. **不存在且无类似文档** → 全新 bootstrap：README + deferred.md + 从 `templates/` 复制三份模板 + 从代码走读识别业务域建目录（`prd.md` 状态先标 `todo`）。
4. **（通用）迁移/生成后，必须在项目根 `README.md` 引用 `docs/prod/`**——加「业务文档」条目（链接 + 一句话说明）；已有文档章节就并入，没有则合适位置新增。

**每类 run 对它的义务**：

| Run 类型 | 义务 |
|---|---|
| §4 claim run（功能类） | 动代码前读该业务 `spec.md` 与 `prd.md` 核对流程与状态，新场景先补进矩阵再实现；测试与矩阵行一一对应。实现后**同 PR 更新**三件套（变更条目入 `prd.md` 状态段；不碰 README——见 4.A 步骤 6 / #453 单写者） |
| §4 claim run（bugfix 类） | 修复后核对 `spec.md`「边界与异常」是否写漏了该场景；漏了就补，不许只改代码 |
| §5 治理 run（每次） | README 攒批记账（评论到 readme-backlog issue，#1435）+ 达混合阈值时单 PR 落盘 + `prod-consistency.mjs` 校验 |
| §5 LENS=6 | 双向对齐（状态虚标/遗漏/`reject` 复辟）+ README 链接有效性 + deferred 储备池回顾 + bootstrap/迁移 + 根 README 引用核对 + **agent 入口文档锚点核对**（见下节）；跑 `scripts/governance/prod-consistency.mjs` |
| §1 / §6.4（关闭前） | 关 issue 前核对 `prd.md` 状态已落到 `done`（或 wip + 遗留清单）——文档没同步就不许关（README 表行漂移归治理 run，不阻塞关闭） |
| 任何 run 的 §4.0 | 该业务 `spec.md`/`tech.md` 是评审依据（见 §4.0） |
| **任何 run（§4 步骤 6 与 §5 治理时）** | **agent 入口文档锚点检查**（见下节）——缺失即本 run 自动补齐，不等专门的 run |

一致性检查脚本：`node "$SKILL_DIR/governance/prod-consistency.mjs"`（状态标记 + 链接有效性 + 场景 ID ↔ 测试标记双向对账（#1751）自动查；代码锚点与 reject 复辟按脚本内注释由 agent grep 抽查）。

### 5.2 agent 入口文档锚定（CLAUDE.md / AGENTS.md 自适应注入）

**问题**：不走 idd 的普通会话没有入口被告知「业务文档以 `docs/prod/` 三件套为准」，agent 只能从代码/env 反推，与既有裁决相左时无人纠偏。入口文档是唯一兜底提示位，由 idd 维护。

**注入目标**：脚本直接探测仓库根固定文件名 `AGENTS.md` / `CLAUDE.md`，有则注入、都有都注入、都没有跳过（exit 0 记 skipped，不造文件）。其他入口形态暂不考虑。

**幂等锚**：注入文本固化在 `scripts/governance/anchor-entry-docs.mjs`（agent 不手写、不消耗 token 判断），脚本处理三态——标记存在且与固定块一致 → 不动；块内漂移 → 原地替换（块外一字不碰）；标记缺失 → 追加文件末尾。标记不成对 → exit 1 报残缺，人工清理后重跑。块文本四要素：docs/prod 路径、三件套职责、冲突以 prd.md 为准、README 总地图链接（模板只引用 `docs/prod/` 这一本 skill 自有约定，§9.1 红线禁项目特定路径）。

```bash
# 在 run worktree 根执行；改动随本 run 的功能/治理 PR 交付
node "$SKILL_DIR/governance/anchor-entry-docs.mjs" "$PWD"   # 输出 <injected|updated|ok|skipped|error>: <file>；error/残缺非零退出
```

**检查时机**（一次脚本调用的代价）：§4.A 步骤 6 / §4.B 同步业务文档时随功能 PR；§5 治理 run 每次随治理 docs PR；LENS=6 列入巡检。

**迁移自举**：skill 复制到新项目后，首个 run 按上述时机调用即自动长出锚点——`docs/prod/` 未 bootstrap 的项目也先注入，bootstrap 后块文本随 skill 版本更新。

---
