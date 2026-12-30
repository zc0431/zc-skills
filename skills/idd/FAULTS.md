# FAULTS.md —— 故障案例册（#1876 拆册；分册索引「出现拦截/红灯/异常，判定是否已知故障模式时」加载）

故障案例的唯一价值是**判定当下异常是否为已知模式**——正文 SKILL.md 只保留规范与 #issue 锚点，叙事沉淀于此。新案例落账走 §9 file-defect，同时在本册补行。

| F-ID | 症状 | 根因 | 教训/防线 | issue |
|---|---|---|---|---|
| F-1 | run 中途主检出被改成 bare 仓库，git status/VSCode 全灭，无日志无 issue | 结构破坏发生在流程之外，issue 循环无法自愈 | init-run 入口 `isBareRepo()` 机检 fail-fast；修复归人工 | #874 |
| F-2 | agent 写了主检出的工作区（mid-run patch 成脏改动/在主检出建分支/在主检出跑全量检查） | 人机隔离边界不清——主检出是主人的开发工作区 | 快照 + 收尾比对（只记录不拦截，裁决归人）；合法写面=run worktree/.agents/logs/GitHub | #875 |
| F-3 | batch 同 worktree 连续 run 时 rebase 必冲突 | 新分支基于上一 run 的旧 HEAD，带进了前 run 提交 | `claimBaseRef`：HEAD 落后/分叉即基于 upstream/main 建分支；查询失败 fail-open + boot log | #1259 |
| F-4 | run 分支建在主检出 → 切分支污染 + detached HEAD + deliver 裸 push 失败 | 分支未建在隔离工区 | claim 强制隔离工区建分支；deliver 显式 `HEAD:refs/heads/<branch>` refspec 兜底 | #351 |
| F-5 | PR 全程零 check-run，auto-merge 永久落空 | stale-checks 判定缺依据；ci-guard 无 paths 过滤的活 PR 一分钟内必有 check-run | finalize watchdog：head 连续 3 轮零 check-run → close+reopen 触发重跑（至多一次） | #754（PR #742 实测形态） |
| F-6 | 执行级测试与门禁全绿仍漏 UI 缺陷（z-index 遮挡、dev 代理缺失图片全裂） | 执行级验证覆盖不到预览层 | UI 改动强制 §4.C 分层：真实浏览器截图走查兜底 | #1412 |
| F-7 | verify-loop 全绿仍漏缺陷 | 存量环境行未进测试矩阵 | 测试环境维度必须覆盖：新装/已有数据/升级中途 | #1240（#1202 类缺陷） |
| F-8 | Windows 文件锁令 run 末清理半途而废，留下半删除 worktree 陈尸 | removeWorktree 快速路径未校验目录真消失 | 成功后校验目录消失，fallthrough rename `.del-` 收尸通道；未注册目录直接 rmSync 快路径 | #1422 |
| F-9 | 慢盘机器 worktree add 131s | 每文件元数据/AV 开销而非寻道 | `checkout.workers` 并行（实测 131s→27s）；**设前实测**——纯寻道瓶颈机器上并行反而更慢 | #1136 前身实测 |
| F-10 | verify-loop 红灯被 turbo 本地缓存 replay 判绿，红灯推迟到 pre-commit 才爆 | 本地缓存遮蔽 CI fresh runner 语义 | verify-loop 注入 `TURBO_FORCE=true` 绕缓存 | #1075 |
| F-11 | 上一 run 身份被盗用（跨 run 互踩 env） | 共享 env 文件 last-writer-wins | 共享指针降级纯指针（不含 env 键，误 source 无害）+ per-run 权威源 + owner 绑定 fail-fast | #1163/#471/#1168 |
| F-12 | agent 绕过 claim 在主检出从陈旧 main 手工切分支推 PR（主检出被切走、脏 PR 基点落后 main tip） | #695 归属校验对「无 per-run env」fail-open——绕行者恰好不 source per-run env，从放行口溜过 deliver/push-lease/guard | 三关卡改 required 模式 fail-closed：无 per-run env 即拦截并指回 claim——唯一产出路径收敛为「claim → 最新 upstream/main 一次性 worktree → 规范分支名 → deliver」；claim.mjs 起步处 env 未建立，保持默认放行 | #8 归档（2026-10-11 skills 批次 run 核对 AC：deliver/push-lease/guard 三关卡 required 已在历次 run 接线，lib.test.mjs 单测 + 静态契约测试在位） |
| F-13 | agent 通配符猜 worktree 路径（`cd <repo>-run-<date>-*`）命中并行 run 工作树，误写他人 .mcp.json + rm 误删主检出已跟踪文件 | 路径取自「日期通配 + 字典序第一个」而非权威源；同机并行 run（上限参数化）下多 worktree 共存是常态 | worktree 进出原子化：一律 `enter-worktree.mjs`（per-run env 权威源 + git 注册校验，eval 输出 cd）；§7 新增猜测路径护栏；并行上限改纯参数 IDD_MAX_PARALLEL（未设=不限） | #1263（会话实录） |
| F-15 | 并行 run 整体采用他 run 身份（AGENT_ID/RUN_ID/WORKTREE_DIR 全套）：在他人 worktree 内建分支、覆写他人 per-run env、以他人身份认领自己的 issue | run 身份 = per-run env 文件这张文件级 bearer token，无来源证明；干净进程收养文件 owner 与合法多调用恢复同形态（#1168 只在进程已带不同 owner 时报警）；共享指针广告 perRunFile=当前 run，是上下文丢失后的诱导源 | 三闸门：claim 认领前同身份双持检测（≠本 N 的 in-progress 认领即 fail-fast）；verifyRunOwnership 增分支归属校验（worktree 检出分支尾段须挂本 RUN_ID，detached 放行）；loadEnvStateFile 命中共享指针 fail-closed + 干净进程收养追加 env-adoptions 审计日志 | #50 |

