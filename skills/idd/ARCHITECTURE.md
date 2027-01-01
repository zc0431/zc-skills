# idd 架构设计

本文档是 idd skill 的顶层设计指引：分层模型、核心不变式、机制职责边界、多 agent（同机并行 / 跨机协作）场景下的行为约定。改动任何脚本前先对照本文；本文与实现冲突时，以「不变式」为准修实现，以「场景表」为准补测试。

教训编号（#361 / #363 / #373 / #381③ / #383 / #343 / #415 / #450 / #462 等）指向仓库 issue，是每条设计的实况依据。

---

## 0. 文档定位与迭代约定

**位置**：`.agents/skills/idd/ARCHITECTURE.md`（与 `SKILL.md` 同目录，先看本文再看用法）。

**权威性**：本文档是 idd 自我迭代（任何对脚本、SOP、模板的改动）时的设计基准。每次改动前自查后文 §2 不变式 + §5 场景表——若现有方案不覆盖，扩展本文而非绕过。

**迭代五条铁律**（任何新增设计都必须满足，缺一即重审）：

1. **干净简洁可组合**——每个机制职责单一、表达紧凑；机制之间通过清晰契约衔接（如 sweep 调 removeWorktree、resume 复用 #415 env），不相互替代或复制同一事实；
2. **避免架构冗余交叉**——同一信息只由一个机制承载（如「WT 是否在用」= `git worktree list`，不要同时写心跳 + mtime + lock 引用三份判定）；
3. **避免过度设计**——不为尚不存在的需求预留抽象（如 held 台账、心跳、threshold 都被砍过）；新增机制必须对应一个已发生的真实事故或场景；
4. **场景细分完整无遗漏**——任何改动后 §5 场景表必须更新：新增场景加行；既有行为变化更新对应行；状态列同步标注 [已]/[半]/[待]；
5. **可迁移可复用**——文案与命名约定不得绑定特定 repo/owner/绝对路径（#492）：仓库名由 `worktreeNamePrefix()` 派生（`basename(REPO_ROOT)` 或 `$IDD_WT_PREFIX` 覆盖），owner/repo 由 `repoFull()` 派生（`$IDD_REPO` 或 `gh repo view`）——禁止在脚本/文档/模板里出现 `A-W-C-J/Aideo-Hub`、`Aideo-Hub`、`aideo-hub-prd.md` 之类的字面（示例标记除外）。

**执行**：skill 自我迭代的 PR 描述必须包含「本文档同步更新」段落；评审通过门槛 = §2 不变式不破 + §5 场景表无遗漏 + 五条铁律自检。

---

## 1. 分层

| 层 | 载体 | 管什么 | 不管什么 |
|---|---|---|---|
| **GitHub 仲裁层** | issue label / assignee / PR / timeline | 认领唯一性（`ai-claimed-by-*` 时间戳仲裁）、生命周期（`in-progress`/`delivered`）、交付关系（Closes 关键字配对）、认领归属跨机可查 | 任何本机文件 |
| **本机文件系统层** | worktree / lock / 日志 / 清单文件 | 工作区隔离、清理与回收 | 跨机状态 |

关键认知：**跨机 agent 物理上碰不到你的磁盘**。worktree 的创建与删除永远是本机行为；跨机共享的只有 GitHub 层。「完美清理」在本机 = 文件系统零残留零误杀；「完美清理」在跨机 = 认领状态最终一致。

### 1.1 项目配置与命令层

- `.agents/idd.json` 是项目级薄配置：组件路径、install/ready/verify 命令、运行上限。
- 构建系统细节仍由项目原有的 package manifest、pyproject、Makefile/justfile 管理；idd 不复制构建规则。
- `scripts/cli/idd.mjs` 是唯一 CLI 入口，底层脚本是兼容与测试接缝。
- 安装与验证按组件执行；Node 的 `node_modules` 不再是全局唯一就绪信号。
- 配置缺失时自动探测常见栈；配置存在时以文件为权威，环境变量只做临时覆盖。

### 实施列约定

每条机制标注状态：`[已]` main 已实现 / `[半]` 部分实现缺关键兜底 / `[待]` 设计目标态。代码与文档漂移时以代码为权威修订文档。

---

## 2. 核心不变式

1. **worktree 形态不变式**：任意 run worktree 目录**收敛后**只可能处于两种合法形态——
   ① 注册中的完整 worktree（出现在 `git worktree list` 输出）；
   ② 带 `.del-<ts>` 前缀等待慢删。
   没有第三种形态。`removeWorktree` 中途被 kill 可能瞬时产生「原名半删」过渡态，由 §4.2 步骤 2 保证收敛到 ②；rename 也失败（Windows EPERM）时 `removeWorktree` 返回 `{ok:false}` 留痕交下一轮 sweep 重试（#1841 修订：曾计划的形态③ `.pending-del-*.jsonl` 清单从未落地，按实现现实收敛为两形态——「失败留痕 + sweep 重试」承担原③的兜底职责）。
