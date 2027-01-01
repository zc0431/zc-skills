---
name: idd
description: 注册斜杠命令 /idd——面向任意仓库的无人值守、单次执行 GitHub issue 分诊 + 代码治理循环。当用户或调度器输入 /idd、说「找点活干 / 去干今天的活 / 认领一个 open issue / 跑一轮 issue 分诊」，或直接提功能需求（如「添加xx功能」，视为 —target）时使用。认领优先级最高的未分配 issue 按 spec 或自拟 PRD 执行交付；领取池为空时回落轮值治理巡检（PM/UIUX/架构/工程/安全/美工/业务覆盖）并维护 docs/prod/ 业务文档体系。支持 `/idd —count N`（CLI 或 `IDD_COUNT=N` 环境变量）在本会话内串行连续处理多个 issue，避免每跑一个就开新会话；**缺省不限数量——连续跑到领取池空（或会话上下文告急）为止**；用户显式指定 N 时才按数量执行（1≤N≤5，>5 拦截提示拆分会话）。run 期间绝不向用户提问。
---

# idd —— Issue-Driven Development（IDD）

**IDD（Issue-Driven Development，issue 驱动开发）**是本 skill 的方法论名：一切工作由 issue 驱动、以 issue 闭环为交付单位（分诊 → 认领 → 交付 → 关单/落账）。命令与目录统一为 `/idd`；机制核心是 **issue 驱动的交付闭环**——每个 issue 进出一次完整循环（认领 → 实现 → 验证 → 归档）；粒度上按「粒度经济」裁决（§4.0/§6 合并交付契约）：强相关多 issue 可合并为一个 PR 一次闭环交付，杜绝零碎 PR 烧 CI。

本仓库自动化 issue 分诊的**唯一**入口。斜杠命令 `/idd` 归本 skill 所有。调度器每次调用执行**一个完整循环**。

**工程代码全部下沉在同级 `scripts/` 与 `templates/`**：本文只保留决策逻辑与每个脚本的调用契约（何时调用、传什么、输出什么）。修改流程行为 = 改脚本；修改决策规则 = 改本文。

## 触发契约

| 调用方式 | 行为 |
|---|---|
| `/idd` | 无人值守循环。不提问。必写运行日志。 |
| `/idd —target "<文本>"` | 同上，且调度器下发的目标覆盖领取池顶部的选择。**issue 引用形态**（`#N` / `123` / issue URL）直接锁定该 issue（输出裸 issue 号——用 `N=$(node … pick-issue.mjs "#<目标 issue 号>")` 捕获，**勿 eval**，eval 裸号会当命令执行报 127）：已关闭 → 报错退出；in-progress/有 assignee/不可领标签 → 评论报告 + @仓库 author 后退出（点名不抢锁）；正常 → 直接认领。**文本形态**：匹配已有 open issue（标题/正文）；无匹配则**从该文本创建** issue（enhancement 桩，agent 回填验收标准）并认领之 —— 例如 `/idd —target "添加xx功能"` 直接成为一次认领的功能 run。 |
| `/idd —count N` 或 `IDD_COUNT=N /idd` | 批量串行：同会话内连续处理多个 issue；**用户显式指定 N 时按数量执行（1≤N≤5；>5/0/负数/非整数由 agent 拦截——boot log + stderr 报错退出，无脚本校验）**；**未指定时缺省不限——连续跑到领取池空（或会话上下文告急）为止**，不因固定次数强行中断会话。CLI 形式优先于环境变量。每次走完整 §0→§8 循环，领取池空即治理一次后早退，治理算一次有效迭代。详见「批量执行契约」。可与 `—target` 同存：target 锁第 1 次。 |
| 直接说「找点活干」/「triage the backlog」/「认领一个 open issue」/「去干今天的活」 | 等价于 `/idd`。 |
| 直接提功能需求 —— 「添加xx功能」/「加一个xx功能」/「给xx加个xx」 | 等价于 `/idd —target "xx功能"`：无匹配 issue 则自动建 issue（§2）并认领执行。**区分意图**：只有当用户表达的是「要这个功能被做出来」的需求时才走此路径；若上下文明确是要本地直接改（如正在 review 某 PR / 排查某 bug 中顺带提出），按普通开发任务处理，不进本循环。 |
| 直接说「一次跑 3 个」/「连续处理 3 个 issue」/「今天解 5 个」/「把今天的事都做了」 | agent 解析后等价于 `/idd —count N`（N = 对应数字，>5 拦截报错并提示拆分会话或降低数字）。 |
| 直接说「一个 PR 修掉 #A #B」/「这两个一起修，一个 PR」/「合并交付」/「别拆两个 PR」 | **合并交付形态**（§4.0「合并交付契约」）：多 issue 单分支单 PR；主 issue 走 claim.mjs 正常认领，次 issue 手工补认领标签（见契约表），PR body 多 `Closes`，finalize 主 issue + 显式关次 issue。**与 `—count` 的区别**：count = N 次完整循环 N 个 PR；合并交付 = 1 个 PR 承载多个 issue，仅限同改动域强相关项。 |