## F-15 并行 run 经共享指针采用他 run 身份（2026-10-12 双事故）

- **症状**：run A 进行中，并行 run B 在 A 的 worktree 内建成自己的分支（分支名尾段挂 A 的 RUN_ID），覆写 A per-run env 的 BRANCH/ISSUE_N，并以 A 的 AGENT_ID 认领 B 自己的 issue。同一天内同形态复发两次。
- **根因**：身份即 per-run env 文件（bearer token）。B 的 agent 丢失自身 RUN_ID（上下文压缩）后从共享指针读到 A 的 perRunFile，干净 shell source 之——#1168 守卫只拦「进程已带不同 owner」，干净收养是合法多调用流的设计行为，借用与恢复不可区分。verifyRunOwnership 只验一致性（文件在 + cwd 在 worktree 内），不验来源；claim 仲裁是 per-issue 的，B 认领自己的 issue 无竞争直接过。单 OS 用户 + 文件落账形态下，来源原理上不可证明——可达成为一致性闸门 + 审计留痕。
- **防线**（本册 F-15 三闸门，均带回归测试）：① claim.mjs 认领打标前查同 AGENT_ID 名下的 in-progress 认领，出现 ≠本 N 即 fail-fast（第一个 GitHub 共享状态变异点前的最后闸门；gh 读失败 fail-open）；② verifyRunOwnership 增加分支归属校验（半量收养：env 属 A 而 worktree 检出 B 的分支 → 拒；detached 放行不误杀 init-run 装配态）；③ loadEnvStateFile 命中共享指针从 warning 升为 fail-closed（逼重新 init-run），干净进程收养 owner 时追加 env-adoptions.log 审计（只记录不判定——合法流同形态，取证靠它）。
- **教训**：F-11 的「指针降纯指针 + owner 绑定」挡住了 env 键泄漏与互踩，但挡不住「指针指路 + 干净收养」——防御必须假设 agent 会丢上下文；闸门要落在最早的共享状态变异点（GitHub 认领），而不是只做本地一致性。

## F-14 rebase --continue 拉起 VS Code 卡死（core.editor=code --wait）

- **症状**：agent 跑 `git rebase` 遇冲突→解决→`rebase --continue` 无响应；进程树见 `git commit -n ... -e` → `code --wait COMMIT_EDITMSG` → wslCode.sh → remote-cli，rebase 挂起等 VS Code 关窗。
- **根因**：WSL 全局 `core.editor=code --wait`（用户交互式配置）；被重放的原始 commit 带 `-e`（编辑过消息）→ rebase 的提交步骤必调编辑器。
- **防线**：`lib.mjs run()` 对所有子进程强制 `GIT_EDITOR=true` + `GIT_SEQUENCE_EDITOR=true`（覆盖调用方显式传入的值）——agent 自动化永不开交互编辑器，用户交互式 core.editor 配置不动；回归测试 `lib.test.mjs` F-14。
- **教训**：同一处第二次咬人（首次为临时 GIT_EDITOR 绕过）→ 按「兜底出现两次即修脚本」升格为脚本层修复。
