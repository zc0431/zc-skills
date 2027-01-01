## 3. 认领并搭建 run 工作区

锁语义（#343 起）：GitHub label 仲裁是**唯一认领锁**（跨机令牌，仲裁打破平局）；本地 `.lock-<date>-${RUN_ID}` 是 **per-run 活跃锁**——不互斥，同机多 agent 并行 run 共存（认领 run 已 worktree 隔离）。

**#1136 活跃锁与两级并发控制**（机制在 `lib.mjs`，零工具假设；策略归本节与 §3.6 决策表）：

- **活跃锁**：锁目录内写 `pid.json {pid, t}`；活性 = PID 存活且心跳（pid.json 时间）< 15 分钟。run 中途崩溃 / 用户 Ctrl-C / 清理遗漏 / 重启后 PID 复用 / 跨日陈锁**一律不计入并发数**；心跳 touch 点 = 所有 run 系脚本入口（`loadEnvStateFile`）+ finalize 等待循环逐轮（verify-loop 不 touch 锁心跳，长任务可观测性走 #1135 watcher）。pid 由每次 touch 重写为当前进程——「拦截等待用户数小时」的 run 不占并发名额（不占资源），恢复后首次脚本调用自然复活。
- **并发上限门禁**（claim 领取前）：活跃锁数 ≥ 上限 → boot log + 友好拦截退出，不领 issue 不打标。上限 = `IDD_MAX_PARALLEL` env（正整数）；未设 = **不限**（#1263 主管裁决：取消自动推导 `min(5,max(2,floor(cpus/2)))`，并发保护对象是共享资源，机器负载由设参者自担）。TOCTOU ±1 容差（GitHub label 仲裁保证同 issue 不撞；上限保护的是共享资源，±1 无害）。
- **命名信号量 `acquireSlot(baseDir, name, {limit, timeoutMs})`**：作用域跟资源走（工具缓存类挂机器级 `~/.idd/`，git 主检出类挂 repo 级），name 按工具命名（`pkg-cache:pnpm`——pnpm 与 cargo 互不相干不互等）。持锁者死亡自动失效；steal 需双条件（PID 死 + 心跳陈旧）；超时 fail-fast 写 boot log（含持锁者信息）。**架构定位：信号量是吞吐设备而非正确性设备**——正确性永远委托工具自身原子性（git index.lock / 内容寻址 store），持锁重叠最坏 = 两次 install 并行 = 旧基线行为。

认领归属控制（#730/#731，跨机「谁来做」的先验裁决——在认领锁之前收窄可认领面）：

- **域感知互斥（#1877）**：issue 带 `biz:<slug>` 标签（词表是项目数据，owner/agent 建单时打）且同域另一 open issue 被他机活跃认领 → claim 拦截退出（自机持有放行，batch 同域连续 run 不受影响）；查询失败 fail-open，GitHub label 仲裁兜底同 issue 正确性。目的：防并行 run 在同业务域的 docs/prod 交付上撞 rebase。

- **DEV_ID**：init-run 从本地 `git user.name` 派生的稳定机器标识（slug 化，不绑 GitHub 账号，导出进 per-run env）。**DEV_ID 缺失（未配置 user.name）时全部归属判定 fail-open 放行**——正确性由 §3 GitHub label 仲裁兜底，归属门控只是先验过滤不是锁。
- **三类归属控制**（标签承载，优先级自上而下；判定纯函数 `ownershipAllows` / `seriesLockBlocked` / `claimGateReason` 在 lib.mjs）：
  1. **claim 点名**：`claim:<dev>` 点名指定 dev（可点他人）；`claim:any` 显式放开给任何 dev。最高优先，出现即短路其余判定。
  2. **建者锁 `creator:<dev>`**：agent 建的 issue（create-issue / file-defect）默认打 `creator:<dev>`——谁建谁接，他人认领被拦；未打标（DEV_ID 缺失建的）即全开放。主管可加 `claim:any` 覆盖。
  3. **系列锁 `holder:<dev>`**：claim 成功时打 `holder:<dev>`——同父下任一兄弟 step 被他人**活跃持有**（state=OPEN 且带 `ai-claimed-by-*`；#918：已关闭兄弟与认领已释放的幽灵 holder 不锁）时，本 dev 的认领被拦，防两台机器交错做同一系列互相踩踏。claim 点名（`claim:<dev>`/`claim:any`）按上文最高优先级短路本锁。