`/idd` run 期间**绝不**向用户提问。调度器是调用方，它无法回答。

**章节编号即执行顺序。** §5（治理）是 §2 发现领取池为空时走的分支；§7（护栏）可在任意环节触发。

## 批量执行契约（多 issue 串行循环，可选）

`/idd —count N` 多 issue 串行循环——**全文见 [BATCH.md](./BATCH.md)**（何时加载：触发契约带 `—count` 时）。单次 run 不需加载本册。

## 部署形态

| 防御层 | 单机单 agent | 多机 / 并行 CI |
|---|---|---|
| 本地 run 存活锁（§3.1） | per-run 活跃锁，**不互斥**（认领 run 已 worktree 隔离，同机并行共存）；起含 pid.json 活性判定 + 并发上限门禁（§3） | 同左——活跃锁计数跨机各自独立；cron 清扫只删不活跃的锁 |
| 认领标记 + 重试（§3） | 保留 | 保留 |
| GitHub label 仲裁（§3） | 保留（代价低） | **必需** —— 唯一的认领锁（跨机） |
| 恢复清扫（§1） | 保留 | 保留 |
| Cron 陈锁清理 | 跳过 | 保留但**只删不活跃的锁**（先验 pid/心跳再删，活跃 run 的锁不可碰；`git worktree prune` 与陈尸 `../<prefix>-run-*` / `../<prefix>-<purpose>` 目录删除不变——Windows 文件锁可令 run 末清理半途而废） |

## 部署形态补充：单机唯一 + 进化路径

1. **单机唯一实体**：本 skill 在一台机器内只允许存在一份实体；多仓/多处需要时经全局配置或软链接分发，禁止复制出实际副本——副本各自漂移即分叉。安装态约定（写约定不写死路径）：项目安装态为宿主仓库相对路径 `.agents/skills/idd/`；全局分发态为 `~/.agents/skills/idd`（软链）；实体 clone 位置各机可不同，脚本运行时以 `SKILL_DIR` 自解析为准，文档与代码禁止硬编码绝对路径。
2. **进化路径是 run 内的一次决策，不是机械规则**：每次改动先判定唯一权威副本在哪——改动落在仓库就 commit/push 该仓库上游；只存在本地就更新本地；跨仓库同步（孪生）必须双向回灌。判定有歧义（多处副本都已漂移、归属不明）时向调用方陈述事实并显式确认，不得默认选一处了事。
3. **方案选取先尽调、重时效、留痕**：选定型方案/依赖/技术前必须做好尽调——对照官方一手来源核实现状，注意时效性（库与 API 迭代快，检索结果可能是过时版本；以调研时刻的最新事实为准并注明取证日期与适用版本），不凭训练记忆或陈旧文章定案。方案优先级：行业标准/官方规范 > 社区认可最佳实践 > 自拟方案；**否定调研优先方案改用自拟时，否定理由与证据必须留痕在方案调研章节，不能无记录**。run 内落地契约（沉淀文档强制「方案调研」章节、不调研写 `n/a（理由）`、finalize-log 机检）见 EXEC.md §4.0。

---

## CLI 与项目配置

所有阶段统一经 `scripts/cli/idd.mjs` 调用；底层脚本保留给兼容与测试，LLM 不再记忆分散的脚本名。

```bash
node "$SKILL_DIR/cli/idd.mjs" config init   # 生成 .agents/idd.json
node "$SKILL_DIR/cli/idd.mjs" config show   # 查看解析后的配置
node "$SKILL_DIR/cli/idd.mjs" config check  # 校验组件与依赖就绪
node "$SKILL_DIR/cli/idd.mjs" install       # 按组件安装
node "$SKILL_DIR/cli/idd.mjs" verify        # 按配置验证
```

`init` 的脏树/WIP worktree 兜底只负责装配，不重复安装依赖；claim 会启动组件化后台安装，治理或复用路径在首个依赖步骤前显式执行 `idd install`。

项目级 `.agents/idd.json` 只描述组件路径、install/ready/verify 命令和运行上限；构建细节仍留在 package manifest、pyproject、Makefile 等项目原有文件中。完整配置与 LLM 填写规则见 **[CONFIG.md](./CONFIG.md)**。