2. **远端分支删改有界**：本机清理路径对远端分支只有两处合法动作——finalize 终态删除**本 run 自己的**已合并 head 分支（须经 `runBranchGuard`，#1841：`deleteRemoteRunBranch` 无守卫裸删是缺陷形态）；rebase 自愈对本 run 自己分支的 lease 重推（§7 例外三条不变量）。其余一切远端删除均非法。
3. **清扫零误杀（构造保证）**：sweep 只动 unregistered 目录 / `.del-*`；注册中的 worktree 永远不动——存活与否由 `git worktree list` 权威判断，§1.3 回收前必须查询注册表并排除注册项（#1841：旧实现只看 mtime/写入活性不查注册表，红灯保留 WT 被强删是不变式违反），`git worktree list` 查询失败整段 fail-closed 跳过。
4. **GitHub 是唯一跨机锁**：本机 lock 是 per-run 活性标记（心跳 + pid），供并发门禁与 sweep 活锁守卫消费，**不做认领仲裁**；两机争抢同一 issue 永远由 label 时间戳收敛。
5. **认领仲裁只认「当前标签 ∩ 历史 labeled 事件」**（#279/#1841）：标签是权威状态，摘除即出局；每个标签取其**最新** labeled 事件判陈旧（60min 内重认领不被旧事件误杀）。已释放 issue 的历史事件永远不得复活——sweep §1.1 以 `--label ai-claimed` 为扫描种子，故终态/释放路径必须同步摘除 `ai-claimed` 共享标记（#1733 实证：残留即每轮 sweep 空操作 + 重复评论的僵尸循环）。
6. **契约必配 enforcement 路径（#1851）**：LLM 流程的每一环都要回答「它不遵守会怎样」——答「质量下降」即设计缺陷；答「被下一道机检拦截/被审计发现」才闭环。SKILL.md 文字条款只是让遵守变便宜，不是让它发生：关键契约（基线变更声明、风险路由、遗留落账、测试落账）一律配不经 agent 自觉性的机检（scenario-gate / finalize-log / pick-issue 状态机），残余伪造面归治理审计。

---

## 3. run 生命周期

```
init-run ──► claim ──► 实现 ──► deliver(push+PR) ──► finalize ──┬─► 合并+关闭 ──► removeWorktree
   │                        │                                    ├─► CI 红灯 ──► WT 保留待修复
   │                        │                                    ├─► PR 冲突 ──► WT 保留待重试
   │                        │                                    └─► pending  ──► WT 保留待重试
   ├─ 失败(非零退出) ──► exit handler ──► removeWorktree
   └─ 进程被 kill/OOM ──► WT 仍注册中 ──► 由人/后续 resume 显式 removeWorktree
                                             （sweep 不碰注册中目录）
```

| 状态 | worktree 去向 | 谁负责 | 实施 |
|---|---|---|---|
| 运行中 | 保留（注册中） | 不动 | [已] |
| 正常失败（非零退出） | removeWorktree | claim/init-run exit handler | [已] |
| 成功合并 + 关闭 issue | removeWorktree | finalize exit handler（#381③ 守卫 `markRunCompleted`） | [已] |
| CI 红灯 / PR 冲突 / pending | **保留**（注册中） | finalize `process.exit(0)`（冲突=mergeable=CONFLICTING，CI 只跑 PR head 须单独查）；CI 红灯 agent 同 run 可修复推送，冲突归下一次 run/人工 | [已] / [待：stdout 提示 resume] |
| 进程死亡 | **仍注册**，sweep 不碰 | resume.mjs 显式 removeWorktree，或人工处置 | [已] / [待：resume.mjs] |

分支与未推送数据安全见 §5.3 清理矩阵。

关键简化：**CI 红灯保留 worktree** 与 **进程死亡** 在文件系统层面没有区别——两者都是「注册中的 WT + 进程不在了」。这意味着 `git worktree list` 就是判活工具，不需要心跳、不需要 held 台账、不需要 mtime 阈值。resume.mjs 显式清理；不清理就永远保留——磁盘成本由「问题少」+「registered 自然增长可观测」承担。

---

## 4. 机制

### 4.1 认领仲裁（GitHub 层）