- **标签生命周期**：holder 与认领标记同生命周期——`releaseClaim` 无条件**先摘本机 holder**（仲裁败者也打过 holder，漏摘会让系列锁误判双人持有而永久互锁）；最后一个 `ai-claimed-by-*` 消失时全部摘除（防幽灵锁永久阻塞后续 step）。**终态摘除（#918）**：issue 走到终态（finalize 关单 / delivered 打标）时由 `stripClaimLabels` 摘全套认领标签（`ai-claimed-by-*`/`in-progress`/`holder:*`）；§1.2 close-candidate 输出时 sweep 摘锁类标签但**保留 `in-progress`**（关单前窗口不得回流领取池）——关单路径不走 `releaseClaim`，漏摘的 holder 会被系列锁当幽灵（#909 实测整个系列死锁）。
- **执行点**：pick-issue 队列快筛跳过归属不符项；`—target` 点名归属不符 → 评论报告后拦截退出（点名不抢锁）；claim.mjs 打标前硬校验 + **GitHub 仲裁胜出后复查**（防两机同刻都过先验）。

```bash
# 两步走（同 §0）：claim.mjs 失败时 stdout 为空、非零退出，直接 eval 会吞掉退出码。
# branch-type ∈ feat | fix | chore，按 issue 类型选；绝不使用 ai/ 等自造前缀——
# 本地钩子只放行 Conventional Commits 类型前缀。
OUT=$(node "$SKILL_DIR/claim/claim.mjs" "$NEXT" feat <short-slug> "<目标一句话>") || exit 1
eval "$OUT"
[ -n "$WORKTREE_DIR" ] && cd "$WORKTREE_DIR"   # §3.5 认领即 worktree：cd 进 run 工作区，后续 §4/§6 全在其中执行
# 成功进入环境: LOG(已 export) WORKTREE_DIR BRANCH ORIGIN REPO_AUTHOR LOCK（分支名: <type>/<date>-<slug>-${RUN_ID}）
# 分支类型双闸（#28）：① skill CC 全集（lib.RUN_BRANCH_TYPES，含 ci）→ ② 本仓
# ci-guard 白名单（repoGuardBranchTypes 扫 .github/workflows 的分支命名正则，
# 如 Action-GO 无 ci）——第二闸不含即 fail-fast，避免交付时才吃 guard 红；
# guard 不可发现 fail-open（以 CC 全集为准）
```

claim.mjs 内部按序完成（脚本注释同样引用这些锚点）：

- **§3.-1 陈尸 WORKTREE_DIR 自愈**（#892）：per-run env 已落账而 worktree 被崩溃路径 exit handler 回收（缺 `.git`）时，在归属校验前清账——`persistClaimEnv` 空串键删除 + 进程 env 置空，本次 claim 照常重开新 worktree；不清理会让 `verifyRunOwnership` 以「cwd 不属于 WORKTREE_DIR」拒绝本会话后续所有 run 脚本。
- **§3.0 身份复核**：装配前 `assertGitIdentity()`（#829）——local git 身份覆盖 global 真人身份时 fail-fast（init-run 已查，claim 复核防装配间隙出现覆盖）。
- **§3.1 本地 run 存活锁**（#343：`.lock-<date>-${RUN_ID}` per-run，**不互斥**——同机多 agent 并行共存；治理 run 不使用）：锁创建失败写 boot log 后退出（无静默失败）；失败路径自动清锁，成功路径锁归父 shell 的 `idd_cleanup` trap；陈锁由 cron 30 分钟清理（`.lock-*` glob 兼容）。
- **§3.2 GitHub 认领**：`ai-claimed` + `in-progress` + `ai-claimed-by-$AGENT_ID` + assignee @me；点名 deferred issue 时同步摘 `deferred`（单独一次 edit，不拖垮认领）。
- **§3.3 仲裁**：timeline labeled 事件最早者胜出（label 对象无 createdAt），name 打破同刻平局；败者释放并非零退出。
- **§3.4 origin 标记**：未标记的历史 issue 按创建者推断（取值失败保守按 user）。
- **§3.5 run worktree + 分支 + 运行日志**：认领 run **一律 worktree 隔离开发**，主检出永远停在干净的 `main`。调用方漏 `cd` 时 claim 自动迁入 §0 兜底 worktree（#351：run 分支必须建在隔离工区，否则主检出被切分支、commit 落 detached HEAD、deliver 裸 HEAD push 失败——deliver 已改显式 refspec 兜底，F-4）。**复用 worktree 建分支的基点同样是最新 `upstream/main`**（#1259：`claimBaseRef` 判定——HEAD 落后/分叉即基于 `upstream/main` 建分支，查询失败 fail-open 从 HEAD 并 boot log 警告；切换失败退回 HEAD 基点——否则带进前 run 提交（F-3））。干净主检出时基于最新 `upstream/main` 新建一次性 run worktree（依赖装配走 §3.6 后台化，同 #287 策略；分支基点即最新 upstream/main——git-workflow.md §1「一律从最新 main 切出」的强制形态，§6 的 rebase 通常无操作）并在其中建分支；§0 已因脏树/WIP 迁入 worktree 时原地建分支复用。主检出的本地改动（含 `.env`——规范 §5 允许入库、但属个人开发态）天然不混入 run diff。装配出口 `syncPersonalEnv`（#898/#899）自动从主检出递归（深度 ≤4，剪枝 `.git`/`node_modules`/build 目录）复制全部 `.env`/`.env.*`（不按 gitignore 过滤——worktree 无 .gitignore 副本中的个人文件；已存在则跳过不覆盖）——pre-commit 钩子的 pnpm test 不再因缺 DATABASE_URL 假红。输出 `WORKTREE_DIR`，调用方 `cd` 进去。半途失败由脚本自动回收 worktree + 空分支；成功路径清理归 §0 的收尾（幂等入口 `cleanup.mjs`）。分支 `<type>/<date>-<slug>-${RUN_ID}`，日志头部写入 `$LOG`。`IDD_WT_ROOT` 可把 worktree 根目录指到更快的工作盘（#1136——HDD 实测 worktree add 131s→10s），recovery-sweep 对该目录做同款孤儿扫描。分支回收生命周期见 §6.4 终态资源回收（#1139）——非终态残留归 §1.6 sweep 兜底。