## 0. 启动（每次 run；批量模式下每 i 都跑完整 init-run——详见「批量执行契约」第 1 条）

**批量模式 agent 责任**（IDD_COUNT 落地后）：agent 在 `/idd —count N` 入口处 export `IDD_BATCH_I=1` `IDD_BATCH_N=N`；**每 i 起点**（切换 i 前）`export IDD_BATCH_I=$((当前+1))`，再 `eval "$OUT"` 触发 init-run。init-run 自动透传到 per-run env 文件，下一次调用恢复 i 的 BATCH_I 值——bash 用 `eval "$(node "$SKILL_DIR/claim/dump-sh.mjs" idd-env-$RUN_ID.json)"`，PowerShell 用 `Get-Content idd-env-$RUN_ID.json -Raw | ConvertFrom-Json | %{ Set-Item "Env:$($_.Name)" $_.Value }`（JSON 格式 + per-run 权威源）。

```bash
# init-run 必须字面路径调用（SKILL_DIR 由它导出；cd 进 worktree 后相对路径失效）。两步走防吞早退退出码：
OUT=$(node .agents/skills/idd/scripts/cli/idd.mjs init) || exit 1
eval "$OUT"
idd_cleanup() { [ -n "${LOCK:-}" ] && rm -rf "$LOCK"; }
trap idd_cleanup EXIT
[ -n "$WORKTREE_DIR" ] && eval "$(node "$SKILL_DIR/claim/enter-worktree.mjs")"
node "$SKILL_DIR/cli/idd.mjs" cleanup "$LOCK" "$WORKTREE_DIR"   # run 结束幂等收尾
```

收尾守卫（红灯 ≠ 工作作废）：`guard.mjs verify-loop` 连红 3 轮拦截退出时会落 per-run 红灯标记（`<LOG_ROOT>/verify-red-<RUN_ID>`）；cleanup.mjs 看到标记即**拒绝收尾**（锁与 worktree 都保留——verify 3 次仍红按 §6.4 属本 diff 继续修，worktree 留给自愈/下 run 接手/§1.3 mtime 兜底）。所有回收路径（cleanup/finalize/sweep）删除 worktree 前都会把未提交 diff 存档到 `<LOG_ROOT>/orphan-diff-<RUN_ID>.patch`，未跟踪与二进制文件整拷贝到 `<LOG_ROOT>/orphan-untracked-<RUN_ID>/`（预算 `IDD_ORPHAN_ARCHIVE_BUDGET_MB`，默认 100MB）。确认红灯工作确实作废时，设 `IDD_CLEANUP_FORCE=1` 重跑 cleanup 显式覆盖。**不要**在 verify 红灯后直接调 cleanup 收尾——红灯 ≠ 工作作废（实录事故：40 分钟未提交工作连 worktree 一起被删，见 FAULTS.md）——等 PR 交付后 finalize 终态收尾。

多调用驱动铁律：**禁止**逐 Bash 调用挂 trap（shell 即退会误清 worktree/锁）、**禁止** source 共享指针 `idd-env.json`；每次调用前从 per-run 权威源恢复 env——`eval "$(node "$SKILL_DIR/claim/dump-sh.mjs" "<LOG_ROOT>/idd-env-$RUN_ID.json")"`（PowerShell/Node 形态与机制注解见 ARCHITECTURE.md；run 系脚本已内置自校正）。**上下文中丢失本 run 的 RUN_ID 时，禁止从共享指针或任何 `idd-env-*.json` 推断身份**——并行 run 的身份不可互借（F-15），唯一正确动作是重新 init-run，旧 run 由 recovery-sweep 收尸。
**cwd 铁律（多调用驱动常态）**：harness 的持久 shell 会把 cwd 停留在 run worktree；finalize/cleanup 删除 worktree 后，若 cwd 仍指向其中，下一次 Bash 调用将 `spawn ENOENT`（agent 整体失去执行能力，实测事故）。因此：①每次 Bash 调用前显式 `cd` 到目标绝对路径（推荐主检出根）；②finalize/cleanup 之后的第一条命令必须是 `cd <主检出绝对路径>`；③run 中途每条命令也应带 `cd "$WORKTREE_DIR"` 前缀，不依赖上一条调用的 cwd 残留。

机制注解（SKILL_DIR worktree 副本优先/自举自愈、指针与 per-run env 双文件、owner 绑定、归属 fail-fast、worktree 回收时序等设计脉络）见 **[ARCHITECTURE.md](./ARCHITECTURE.md) §启动契约机制注解**——改契约前必读，run 中不需要。