- 认领锁 = `ai-claimed-by-<agentId>` label，`in-progress` 为共享生命周期标记；
- 仲裁：最早 labeled 事件胜出，name 打破同刻平局——所有并发 runner 计算结果一致；
- 只认「当前标签 ∩ 历史 labeled 事件」（#279：已释放的旧事件不得复活）；
- 陈旧认领（>60min 无 PR）由 sweep §4.4.1 释放；共享标记仅在无任何认领时才摘，且 `ai-claimed` 共享标记随最后一个 `ai-claimed-by-*` 一同摘除（#1841）；
- [已] #450 claim 前置校验 issue 状态必须 OPEN（CLOSED/MERGED 拒绝并留痕）；
- [已] #415 + #471 + #1289 `writeEnvStateFile` 双写 + `loadEnvStateFile` 自校正：`<LOG_ROOT>/idd-env.json`（共享**纯指针**——只含 per-run 文件名 + 时间戳，不携带 env 键，#1163）+ `<LOG_ROOT>/idd-env-<RUN_ID>.json`（per-run 权威源，跨 run 不串号）。统一 JSON 格式（#1289：.sh/.ps1 双写被 hook 拦截且跨 shell 漂移）；bash/zsh 经 `dump-sh.mjs` eval，PowerShell `ConvertFrom-Json`，Node `loadEnvStateFile` 直读。**禁止 source 共享文件**。所有 run 系脚本（claim / deliver / rebase / finalize / recovery-sweep / pick-issue / guard / file-defect / split-issue / governance-preflight / release）启动时调用 `loadEnvStateFile(LOG_ROOT)` 以 per-run 文件为权威源覆盖 process.env——caller 误 source 共享指针时派生路径指向不存在文件 → ok:false fail-fast 暴露问题。init-run.mjs 是创建者，自身不调用 loadEnvStateFile；cleanup / finalize-log / prod-consistency 不依赖 env，亦不接入。

### 4.2 removeWorktree（lib.mjs）

职责：把一个 WT 从「注册中」转到「等待慢删」。两步降级（#1841 修订：原三步设计的形态③ pending-del 未落地，失败留痕 + 下一轮 sweep 重试承担兜底）：

| 步骤 | 行为 | 失败处理 |
|---|---|---|
| 1 | `git worktree remove --force`（快速路径成功后校验目录真消失，#1422） | 失败进 2 |
| 2 | 剥离既有 `.del-<ts>` 后缀（防嵌套）→ `renameSync(stripped, stripped.del-<ts>)` + `git worktree prune` | rename 也失败（Windows EPERM）→ 返回 `{ok:false}` 留痕，下一轮 sweep 重试 |

**#58 forceRemoveTree（lib.mjs）**：`.del-*` 收尸与孤儿 worktree 删除的底层删除原语。`rmSync(recursive:true, force:true)` 失败且错误码为 EACCES/EPERM 时走平台降级链，不再静默跳过（病灶：root 属主 venv 100% EACCES → 单机 12 目录 14G+ 积压 9 天、sweep 日志 `failed=16` 全静默）：

| 平台 | 降级序列 | mode |
|---|---|---|
| POSIX | `chmod -R u+w` 重试 → `sudo -n rm -rf` 重试 | `chmod` / `sudo` |
| Win32 | `attrib -r -s -d /s` 重试 → `icacls <dir> /grant <me>:(OI)(CI)F` 重试 | `attrib` / `icacls` |

全失败返回 `{ ok:false, error }`（error 含错误码 + 目录名），调用方据此分类告警。`sudo -n` 非交互——无 NOPASSWD 时立即失败不挂起；目标 dir 由调用方限定为 `.del-\d+$` 或已过注册表排除的 unregistered 目录，攻击面与既有 `rmSync(recursive)` 等价。

调用方：
- claim/init-run 的失败路径 exit handler；
- finalize 终态路径 exit handler（`#381③ markRunCompleted` 守卫；#1841 起先过 `cleanupWorktreeGuard` 双重校验——env 串号时拒删别 run 活 WT）；
- resume.mjs 显式清理；
- sweep §4.4.3/§4.4.4 显式清理 unregistered 与 `.del-*`（`cleanupDeferredWorktrees` 与 `sweepOrphanWorktreeDirs` 均经 forceRemoveTree）。

禁止：
- 禁止先 `rmSync` 后 prune（半途死留残尸）；
- 禁止对「未确认 HEAD 可达」的 unregistered 目录直接递归删——先打 `corpse/<name>` tag（§4.4.3）；
- 禁止删除失败静默跳过（#58）——失败必须分类计数（`failedEacces` / `failedOther`）并逐条告警。

### 4.3 lock（lib.mjs）

定位：**per-run 活性标记**——「这个 run 最近还活着吗」的诚实代理；不做认领仲裁（不变式 4）。