- **§3.6 流程加速（#1136——agent 按本表现场决策，skill 代码零工具假设，Rust/Go 项目同样适用）**：

  **共享资源分类决策表**（进入项目后 agent 探测工具链，按**资源特征**归类——判据是「资源被谁共享」，不是工具名；分类结论（探到的证据 + 归类 + 限额）写入运行日志头部，可审计可纠正）：

  | 资源特征（通用判据） | 典型形态（举例非枚举） | 策略 |
  |---|---|---|
  | 内容寻址共享缓存（多读多写一，写方并发安全） | pnpm store / cargo registry / go mod cache | 不加锁，靠 CPU 上限限总量 |
  | 依赖装配临界区（解析依赖图 + 写锁文件，多写互踩或 I/O 打满） | 项目配置中的组件 install 命令（pnpm/npm/uv/cargo/go 等） | 机器级信号量按工具串行（`pkg-cache:<工具名>`，limit=1），其余阶段照常并行 |
  | 主检出 git 元数据（index.lock / worktree add / stash） | 任何仓库都有，项目无关 | repo 级信号量 + 5min 超时，超时退出交主管重试 |
  | 每 run 私有工作面（各自 worktree 内编辑/测试/构建产物） | 一切以 run worktree 为 cwd 的操作 | 自由并行，受上限约束 |
  | 全局端口/固定路径产物（dev server、根目录制品） | start-all / dev server | 识别到即串行（limit=1），日志标注原因 |

  **已落地加速机制（claim 自动执行，agent 无需手工）**：worktree 并行装配、install 后台化（sidecar 日志 + `[start]/[done]` 终态 + 20min 有界等待）、同机装配并发门控（默认 2 槽，拥挤显式报错不静默排队）。**agent 唯一动作**：首个依赖步骤（tdd-red/verify-loop）之前 `node "$SKILL_DIR/execute/install-wait.mjs"` 同步收口。排障/调节 env：`IDD_INSTALL_BG=0`（同步回退）、`IDD_INSTALL_CMD`（覆盖安装命令）、`IDD_ASSEMBLE_SLOTS`/`IDD_ASSEMBLE_WAIT_MS`。机制细节见 ARCHITECTURE.md。

  **已知代价与守护**：主检出停在非 main tip 时 init-run 触发 #867 自举重跑（时间翻倍）——是新鲜度保护不是缺陷，主检出应常驻 main。

**#1899 dev 服务生命周期**：agent 起的所有 dev 进程走 `dev-start.mjs`/`dev-stop.mjs` 双账本（run=自动杀、master=显式杀）——避免僵尸 dev server 复活已回收 worktree 空壳。回收 worktree 前（cleanup/finalize/claim 三调用点）自动 `dev-stop --scope run`；受阻诊断只读（`diagnoseWorktreeOccupants`）永不 auto-kill 未知进程（编辑器/终端 cwd 可能在 worktree 里）；sweep 清陈旧 `<RUN_ID>-dev.jsonl` 前过 `findLiveGuard` 活跃锁校验（master 账本硬护栏绝不触碰）。

**Origin 标记**（`origin/user` vs `origin/ai`，未标记的历史 issue 按创建者推断）决定评审与通知路径：

| | `origin/user` | `origin/ai` |
|---|---|---|
| 方案评审 | §4.0 评审，阻塞时 @主管（=issue 创建者） | §4.0 **强制自审**（agent 自己提出、自己审——无人兜底，评审表必须逐条写全） |
| 通知 | 仅阻塞时通知（主管 + 仓库 author） | **agent 提出与 agent review 都要通知**：§4.0 评审结论（无论哪档）issue 评论 cc @仓库 author；阻塞时同样 cc |