脚本职责：前置检查（**严禁 bare 机检**——`isBareRepo()` 命中即 fail-fast 见 §7、fetch upstream/origin、`gh` 自举+登录检查、仓库确认、local git 身份覆盖检查——local 覆盖 global 真人身份即 fail-fast 指引人工移除，不自动改写）、生成 `AGENT_ID`/`RUN_ID`/`START_TIME` 并 export、限流检查（<50 余量则写 boot log 早退）、**主检出快照**（人机隔离——`captureMainCheckoutState()` 落盘 `<LOG_ROOT>/main-checkout-<RUN_ID>.json`，cleanup.mjs 收尾 `diffMainCheckoutState()` 比对漂移，见 §7）。**脏树不退出、绝不自动 stash**：脚本会把本次 run 迁入基于 `upstream/main` 的一次性 worktree（输出 `WORKTREE_DIR` 非空时，调用方 `cd` 进去——分支 ref 保留，日志/锁仍写主检出的 `$LOG_ROOT`）。这是**所有 run** 的脏树/WIP 兜底；认领 run 的 worktree 隔离另由 §3.5 保障——干净树时在那里新建 run worktree，脏树时直接复用这里迁入的；装配出口自检（.git 文件 + worktree list 注册 + 根 manifest——半装配先清理残骸原地重试一次，重试仍失败才 stage 失败回收，不流入调用方）；装配器全程剥 GIT_* 管道变量（并行 run 的 GIT_DIR/GIT_WORK_TREE 残留会把 add/install 劫持到别仓/半装配态）；claim 成功路径另有消费方视角边界断言兜底。**worktree 自动 cleanup 由 init-run.mjs / finalize.mjs 的 exit handler 兜底**（claim §3.5 失败路径同理；init-run 侧仅在**失败退出**时回收；finalize 侧仅在**合并后的终态**时回收（issue 关闭或打 `delivered`，两者同为终态）——pending/CI 红灯路径 run 未结束不回收，终态外的回收归 cleanup.mjs 幂等收尾，孤儿兜底归 §1.3）——极端情况（进程被 kill/SIGKILL/OOM）由 §1.3 孤儿扫描兜底，cron 可选（陈锁清理 cron 已覆盖）。`upstream` = 真仓（默认由 `gh repo view` 取 `nameWithOwner`；origin 可能是 fork，不作 rebase/PR 基准）。

共用函数（writeBootLog / releaseClaim / winningLabel / claimEvents / assertGitIdentity（ 身份覆盖检测）等）在 `scripts/core/lib.mjs`，各脚本自行 import；父 shell 需要释放认领时调 `node "$SKILL_DIR/cli/idd.mjs" release <N> "<原因>"`。

只读一次以获取上下文（run 中途不要重读）：`CLAUDE.md`（项目约定）、`docs/git-workflow.md`（GitHub Flow——分支/PR/三层门禁，run 的 git 行为基准）、`<全局 PRD 文件名>.md`（产品方向）、`<全局技术栈文件>.md`（工具与依赖）、`docs/specs/`（选中 issue 引用的那些）、`docs/prod/README.md`（§5.1：选中 issue 涉及哪个业务域就读该业务三件套）。

## 1. 恢复（孤儿认领清理 + 跨 run 补关 + 孤儿 worktree/分支/env 兜底）

每次 run 必跑（`recovery-sweep.mjs` 一次完成 §1.1–§1.6 全部分段：孤儿认领释放、merged-PR 补关候选、孤儿 worktree/快照/env/分支清扫——分段细则与事故史见 **[RECOVERY.md](./RECOVERY.md)** 拆册，出现 `close-candidate` 清单或 sweep 异常时加载）：

```bash
node "$SKILL_DIR/cli/idd.mjs" recover
```

**agent 侧唯一决策点**：输出 `close-candidate: issue #N merged-PR #M` 时，逐条核对 AC（PR 描述验收清单 + 抽查 main 实现）+ 确认 `docs/prod/<biz>/prd.md` 状态已同步，**核对通过才 `gh issue close`**；不过（遗留未决）改打 `delivered` 留主管。合并不等于验收通过——绝不为清领取池而强关。配对只认 PR body 的 `Closes/Fixes/Resolves #N`，纯提及不算交付关系。

## 2. 拉取并排序领取池

```bash
NEXT=$(node "$SKILL_DIR/cli/idd.mjs" pick)     # stdout 是裸 issue 号或字面 governance——勿 eval（裸号会当命令执行报 127）
```