- 锁目录 `.lock-<UTC日期>-<RUN_ID>/`：`pid.json {pid, t}` 心跳（活性 = pid 存活且 t < 15min）+ `worktree` 纯文本映射（#1145）+ `_meta` 含 `agent-id=<AGENT_ID>`（溯源）；
- **消费方三处**：① claim 并发门禁（活跃锁数 ≥ 上限拦截）；② sweep §1.3 活锁守卫（路径命中活锁的 worktree 跳过回收）；③ cleanupWorktreeGuard（删 WT 前防 env 串号，#1168）。心跳 touch 点 = 所有 run 系脚本入口（loadEnvStateFile）+ finalize 等待循环逐轮（#1841 起接入——缺口即 sweep 守卫失明）；verify-loop 不走锁心跳，其长任务可观测性由 #1135 detached watcher（heartbeat-<AGENT_ID>.md）承担；
- 跨 UTC 午夜：touch 按 RUN_ID 后缀找到创建日的锁目录续写（#1841——按今天前缀找不到就静默断链是缺陷形态）；
- 陈锁清理：cleanup.mjs 调 `rmSync`（run 正常结束时）；崩溃残留 lock 心跳过期即不守卫不互锁，不自动清理（#1145 语义），由 §4.6 doctor 暴露待人工处置；
- **批量模式（SKILL.md 「批量执行契约」）**：每 i 是独立 run，有独立 `AGENT_ID` / `RUN_ID` / LOCK，跨 i 无共享识别——会话粒度的 batch 关系由 agent 自己维护（本会话上下文 + boot log `## 拦截: batch aborted at i/N — reason: ...`），**lock 不承载**。设计上每 i 重跑 `init-run.mjs` 换取 #471 per-run env 文件机制的完整性，不优化掉跨 i 复用。
- **批量 metric 字段（#512 落地）**：`finalize-log.mjs` `## metric` 在 BOTH `IDD_BATCH_I` 与 `IDD_BATCH_N` 设置且 `i≥1/n≥2/i≤n` 时多输出 `- batch: i/N`；N=1 / 未设 / 仅设一边 / 非整数 / 越界均省略（backward compat）。
- **批量 env 透传（#513 落地）**：`init-run.mjs` 从 `process.env.IDD_BATCH_I/N` 读取并加入 `writeEnvStateFile` 的 vars 集合（与 #512 `buildBatchLine` 同套校验 `i≥1/n≥2/i≤n`）；自动写到 `<LOG_ROOT>/idd-env-$RUN_ID.json`，下一次调用经 dump-sh/ConvertFrom-Json 恢复（#1289）。Agent 责任收窄到「session 起始 export + 每 i 起点更新 i 后重跑 init-run」；每 i 重跑 init-run 换取 #471 per-run env 隔离 + 不与同机并行 run 串号。

### 4.4 recovery-sweep

四小节，§4.4.1/§4.4.2 是 GitHub 仲裁层清扫每 run 跑，§4.4.3/§4.4.4 是本机批量兜底受 8h 节流 + sweep-lock 互斥（#1841 落地——此前闸门表无实现，S2/S13/S14 名存实亡）。

| 小节 | 目标 | 频率 |
|---|---|---|
| §4.4.1 释认领 | open + `ai-claimed`、当前标签 ∩ 历史事件取每标签最新事件 >60min（`staleClaims` 纯函数）→ 摘陈锁（含 `ai-claimed`）、通知 | 每 run 跑（不受 8h 节流） |
| §4.4.2 补关 | open +（`in-progress` ∪ 本轮 §4.4.1 刚释放）的最新 merged PR body 含 Closes #N → 摘锁类标签、通知；#1841：候选池纳入刚释放 issue，防「合并后 60min 被释认领」的 issue 失去补关资格 | 每 run 跑（不受 8h 节流） |
| §4.4.3 unregistered 收编 | glob `<prefix>-run-*`（结构正则，#609）+ 本仓旁路 `<prefix>-<purpose>`（`worktreeNamePrefix()` 归一，独立 clone 不收）先经 `git worktree list` 排除注册项，每个调 removeWorktree → 进 `.del-*`；不可达 HEAD 先打 corpse tag；statSync 包 try/catch 容 TOCTOU ENOENT 跳过 | 8h 节流 |
| §4.4.4 慢删 `.del-*` + 快照/env/孤儿分支清扫 | 时间预算制（默认 30s 或清空；recovery-sweep 调用点传 60s），删除经 `forceRemoveTree` 平台降级链（#58）；失败按 EACCES/EPERM 与其他分类计数并逐条告警；总耗时超预算即停并交下一轮 sweep 兜底 | 8h 节流（`.del-*` 收尸本体已前置到 sweep() 开头无条件执行，见 §4.4 注） |

闸门与降级（#1841 起全部有实现锚点）：

