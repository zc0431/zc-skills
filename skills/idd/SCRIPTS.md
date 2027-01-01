# SCRIPTS.md —— 脚本与模板索引（#1876 拆册；分册索引「改动 skill 脚本/契约前、查脚本职责时」加载）

本文件是**参考索引**：每台机器 run 时不需要读——脚本职责速查供改脚本/排障/写分册时使用。脚本自身 `--help` 与文件头注释是第一权威。

脚本为**零依赖 node ESM**（node≥22，仓库 engines 已要求）：子进程一律参数数组不经 shell（无注入面）、JSON 原生解析（不依赖 jq）、`crypto.randomUUID`（不依赖 uuidgen）、`node:path`（不受 MSYS 路径改写影响）。

| 文件 | 职责 | 调用章节 |
|---|---|---|
**runBranchGuard + deleteRunBranch + staleRunBranches + sweepStaleEnvFiles（#1139 run 闭环清理：run 分支三重守卫/本地分支回收/孤儿分支兜底候选/陈旧 per-run env 清扫）**、**startHeartbeat/heartbeatTarget（#1135 长任务心跳：detached watcher 旁路写 `<LOG_ROOT>/<UTC 日>/heartbeat-<AGENT_ID>.md`（不是 boot log）——spawnSync 阻塞事件循环期间观察者可区分慢与死；createRunWorktree install 与 guard verify-loop 已接入）**、**runAsync/mapPool/ghPool/ghJSONAsync/ghJSONLAsync/claimEventsAsync（#1150 进程内 gh 并发原语：限并发有序 map，默认 4、`IDD_GH_CONCURRENCY` 覆盖；只并发跨 issue 独立读查询，对 GitHub 的写操作不进池——防 secondary rate limit；池内严禁 spawnSync 系调用——会阻塞事件循环把并发串行化）** | 各脚本 import |
| `scripts/cli/idd.mjs` | 单一 CLI 入口：config/init/pick/claim/install/verify/deliver/finalize/cleanup 等阶段命令；底层脚本保留兼容 | 全流程 |
| `scripts/core/config.mjs` | `.agents/idd.json` 加载、校验、自动发现多栈组件、运行时配置映射 | CLI / install / verify |
| `scripts/execute/install-plan.mjs` | 组件化安装计划与 readiness 检查；Node/Python/Rust/Go 各自验证 | §3.6 / §4.A |
| `scripts/claim/init-run.mjs` | 前置检查（含 #874 严禁 bare 机检）、身份锚点（AGENT_ID/RUN_ID + #730 DEV_ID 派生自 git user.name）、限流、gh 自举、脏树/WIP worktree 兜底、#875 主检出快照落盘 | §0 |
| `scripts/recover/recovery-sweep.mjs` | 孤儿认领清扫 + 合并未关补扫（#918：close-candidate 输出时 stripClaimLabels 摘锁类认领标签，keepInProgress 防关单前窗口回流领取池；#1139：close-candidate 顺手回收 merged PR head 的本地 run 分支；#1150：per-issue timeline/判定读链 mapPool 并发预取，写阶段仍串行）+ #1145 锁活性回收守卫（findLiveGuard）+ §1.5b 陈旧 per-run env 清扫 + §1.6 孤儿 run 分支兜底（#1139） | §1 |
| `scripts/issue/pick-issue.mjs` | 领取池排序、—target 解析、已交付未关单去重（#463，批量 merged PR 关闭引用 ∩ 候选集）、父 umbrella 门控（#511）、#731 归属快筛（ownershipAllows/seriesLockBlocked，不符跳过/点名拦截）；#1245 起池查询单次 list 本地分区（partitionTiers）+ 门控懒评估（pickFirstEligible——本地谓词先筛、GraphQL 门控只对即将选中者求值，典型 0~2 次调用）；#1150 起候选门控/层查询/text-match 评估经 mapPool 并发（语义不变，读路径墙钟 ≈ 最慢单查询） | §2 |
| `scripts/issue/create-issue.mjs` | 文本目标 → 新建 issue；#730 建者锁 creator:<dev> 打标（DEV_ID 缺失不打=全开放） | §2 |
| `scripts/issue/split-issue.mjs` | 超限拆分：父 issue → n 个子 issue（sub-issue 关系 + step:N + 标题前缀机械继承），关闭父 issue 存档 | §4.0 |
| `scripts/claim/claim.mjs` | GitHub 认领/仲裁 + origin 标记 + 本地 run 存活锁（§3.1，不互斥）+ run worktree（§3.5）+ 分支/日志；#731 归属硬校验（打标前 + 仲裁胜出后复查，claimGateReason）与 #730 holder:<dev> 系列锁打标 | §3 |
| `scripts/deliver/rebase.mjs` | §6.1 rebase 封装：README 变更日志 both-added（#384）/ docs/prod 追加型 .md union keep-both（#393）/ 锁文件重生成 / `IDD_WEB_PKG`（默认 apps/web/package.json）test 链 insert-only 合并（#776/#903）四类机械解，其余冲突 abort+拦截；git 调用剥 GIT_* + BRANCH 分支守卫 + unmerged⊆本分支改动不变量双列表自诊断（#462） | §6 |
| `scripts/deliver/push-lease.mjs` | 守卫式 force push CLI（#1161）：只推本 run PR 分支、`--force-with-lease` 锚定期望 sha、默认分支拒绝——PR 冲突手工解冲突后的唯一合法重推入口 | §6.4 |
| `scripts/issue/release.mjs` | 父 shell 释放认领入口 | §4.0 |
| `scripts/execute/dev-start.mjs` | #1899 skill 自持 dev 进程记账入口：spawn detached 自带新 pgid → appendLedger `<LOG_ROOT>/<RUN_ID>-dev.jsonl`（run 级）或 `master-dev.jsonl` | §3.6 / §4.A
| `scripts/execute/dev-stop.mjs` | #1899 skill 自持 dev 进程杀净入口：读账本 → enumerateGroupByPgid + cmdline basename 对账 → SIGKILL 根 + SIGTERM 其余 → 200ms reap wait → SIGKILL 幸存；run 删账本文件，master 修剪死行；落 alerts.jsonl 不静默 | §3.6 / §4.A / §6.4
| `scripts/recover/cleanup.mjs` | run 收尾幂等入口（锁 + worktree 回收，重复触发无害；多调用 shell 驱动专用；#875 主检出漂移收尾比对；#1139 per-run env 文件回收；#1168 删 worktree 前双重归属校验拒删） | §0 |
| `scripts/execute/guard.mjs` | body-scan / tdd-red / verify-loop 三个执行期拦截 | §4 |
| `scripts/deliver/deliver.mjs` | 推 upstream + 开 PR + auto-merge 标签（stdout 裸 PR 号，`--export` 输出 eval 形态，#1075；目标校验 N=ISSUE_N / 治理 `gov` 占位，#1089） | §6 |
| `scripts/deliver/finalize.mjs` | 等待合并 + 显式关闭/delivered + stale-checks watchdog（#754：head 连续 3 轮零 check-run → close+reopen 触发重跑，至多一次；#918：两终态路径均 stripClaimLabels；#1139：终态回收远端 head 分支 + exit handler 删本地 run 分支） | §6 |
| `scripts/deliver/finalize-log.mjs` | 日志小节校验 + 指标块（#350③：失败不落盘、精确标题匹配、重复收尾拒绝） | §8 |
| `scripts/issue/file-defect.mjs` | §9 落账唯一入口：关键词去重（duplicate/created）+ --sweep 修复后清扫重复（#450） | §9 |
| `scripts/governance/governance-preflight.mjs` | LENS 轮值（#1087/#1303 同日避开**已有全量结论**的透镜 + 量别判定 `parseLensScopeFromText` + #1348 饱和回落 stalest（`pickGovernanceLens`/`lastFullAt` mtime）+ `--lens-used-today` 双集合探测）+ finding 去重（--dedup）+ #1094 治理互斥守卫（open 治理 PR → governance-busy 早退） | §5 |
| `scripts/governance/prod-consistency.mjs` | docs/prod 一致性检查 | §5.1 |
| `scripts/governance/anchor-entry-docs.mjs` | AGENTS.md/CLAUDE.md 入口文档锚点幂等注入（固定文本三态：不动/替换/追加） | §5.2 |
| `scripts/recover/clean.mjs` | 手动清理触发：扫挂 ≥2h issue/PR + 决策动作 | §10 |
| `templates/template-{prd,spec,tech}.md` | 业务三件套模板 | §5.1 |
| `templates/prod-readme.md` | docs/prod/README 骨架 | §5.1 |
| `templates/readme-log-entry.md` | README 攒批记账条目模板（readme-backlog issue 评论/落盘共用，#1435） | §5 |
| `templates/finding-issue.md` | finding issue 模板 | §5 |