- `NEXT` 为数字 → §3 认领；`NEXT` 为 `governance` → §5 治理（读 GOVERNANCE.md）。
- `—target "<文本>"`：`#N` 锁定该 issue（`N=$(node "$SKILL_DIR/cli/idd.mjs" pick "#<目标 issue 号>")` 捕获）；文本无匹配则 §2.2 create-issue 建桩再认领。
- 排序/门控/去重细则见 **[POOL.md](./POOL.md)**（进入 §2 且需人工干预排序或门控判定时加载）。

## 3. 认领并搭建 run 工作区

```bash
OUT=$(node "$SKILL_DIR/cli/idd.mjs" claim "$NEXT" "fix" "<short-slug>" "<目标一句话>") || exit 1  # 用法：claim.mjs <N> <标准CC类型（feat|fix|docs|perf|chore…全集见 lib.RUN_BRANCH_TYPES）> <short-slug> [目标一句话]；分支类型以**目标仓 guard 白名单**为准——skill CC 全集是超集，各仓 ci-guard 可更窄（实证：Action-GO 无 ci），claim 前 fail-fast（细则见 CLAIM.md）
eval "$OUT"    # LOG / BRANCH / WORKTREE_DIR（ISSUE_N 自动落账 per-run env，不在 stdout）
```

- 脏树/WIP 由 claim 迁入一次性 worktree（§0 兜底），干净树新建 run worktree——agent 全程只在 worktree 内写。
- 归属/锁语义：`creator:` 建者锁、`holder:` 系列锁（只认活跃持有，幽灵兄弟不锁）、点名 `claim:any` 放开——判定细则见 **[CLAIM.md](./CLAIM.md)**（仲裁异常/锁冲突时加载）。

## 4. 执行 —— 选对分支

进入执行先读 **[EXEC.md](./EXEC.md)**（本阶段完整决策契约——方案评审/Spec 驱动/自拟 PRD/UI 验证分层/TDD 红绿，每个实现 run 必读）。

骨架：**§4.0 方案评审**（先**方案调研**——沉淀文档强制章节，不调研也要写 `n/a（理由）`；再 🔴 拦截面逐项过——**必含副作用三问：会引入什么副作用 → 处理掉的收益 → 不处理的影响**，产出 PRD/spec + 方案评审日志小节）→ **§4.A**（issue 带明确 AC 走 spec 驱动）或 **§4.B**（无 spec 自拟 PRD，按模板落 `docs/specs/`）→ 实现（TDD：先红灯 `idd tdd-red -- <测试命令>`（命令按技术栈由 LLM 传入），再实现转绿；部署链改动先本地同构预检）→ 验证（`idd verify` ≤3 轮；UI 交付按 §4.C 分层，L1 确定性断言 + L2 截图走查）。

### 4.0.1 合并交付契约（多 issue 单 PR owner 裁决）

**判据（全部满足才可合并）**：①同改动域（同一业务/同一缺陷族）；②同 CI 验证面（一轮 CI 能同时验证全部交付）；③各 issue 独立可验收（AC 互不依赖对方的"部分完成"）。不同业务域、风险等级悬殊（护栏豁免类 vs 常规）、需要不同评审人的**不合并**——省 CI 不得破坏可回滚性。

**流程**：

1. **认领**：主 issue（通常体量最大或最先提出）走 §3 `claim.mjs` 正常认领（worktree/分支以主 issue 建）；次 issue 由 agent 手工补认领标记（与 claim.mjs 打标一致）：
   ```bash
   gh issue edit <次N> --add-label "ai-claimed,ai-claimed-by-$AGENT_ID,in-progress" --add-assignee "@me"
   gh issue comment <次N> --body "并入 <主N> 合并交付（同改动域，单 PR 省 CI）——交付 PR 见主 issue"
   ```
2. **实现**：同分支同工作面；各 issue 的 AC 独立成清单、独立核对（互不借用）。
3. **交付**：PR 标题锚主 issue `(#主N)`；**commit 分 issue 立仓（owner 裁决）——一 commit 对应一 issue**，commit subject 挂 `(#N)`，issue→commit→改动点映射逐条写进 PR 描述（同域多 issue 一次处理干净，review 与 revert 均可按 commit 粒度操作）；PR body 必含 `Closes #主N, Closes #次M`（deliver.mjs 会校验主 issue 号一致性，次号由 agent 保证写在 body 中）。
4. **关单**：finalize.mjs 走主 issue（等待/红灯自愈/资源回收全流程不变）；**合并确认后**，次 issue 由 agent 逐条核对 AC + prd.md 状态同步后显式 `gh issue close`（附 PR 链接与 AC 结论评论）——GITHUB_TOKEN 合并不自动关单，漏关即僵尸。
5. **日志**：`## 交付` 段合并写；单行总结以主 issue 号调用 finalize-log，次号写在摘要内（`#主+#次 → …`）。