| 闸门 | 范围 | 说明 |
|---|---|---|
| 8h 节流 | §4.4.3/§4.4.4 | 读 `.sweep-last` mtime（`sweepGateDecision` 纯函数），完成时写回；不足 8h 直接跳过本轮 |
| `.sweep-lock` 互斥 | §4.4.3/§4.4.4 | mkdir 独占 + `owner.json {pid, hostname, ts}`，>10min 视为持有者死亡可抢 |
| `git worktree list` fail-closed | §4.4.3 | 查询失败整段跳过（不变式 3 的物理前提失明即不动手） |
| gh 不可用降级 | §4.4.1/§4.4.2 | try/catch 跳过并留痕（#1841：§4.4.1/§4.4.2 的 list 裸调用一崩全崩是缺陷形态）；本机段照跑 |
| rmSync 墙钟 | §4.4.4 | 单 sweep 总耗时 ≤ 30s（`cleanupDeferredWorktrees` `timeBudgetMs`）——Windows 文件锁下 rmSync 6+ 分钟挂起的兜底（#477 缺陷 C） |
| 权限降级链 | §4.4.3/§4.4.4 | `forceRemoveTree`（#58）：EACCES/EPERM 时 POSIX 走 `chmod -R u+w` → `sudo -n rm -rf`，Win32 走 `attrib -r` → `icacls /grant`；全失败 `{ok:false, error}` 带错误码与目录名，分类计数（`failedEacces`/`failedOther`）后逐条告警——禁止静默跳过 |
| shallow 历史判据 | §1.6 | `runBranchDeletable`（#58）：未推送且「未合并」时，若仓库 `--is-shallow-repository` 为 true 且分支有独有 commit，判 `shallow-history-unknown` 而非笼统 "not pushed & not merged"——shallow clone 上 `merge-base --is-ancestor` 恒 false 是判据失真（实证：103 个早于浅边界的分支被误留） |

闸门串联：先判分类（§4.4.1/§4.4.2 不走 8h → 直接跑；§4.4.3/§4.4.4 走 8h → 再判 lock/抢锁 → 再验 `git worktree list`）。§4.4.3 走 rename-first + idempotent rmSync，并发失败 try/catch 吞，幂等；`removeWorktree` 步骤 2 剥离既有 `.del-<ts>` 后缀再叠新，避免 `dir.del-x.del-y.del-z` 嵌套（#477 实测）。

**批量模式**：批量内每 i 都跑 `recovery-sweep.mjs`——§4.4.1/§4.4.2 不受 8h 节流，每 i 都做孤儿清扫与补关扫描（防上一 i 合并后漏关导致本 i 撞 §1.2 僵尸）。§4.4.3/§4.4.4 由 batch 内每 i 独立判断 `.sweep-last`，彼此不串扰。

### 4.5 resume.mjs [待]

跨机/跨会话恢复红灯保留的 WT：

1. `gh pr view <prN> --json headRefName` 取分支名（跨机可查；run 日志仅作 fallback）；
2. 校验：issue 非 delivered/do-not-touch；最新 PR 未 MERGED；
3. 认领归属：他机新鲜认领（<60min）→ 拒绝；自己/陈旧 → 接管并换锁；
4. 优先复用 `git worktree list` 中同分支的注册 WT；否则 `git fetch upstream` + `git worktree add -f`；
5. 重导出 env（基于 #415/#1289 per-run env JSON 扩展，RUN_ID 加 `-r<N>` 后缀防 lock 冲突）。

### 4.6 doctor.mjs [待]

`sweep` 之外的人可读体检，输出两类信息：

1. `git worktree list` 与 glob `<prefix>-run-*` / `<prefix>-<purpose>` 的差集（unregistered 目录，逐条给处置建议）；
2. 崩溃残留 lock（lock 目录存在但无关联 registered WT）。

正常输出空表；非空即列出每条建议。doctor 只读不删。

---

## 5. 场景表

### 5.1 同机多 agent 干扰矩阵