**禁止**：为省 CI 把无关改动搭车进合并 PR（运私货）——搭车改动出 CI 红灯时整 PR 连坐，回滚半径失控。

## 5. 治理模式（领取池为空）

领取池为空（pick-issue 输出 `governance`）时**加载 [GOVERNANCE.md](./GOVERNANCE.md)**——§5.1 业务文档体系、§5.2 入口文档锚定、LENS 轮换透镜表与治理 run 全流程在其内；主册引用的 §5.1/§5.2/LENS 锚点均指向该册（拆册）。

## 6. 交付并闭环

进入交付先读 **[DELIVER.md](./DELIVER.md)**（commit/PR 文案契约、rebase 机械解、finalize 等待与关单流程）。

骨架：commit（Conventional Commits，`Closes/Refs #N`）→ `rebase.mjs`（三类机械冲突自动解，其余拦截）→ `deliver.mjs` 开 PR（auto-merge 标签）→ `finalize.mjs` 等待合并 + 核对 AC 后关单/落 `delivered`。PR 冲突重推只经 `push-lease.mjs`。粒度经济裁决（多 issue 合并单 PR）见 §4.0 与 DELIVER.md §6.0。

## 7. 护栏（红灯 → 停止；可在任意环节触发）

- ❌ 碰 `.env*`、secret 或 migration SQL → commit 前需人工批准。
- ❌ 单文件 Diff > 500 行 → 拆 PR。
- ❌ 删除文件或改 `.github/workflows/*` → 与用户确认。
- ❌ **能力静默回退**：交付 diff 移除/替换既有用户可见能力（页面/组件/交互模式/入口/端点），且被移除能力既无迁移锚点、也无显式弃用裁决 → 拦截（§4.0 评审漏网时的交付前兜底；处置路径同 §4.0 该维度——补迁移或评论 @主管 裁决，不得静默带过）。删除文件护栏只看「文件」这一物理单位，本条看「能力」这一语义单位——整文件替换式重构必须先盘点删除面内的全部能力逐项归位。
- ❌ 主版本号依赖升级 → 单独 issue、单独 run。
- ❌ **worktree 进出只准走脚本**：`eval "$(node "$SKILL_DIR/claim/enter-worktree.mjs")"` 进入、`--exit` 退出——路径一律取 per-run env 权威源；**通配符/目录名模式/字典序等任何猜测式定位严格禁止**（实证：glob 命中并行 run 工作树误写 + 主检出误删，FAULTS F-13）。同机并行 run 上限经 `IDD_MAX_PARALLEL` 参数化，未设 = 不限。
- ❌ force push、直推 `main`、`--no-verify`、`ai/` 前缀分支（本地钩子拦截）→ 禁止。**例外（脚本强制三条不变量）**：PR 冲突自愈对**本 run 自己的 PR 分支**经 `pushWithLease`（finalize 内部）或 `push-lease.mjs` CLI 的 `--force-with-lease` 重推被批准——①只推自分支显式 refspec；②lease 锚定期望远端 sha（被他人推进必败）；③默认分支（main/master/上游 HEAD 解析值）一律拒绝。绕开脚本裸敲 `git push --force`、对默认分支/他人分支的任何 force、直推 `main` 仍禁止。
- ❌ 改写仓库结构（`git config core.bare` / `core.worktree`、把主检出转 bare、移动或重绑 `.git` 主注册项、对主检出做 `git worktree` 结构手术）→ 禁止。主检出保持普通工作树是「主目录 = 主管、worktree 开发」的物理前提——**严禁 bare**故障案例 F-1，详见 FAULTS.md）。init-run 每次入口 `isBareRepo()` 机检，命中 fail-fast；修复归人工（`git config core.bare false`），agent 绝不自动改写。
- ❌ 在主检出做任何写操作（切分支、改/格式化文件、装依赖、跑 lint/test/build、生成产物）→ 禁止。**人机隔离**：主检出是主人的开发工作区，agent 的合法写面只有 run worktree、`.agents/logs/`（gitignored 主管状态区）与 GitHub（issue/PR/label）——agent 干活人审核，经 PR 交付，绝不现场改主人的工作区（实锤违例形态见 FAULTS.md F-2）。init-run 入口快照主检出（`captureMainCheckoutState()` → `<LOG_ROOT>/main-checkout-<RUN_ID>.json`，根经 `mainCheckoutRoot()` 解析）、cleanup.mjs 收尾比对（`diffMainCheckoutState()`），漂移写 boot log 留痕——人并行编辑亦计入，故**只记录不拦截**，裁决归人。用户明确要求动主检出时例外，须在 `$LOG` 记 `## 护栏豁免`。
- ❌ 需要生产凭证或 PII 的 issue → 记 `
## 拦截` 并退出。
- ✅ **预先批准通道（step 子任务）**：父 issue 裁决段（主管确认的删除清单/CI 改动范围）已明列的「删除文件/改 `.github/workflows/*`」→ 子任务 run 照单执行**不算拦截**，但须在 `$LOG` 记 `
## 护栏豁免: <裁决段引用 + 实际触达范围>` 留痕；裁决段之外的范围仍走原护栏。

任一护栏触发时，把情况写入日志的 `
## 拦截` 小节，不带 commit 退出。用户解锁后下一次 run 可接手。

** agent 兜底决策表（脚本失效时的降级裁决——原则：脚本拦「确定性危险」，agent 兜「脚本自身的不完善」）**

不可豁免（agent 无权绕过，报错讲清楚给人听即止）：bare 机检、body-scan、上表全部护栏、主检出快照漂移——它们拦正确性与安全，有测试覆盖、不依赖环境判断。

可兜底（agent 凭证据降级，**每次兜底必落日志**）：

| 脚本故障形态 | Agent 兜底动作 | 留痕 |
|---|---|---|
| 并发门禁误拦（无活跃 run 却被拦） | 亲测证据：进程列表 + 锁目录 + PID 活性复核，确认误判后调 `IDD_MAX_PARALLEL`（未设 = 不限，FAULTS F-13） | `$LOG` 记 `
## 护栏豁免`（证据 + 理由） |
| 信号量死锁/超时循环（持锁者已死未被 steal） | 核对证据后手动删信号量目录（`~/.idd/` 或 repo 级；物理目录名是工具名清洗非法字符 + hash 后缀，`slotDirName(<name>)` 可复算，busy 报错亦附带路径），重跑该步骤 | 删前记录目录内容（含 pid），删后记日志 |
| 信号量 slot 目录创建失败（`kind:create-failed`——基础设施错误，如盘满/权限） | install-bg/claim 同步回退已自动降级无锁继续（信号量仅吞吐设备）——agent 无需兜底，sidecar/stderr 有留痕即正常推进 | 无（脚本内留痕） |
| 新机制脚本抛错（bug/未处理边界） | 走 §9.1 mid-run patch——修 worktree 内副本 + 回归测试 + 从中断点继续，**不拦截 run** | §9.1 既有留痕 |
| 心跳窗口误判（长静默 run 被判死） | 无需兜底——容差方向安全（少算并发），文档已注明 | 无 |

两条硬约束：①新机制所有失败路径必须「写日志 + 非零退出 + stderr 人话说明」三件套，禁止静默与挂死（`run()` 超时兜底最后一条）；②agent 每次兜底必落日志，无痕偏离视同违例（ 同款哲学）——同一处兜底出现两次即走 file-defect 落账修脚本，让兜底频率收敛到零。

## 8. 运行日志与收尾（每次 run，无例外）

运行日志位于 `$LOG`（§3.5 / §5 定义）。必须包含：`## 目标` / `## 任务` / `## 自定 PRD`（**spec-driven 也必须写**，一行 `n/a（spec-driven）`；自拟 PRD 必含 `### 方案调研` 小节——不需要调研写 `n/a（理由）`，缺小节/裸 `n/a` finalize-log 机检拦截，见 EXEC §4.0）/ `## 交付` / `## 拦截`（**必须存在**，无拦截写「无」或环境项说明）/ `## 单行总结`。finalize-log 机检补充：交付 run 的 `## 测试` 段须逐条「场景 ID→用例位置→结论」；`## 遗留` 非空须带 issue 引用（机检锚点，见 ITERATION §9.2）。

行文规则：issue 标题/正文、PR 标题摘要与描述、commit body、日志、评论一律**用户当前对话语种优先**——本次 run 由何种语言驱动，产物即用何种语言；无对话语种可依（纯 cron/调度器直跑）时回落仓库既有文档语种，仍不可判定则中文。commit 标题保留 Conventional Commits 英文骨架：`<type>(<scope>): <摘要>`（与 commit-msg 钩子规范一致）；代码、标识符、分支名保持英文。绝不叙述过程——只陈述交付了什么、为什么、下一步。数字优先于形容词：「PR, 12 files, +340 / −80」而不是「做了一些改动」。