| # | 场景 | 结果 | 依赖 |
|---|---|---|---|
| S1 | run A 的 sweep 扫到 run B 的注册 WT | 不动（注册中=活的） | 不变式 3 |
| S2 | 两 run 的 sweep 同时触发 §4.4.3/§4.4.4 | `.sweep-lock` 互斥，败者跳过本轮破坏性段 | §4.4 |
| S3 | run 被 SIGKILL/OOM | WT 仍注册；sweep 不动；resume.mjs 显式回收 | §4.2 + 不变式 3 |
| S4 | 长 run 数小时不碰 WT 文件 | 仍注册；sweep 不动；运行中即不被清 | 不变式 3 |
| S5 | 整机睡眠数小时 | 全机 agent 同 pause；sweep 也不跑；醒来一切如常 | 物理事实 |
| S6 | finalize 撞上文件锁（node_modules 被占） | step 1 失败 → rename 瞬时进 `.del-*`；极端 EPERM 留痕下轮 sweep 重试 | §4.2 |
| S7 | 单进程假死 | WT 注册中；sweep 不动；resume 接管或人工处置 | §4.5 |
| S8 | 用户手工 rm `-rf <prefix>-run-*` | 下次 sweep `git worktree prune` 同步清注册项；doctor 不再报告 | §4.6 |
| S9 | 主检出 / 独立 clone / `-mask` 等其他检出 | 主检出归一后等于 prefix 不收；`.git` 为目录的独立 clone 不收；注册中的 linked worktree 仍跳过 | §4.4.3 |
| S10 | 多个 sweep 抢同一 `.del-*` | rename 幂等 + rmSync force try/catch | §4.2/§4.4.4 |
| S11 | init-run 装配失败 | WT_CREATED 未 export → init 自调 removeWorktree | init-run 失败路径 |
| S12 | run 正常结束但父 shell 漏装 trap | claim/finalize 各自 exit handler 双保险；仍漏 → WT 注册中不动，由 resume 处置 | #361 |
| S13 | 8h 内多个 run 起跑反复触发 sweep | 后续 run 见 `.sweep-last` 新鲜跳过 §4.4.3/§4.4.4；§4.4.1/§4.4.2 照跑 | §4.4 |
| S14 | unregistered 积压在 8h 节流窗内 | 不超过 8h 即被收编；不留到第二天 | §4.4 |
| S15 | `git worktree list` 失败（主检出损坏） | 本机段（§4.4.3/§4.4.4）fail-closed 跳过；§4.4.1/§4.4.2 照跑；doctor 同样跳过；人工修复后恢复 | §4.4/§4.6 |
| S16 | 用户手工 `mkdir <prefix>-run-foo`（无 lock、无注册） | 空目录不收；非空 ghost 或 linked `.git` 文件按 `<prefix>-*` 收编 | §4.4.3 |
| S17 | gh 不可用（rate-limit / 临时故障） | §4.4.1/§4.4.2 各自 try/catch 跳过；§4.4.3/§4.4.4 照跑 | §4.4 |
| S18 | 用户手工 `git worktree remove` 单个 WT | git 自动删目录+清注册项；可能残留 `.del-*` 由 §4.4.4 兜底 | §4.4.4 |
| S19 | 批量模式 i=k 失败早退（§7 护栏 / §4 body-scan / 方案评审 🛑 / finalize CI 红灯 / claim #450 OPEN 拒绝） | 整批中断，写 boot log `## 拦截: batch aborted at i/N — reason: <简述>`；半成品 WT 状态由 §4.4.1 / §4.4.3 兜底（与 S3 同态） | §4.3 + §4.4 |
| S20 | 批量模式 i=k finalize 合并成功，i+1 接着跑 | 每 i 是独立 run（独立 init-run / WT / 锁 / PR）；i=k 的 WT 由 §3 finalize exit handler 回收（#381③ markRunCompleted 守卫），i+1 由 §0 init-run 起新 WT | §3 + §4.2 |
| S21 | 批量模式 i=k 领取池空 → 治理 run 一次 → 退出批量 | 治理 run 走 §5 路径（不碰 lock、一次性 run worktree 内建分支——#875 后禁在主检出建分支，干净树用 `init-run.mjs --worktree` 拿 WT）；批量循环收到 governance 输出即退出 | §5 |

### 5.2 跨机协作矩阵

| # | 场景 | 结果 | 依赖 |
|---|---|---|---|
| C1 | 两机同时认领同一 issue | GitHub label 时间戳仲裁，全局同一胜者；输者检测败选自动 release | §4.1 |
| C2 | 我机红灯保留，他机想接手修复 | 分支已 push；resume.mjs 从 origin 拉分支建 WT | §4.5 |
| C3 | 我机 hold 且未推送，他机也想修 | 接管前若我机认领仍新鲜 → resume 拒绝；陈旧则正常接管；本地未推送 commit 由 corpse tag 保命 | §4.1/§4.5/§4.2 |
| C4 | 他机认领新鲜时我机想 resume | resume 查 GitHub 拒绝 | §4.5 |
| C5 | 我机崩溃，issue 认领悬挂 | 他机 sweep §4.4.1 按 timeline 时间戳 60min 释放回领取池 | §4.1 |
| C6 | 两机各自的本机清理 | 互不可见也互不影响——清理天然 per-machine | §1 |
| C7 | 跨机 AGENT_ID 冲突 | hostname-pid-uuid 三段熵，实际不可能；理论边界 | §4.1 |
| C8 | 一台机器多个 repo 检出（`-mask` 等） | 扫描根从各自 LOG_ROOT 反推，scope 天然按 repo 隔离 | §1 |
| C9 | 跨机时钟漂移 | GitHub timeline 是唯一权威；本机时间仅用于 unregistered 收编（无时间窗口） | §1/§4.1 |
| C10 | 两 CI worker 同时跑 `/idd —count N` 批量 | 每 i 是独立 run、独立的 `AGENT_ID` 与 label 仲裁，GitHub 层独立按 timeline 时间戳收敛，与 C1 同态；批量本身只在 worker 自己的会话上下文里感知，跨机不可见 | §4.1 |

### 5.3 清理路径 × 数据安全

| 清理路径 | 未提交改动 | 已提交未推送 | 已推送 | 远端分支 |
|---|---|---|---|---|
| 正常失败 exit handler | 丢弃 | 空 branch `-D` | — | — |
| 合并后 finalize 回收 | 丢弃 | — | 安全 | 删除本 run head（#1139，runBranchGuard 守卫，#1841） |
| 红灯保留 / 进程死亡 | 不动（注册中） | 同 run 修复或 resume 接管 | 安全 | 保留 |
| unregistered 收编（§4.4.3） | 丢弃（注册已失 = git 视角已死） | HEAD 不可达先打 corpse tag | 安全 | 保留 |
| `.del-*` 慢删（§4.4.4） | 不适用（rename 前已清） | 不适用 | 安全 | 保留 |

---

## 6. 测试策略

- 已有接缝：`finalize.test.mjs`（`anyCheckFailed`/`formatFailedChecks`）、`guard.test.mjs`（`isRedOutput`）、`finalize-log.mjs` 的 `classifyOutcome`（#379）、`rebase.mjs` 纯函数（`apps/api/test/skills-idd-rebase*`）；
- 待补接缝：`removeWorktree` 两分支（正常删 / 锁目录逼 rename）、sweep §4.4.3 unregistered 收编（#1841 已有 staleClaims/sweepGateDecision 纯函数接缝）、`git worktree list` 失败降级、resume.mjs 认领归属判定；
- 并发场景（S2/S10）用双进程集成；
- 每条不变式至少一个红灯测试先行：不变式 1 对应「rename 中途杀进程不留原名校尸」、不变式 3 对应「sweep 永不删注册中 WT」。

## 7. 实施顺序

按依赖推进，每步独立可回滚：

1. **~~lib.removeWorktree pending-del 落地~~**（#1841 裁决：以「失败留痕 + sweep 重试」替代，pending-del 形态取消）；
2. **finalize 红灯 stdout 补 resume 提示**（§3 状态表 [待]）——一行输出，告诉 agent worktree 还在；
3. **resume.mjs**（§4.5）——基于 #415/#1289 per-run env JSON 扩展；
4. **sweep §4.4.3/§4.4.4 + 闸门**——改造现有 recovery-sweep.mjs（8h 节流 + 互斥见 §4.4）；
5. **doctor.mjs**（§4.6）——基于 `git worktree list` vs glob 差集；
6. **存量 unregistered 一次性收编**——跑 doctor + §4.4.3 清掉 6dc6c4/7010c8/e022fe/ee71ae/addbc6/f3b6b6/flash-15650/rnadapter-19737 等。

7. **批量串行模式**（SKILL.md 「批量执行契约」+ 本架构 §4.3 / §4.4 / §5.1 S19-S21 / §5.2 C10）——**纯文档扩展，零新脚本**。`/idd —count N`（1≤N≤5）让 agent 在会话内重复跑完整 §0→§8 流程 N 次；每 i 是独立 run，复用既有 init-run / claim / finalize 全部机制。设计取舍：每 i 重跑 `init-run.mjs`（多花 ~2-5s/iter）换取 #471 per-run env 文件机制的完整性，会话粒度的 batch 由 agent 自己维护而非 lock 机制承载。变更评审门槛 = §2 不变式不破 + §5 场景表无遗漏 + 四条铁律自检。

辅助脚本矩阵（与本架构互不冲突）：`rebase.mjs`（§6.1 机械冲突解，#462 已修 GIT_* 管道变量）、`deliver.mjs`（§6.2 upstream PR + auto-merge）、`pick-issue.mjs`（issue 挑选）、`finalize-log.mjs`（§8 日志收尾）、`prod-consistency.mjs`（docs/prod 巡检）、`file-defect.mjs`（§9 落账单一入口，#451）、`create-issue.mjs`/`split-issue.mjs`/`release.mjs`/`governance-preflight.mjs`。

## 启动契约机制注解（§0 启动模板的设计脉络——改契约前必读）