**收尾后 cwd 归位（多调用驱动强制）**：finalize/cleanup 删除 worktree 后，agent 必须立刻 `eval "$(node "$SKILL_DIR/claim/enter-worktree.mjs" --exit)"` 回主检出（§0 cwd 铁律；若 worktree/env 已回收则 fallback `cd <主检出绝对路径>`），再进行后续任何 Bash 调用与对话收尾——cwd 残留会让下一轮整个 agent 失去执行能力。

**面向用户的分类报告（每次 run 的对话回复末尾强制）**：run 总结不得用纯文本流水账——按处置结果**分类表格**呈现，让主管扫一眼即知全貌（细节留给 issue/PR 正文与 `$LOG`，表格只做导航）：

| 类别 | 对象 | 载体 | 下一步 |
|---|---|---|---|
| 已交付 | <一句话摘要> | PR #N（merged/open） | 无 / 等 CI |
| 已落账 | <一句话摘要> | issue #N | 排期/领取 |
| 遗留 | <一句话摘要> | issue #N（§6.3 引用） | 裁决 |
| 拦截 | <原因一句话> | `$LOG` | 人工解锁 |
| 无产出 | exit clean | `$LOG` | — |

空类别删行；idd 自身的 mid-run 修复（§9.1）单列「skill 迭代」行。**表格之外不重复叙述已入表内容**——超出表格的 prose 只允许写「表格说不清的决策与理由」，且放在表格之后。

**收尾**（单行总结 → 小节校验 → 指标块，按此顺序）：

```bash
node "$SKILL_DIR/cli/idd.mjs" finalize-log "$LOG" "${N:-gov}" \
  "📋 #${N:-gov} → <type>(<scope>) PR #<M|-> | AC <n>/<n> green | 遗留 <count>"
```

契约补充：交付小节的 PR 行先回填真 url 再收尾；若收尾时「## 交付」段仍为占位字样——日志含 deliver.mjs 追加的全行 `Closes/Fixes/Resolves #N` 则自动恢复 outcome=delivered 并回填 prs_opened；否则可显式 `--pr <N>` 覆盖推断；两者皆无时 finalize-log 以非零退出拒绝（不落盘），杜绝静默误判。

若本次 run 没有任何可交付产出（无 issue、治理巡检无事可报），仍要写文件并记 `## 交付: none — exit clean`（单行总结用变体：`📋 exit clean | 0 commits | 0 PRs`）。治理 run 的 exit clean **必须**在 `## 任务` 留下本 run 实际巡检面的证据（巡了哪个透镜/增量窗口、结论如何）——未巡先退违反 §5 找事做义务，是契约违例不是合法收尾。

---

## 分册索引（拆册——按需加载，热路径不读）

| 分册 | 何时加载 | 内容 |
|---|---|---|
| [BATCH.md](./BATCH.md) | 触发契约带 `—count N` | 批量串行循环契约、护栏、metric |
| [GOVERNANCE.md](./GOVERNANCE.md) | pick-issue 输出 `governance` | §5 治理 run 全流程、§5.1 docs/prod 体系、§5.2 入口锚定、LENS 轮换表 |
| [ITERATION.md](./ITERATION.md) | skill 缺陷发现/落账/清扫 | §9 自我迭代（file-defect 唯一入口）、§10 clean.mjs |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | 改动 skill 脚本/契约前 | 分层模型、不变式、场景表 |
| [SCRIPTS.md](./SCRIPTS.md) | 改脚本/排障/查脚本职责时 | 脚本与模板职责速查（参考索引，热路径不读） |
| [RECOVERY.md](./RECOVERY.md) | §1 输出 close-candidate 清单或 sweep 异常时 | §1 恢复分段细则与事故史 |
| [FAULTS.md](./FAULTS.md) | 出现拦截/红灯/异常，判定是否已知故障模式时 | 故障案例册：症状→根因→教训→防线→issue |
| [POOL.md](./POOL.md) | §2 需人工干预排序/门控判定时 | 领取池排序、—target 解析、门控与去重细则 |
| [CLAIM.md](./CLAIM.md) | §3 仲裁异常/锁冲突时 | 认领仲裁、归属/系列锁语义、worktree 装配细则 |
| [EXEC.md](./EXEC.md) | **进入 §4 时（实现 run 必读）** | 方案评审、Spec 驱动/自拟 PRD、TDD 红绿、验证分层 |
| [DELIVER.md](./DELIVER.md) | **进入 §6 时（交付 run 必读）** | commit/PR 契约、rebase 机械解、finalize 关单流程 |

## 脚本与模板索引

全部脚本/模板的职责速查与调用章节映射见 **[SCRIPTS.md](./SCRIPTS.md)**（拆册——参考索引，run 热路径不需要读；脚本文件头注释与 `--help` 为第一权威）。