- **SKILL_DIR 解析（#827/#867）**：SKILL_DIR 优先指向 run worktree 内的脚本副本（基于 upstream/main，不随主检出分支漂移）；主检出停陈旧分支时以 worktree 副本为准，漂移写 boot log 警告。被执行的 init-run 副本自身陈旧（不含 #827 修复）时自动改用 worktree 副本重跑（自举死结自愈，#867）——身份/RUN_ID/WORKTREE_DIR 原样继承，调用方契约不变。
- **双文件 env 模型（#1163/#471）**：`idd-env.json` 是共享观测**纯指针**（只含 per-run 文件名 + 时间戳，无 env 键，误 source 无害）；`idd-env-$RUN_ID.json` 是唯一携带完整身份的权威源。禁止 source 共享文件——从根上消除 last-writer-wins 跨 run 身份盗用面。env 统一 JSON 格式（#1289，三 shell 同源；不用 .sh 形态以避开 PreToolUse 对 Bash 直写 .sh 的拦截）。
- **owner 绑定（#1168）**：init-run 生成 `IDD_OWNER=<pid>-<startTimeMs>-<salt>` 落账；loadEnvStateFile 检测到进程 env 已带不同 owner 即 fail-fast（并发会话经共享指针继承别 run 身份互踩的根治）。cleanup.mjs 删 worktree 前双重校验（活跃活锁持有或 env 记录路径不一致 → 拒删）。
- **身份借用防线（F-15，2026-10-12）**：身份 = per-run env 文件这张 bearer token，单 OS 用户 + 文件落账形态下**来源不可证明**——防御目标是让「借用」在最早的共享状态变异点被一致性闸门拦下并留取证痕。三闸门：① loadEnvStateFile 命中共享指针（无 RUN_ID）fail-closed——命中即上下文丢失后的捡身份入口，逼重新 init-run；干净进程收养文件 owner 时追加 `env-adoptions.log` 审计（合法多调用流同形态，只记录不判定）；② verifyRunOwnership 增加分支归属校验——worktree 检出分支尾段须挂本 RUN_ID（防 env 属 A、worktree 状态属 B 的半量收养；detached HEAD 放行，init-run 的 `worktree add upstream/main` 即该形态）；③ claim.mjs 认领打标前同身份双持检测——同 AGENT_ID 名下 ≠本 N 的 in-progress 认领即身份被借用的信号，fail-fast（gh 读失败 fail-open + boot log）。残留局限：受害者 run 已关闭（标签释放）后的借用不受闸门①③ 约束，只能靠审计日志事后发现。
- **脚本自校正（#471）**：所有 run 系脚本启动时 `loadEnvStateFile(LOG_ROOT)` 应用 per-run env——caller 误 source 共享 env 时派生路径不存在 → fail-fast 暴露，绝不静默执行在别 run 的 worktree。init-run 是创建者自身不调用；cleanup/finalize-log/prod-consistency 不依赖 env 不接入。
- **归属 fail-fast（#695）**：claim/rebase/deliver 入口在 loadEnvStateFile 后调 `verifyRunOwnership(LOG_ROOT)`——权威源缺失（RUN_ID 来自误 source）或 cwd 不在 WORKTREE_DIR 内 → 立即退出。F-12 起 deliver/push-lease/guard 三关卡以 required 模式调用：无 per-run env（绕过 claim 直接干活）由放行改为 fail-closed 拦截并指回 claim——绕行者唯一产出路径收敛为 claim 的最新 upstream/main 一次性 worktree；claim.mjs 起步处 env 尚未建立，保持默认放行。
- **claim env 落账（#782）**：LOG/BRANCH/WORKTREE_DIR/ISSUE_N 由 claim.mjs 经 persistClaimEnv 合并进权威源——后续调用 source per-run 文件即可恢复 LOG，appendLog 不断链；#1139 起 run 结束 cleanup.mjs 同步回收 per-run env 文件（共享指针不动），防 .agents/logs 无限累积。
- **LOCK 与 worktree 回收时序**：LOCK 为 per-run 存活标记（#343，不互斥，成功路径不释放留陈尸）；init-run exit handler 仅**失败退出**回收（#373——正常退出后 worktree 归调用方复用），finalize 侧仅**终态**回收（issue 关闭或 delivered，#587）；pending/CI 红灯不回收，终态外归 cleanup.mjs 幂等收尾，极端 kill 由 §1.3 孤儿扫描兜底。
- **装配健壮性**：装配出口自检（.git 文件 + worktree list 注册 + 根 manifest，#293/#745——半装配清理残骸原地重试一次）；装配器全程剥 GIT_* 管道变量（#816——并行 run 残留会把 add/install 劫持到别仓）。

## 装配加速机制注解（§3.6 设计脉络）

- **install 后台化**：claim 同步只做 add+自检，install 由 `install-bg.mjs` 持 `pkg-cache:pnpm` 信号量分离执行，输出落 sidecar `<LOG>/<date>/<RUN_ID>-install.log`；启动写 `[start]`、意外抛错也落 `[done]` 终态，spawn 成功后落 `<RUN_ID>-install.pid`。`install-wait.mjs` 有界等待 20min；#1335 起 sidecar 缺失 + pidfile 无记录/进程已死超 60s 宽限 → 提前失败并给同步回退指引。
- **包管理器探测（#1345）**：install 命令与信号量工具名经 lockfile/manifest 探测（pnpm/npm/yarn/bun/cargo/go 映射），`IDD_INSTALL_CMD` 显式覆盖（整串命令，首词即工具名）——非 pnpm 项目装配不再必败。
- **同机装配并发门控（#1134）**：claim 装配前取 `worktree-assemble` 命名信号量（默认 2 槽，`IDD_ASSEMBLE_SLOTS` 调节；等待上限 `IDD_ASSEMBLE_WAIT_MS` 默认 15min），超时显式报『同机装配拥挤』退出而非静默排队；`IDD_INSTALL_BG=0` 同步回退同样持信号量，不绕过互斥。
- **worktree 并行装配**：走仓库本地 `git config checkout.workers`（慢盘实测 131s→27s，F-9；设前实测——纯寻道瓶颈机器上并行反而更慢）。
