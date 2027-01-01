## 6. 交付并闭环

1. **commit（手工）→ rebase（`rebase.mjs`）**——顺序不可颠倒（#444：rebase.mjs 重放的是**已提交**的 commit，脏树上调用必被 git 拒绝）：

   ```bash
   # ① 先把本次改动按 Conventional Commits 提交（见下）
   # ② 再跑：= fetch upstream + rebase；机械可解冲突自动解（见下），其余非零退出
   node "$SKILL_DIR/cli/idd.mjs" rebase
   ```

   rebase 冲突处理（#384/#393/#776 起四类机械冲突由 `rebase.mjs` 自动解——锁文件重生成 / README 变更日志 both-added / docs/prod 追加型 .md union keep-both / `apps/web/package.json` test 链 insert-only 合并（路径经 `IDD_WEB_PKG` 覆盖）——其余冲突拦截退出，**不** force-push，**不**跳过 rebase）：
   - **例外① 锁文件冲突**（git-workflow.md §2⑤：锁文件不手合）：`pnpm-lock.yaml` 冲突绝不手工编辑——脚本自动 `checkout` 上游版 + `pnpm install` 重生成（以合并后的 package.json 为准）+ continue；install 红灯则 abort 拦截。 schema.prisma 变更后的 client 重生成走 #1344 通用化路径：从变更路径向上探测最近 package.json 的 name 定位目标包，`IDD_POSTINSTALL` 显式覆盖，探测不到则跳过（红灯交 verify-loop 呈现）——skill 内零业务包名硬编码。
   - **例外② README 变更日志 both-added**（#384）：冲突含 `docs/prod/README.md` 且本方 diff 为纯变更日志条目新增时，脚本取上游版 + 本方条目重插「## 变更日志」顶部（双侧均纯新增不可能丢内容，安全性同锁文件重生成）。
   - **例外③ docs/prod 追加型 .md 冲突**（#393）：`docs/prod/` 下其他 .md（spec.md 决策记录等追加锚点）**双侧 diff 均纯新增**（零删除行）时，脚本 `git merge-file --union` keep-both + 三重 multiset 在位验证（base/本方新增/上游新增逐行在位，任一丢失即 abort 拦截）——机械可验证性与锁文件重生成同级。任一侧含删/改行 → 仍拦截退出人工处理。
   - 其余任何冲突 → `rebase.mjs` 已 abort 还原并写 `## 拦截: rebase conflict — manual resolution required` 到 `$LOG`，agent 直接退出。脚本不变量：退出时 rebase 要么已完成要么已还原——**agent 永远不手工落在半途 rebase**。
   - **执行环境隔离（#462）**：脚本所有 git 调用剥 `GIT_*` 管道变量、以 cwd 解析所属仓——并行 run 交错的调用方 shell 残留 `GIT_INDEX_FILE`/`GIT_DIR` 会把冲突列表劫持到别的 index/worktree（误报冲突文件 + 例外③漏命中的根因）；`BRANCH` 已导出且与当前分支不符时拒绝执行（防错误目录/错误仓）；unmerged 列表越过本分支改动集（不变量：冲突只发生在被重放提交触碰的文件上）时拦截信息**同时给出双列表**，误报可自诊断。

   按 Conventional Commits 提交（标题 `<type>(<scope>): <一句话摘要> (#<N>)`，body 含 `Closes #<N>`——issue 保持 open 时用 `Refs #<N>`；一个 PR 关多个 issue 用 `Closes #<N>, #<M>`）。**`docs/prod/` 的同步改动随本 PR 一起提交，不得拆开或遗漏。** **step 子任务系列**：非最后一步的 PR 一律 `Refs`（含父 issue 已拆分存档的说明）；最后一步 `Closes #<子N>`，其 run 在 finalize 后核对同父子任务全部 closed，再显式 `gh issue close` 父 issue（父已 closed 则跳过）。

2. **开 PR**（脚本完成：推 upstream、解析 CODEOWNERS 评审人、确保 body 含 `Closes #<N>`、打 `auto-merge` 标签；推送前校验分支含最新 `upstream/main`（merge-base 比对，#1257）——rebase 失败后流入 deliver 即 fail-fast，不落注定 CONFLICTING 的 PR，PR #1256 教训）。**上游直推为默认且唯一自动路径**；upstream push 被拒时脚本降级推 origin fork 并照常开 PR（日志记 `## 拦截`）——fork PR 无 auto-merge，需人工合并。**推送前过两道硬闸**（失败即 exit 1，按 stderr 清单补正后重跑）：#1849 scenario-gate（基线 spec 行删改/用例移除/契约面变更须在 `## 行为变更声明` 对账）与 #1850 风险路由（policy deny 类命中而 issue 无 `review-required` → 拦截走在线点名路径）：

   ```bash
   # stdout 是裸 PR 号（供 $() 捕获）——不要对默认输出做 eval（Git Bash 下裸号 eval 报 'command not found'，#1075）。
   # 习惯 init-run/claim 的 eval 形态时加 --export：eval "$(node deliver.mjs … --export)"
   PR_N=$(node "$SKILL_DIR/cli/idd.mjs" deliver "$N" "<type>(<scope>): <一句话摘要> (#<N>)" "$LOG")
   ```

3. 追加到日志：

   ```markdown
   ## 交付
   - PR: <url>
   - 验收: <AC checklist copy, ticked or struck-through>
   ## 遗留
   - <anything intentionally left undone>
   ```

   **遗留强制落账（#873）**：`## 遗留` 非空时，每条遗留**必须**在同 run 内落账——范围外有价值项走 §5.1 deferred 双轨（`deferred.md` + `deferred` 标签 issue）、缺陷/风险类提普通 issue（`file-defect.mjs` 走 skill 自身缺陷，其余手工 `gh issue create`），并把 issue 号以 `#N` 写进遗留条目；`finalize-log.mjs` 机检——遗留非空且段内无 `#N` 引用即非零退出拒绝收尾。确无落账项时写「无」。

4. **收尾**（有界等待 auto-merge ≤ 20 分钟，合并后**agent 逐条核对 AC + prd.md 状态同步**再调用）：

   ```bash
   # AC 全绿 → 关闭 issue
   node "$SKILL_DIR/cli/idd.mjs" finalize "$N" "$PR_N" "$LOG" "<AC 总结，从交付小节抄>" "$REPO_AUTHOR" "<issue-author>"

   # AC 有未决遗留项 → 打 delivered 留裁决（#587；等待/红灯/回收流程与上面完全一致）
   node "$SKILL_DIR/cli/idd.mjs" finalize "$N" "$PR_N" "$LOG" "<AC 总结>" "$REPO_AUTHOR" "<issue-author>" \
     --delivered "<遗留清单——必须非空，就是裁决依据>"
   ```

   GITHUB_TOKEN 合并不触发自动关闭（#67 教训）——显式关闭由脚本完成。**有未决遗留项时不关闭**：走 `--delivered` 打标等裁决，脚本会自动带**显式 @mention**（@仓库 owner + @issue 创建者，合一则只 @ 一次）——GitHub 通知只认 @（#111 教训）。`--delivered` 缺清单即 fail-fast 拒绝执行（#587：静默打标等于把遗留项埋掉）。**两种模式共用同一个入口**——不要因为有遗留项就绕开本脚本自行实现等待，那会丢掉 CI 红灯轮询与终态回收。PR 因 CI 失败/冲突停在 open 时本次 run 不重试（每 run 一次交付），`in-progress` 保留——§1 会在 60 分钟后释放回领取池。

   **终态资源回收（#1139）**：两终态路径（closed/delivered）在确认 merged 后自动回收 run 资源——①远端 head 分支 `git push upstream --delete`（best-effort allowFail：repo `delete_branch_on_merge=false` 时每 PR 泄漏一条，合并后 head 分支内容已进 main，删除与 GitHub auto-delete 惯例一致；结果写 `$LOG#分支回收`）；②exit handler 回收 worktree（#381③）后删本地 run 分支（`deleteRunBranch` 走 `runBranchGuard` 三重守卫：仅 claim 构造式命名 `<type>/…`、排除 main/master/develop/HEAD、未被任何 worktree 检出；squash 合并用 `-D`）。非终态路径（红灯/冲突/护栏）**不**回收分支——可能持有未推送 commit，留 §1.6 兜底（48h 宽限）或人工处置。

   **等待上限与提前退出（#1878）**：finalize 等待默认 20min，`IDD_FINALIZE_WAIT_MS` 可配；`mergeStateStatus=BLOCKED`（branch protection/评审缺失）等待不自愈——提前落 pending 退出，不烧满上限。批量模式确认：第 i 的 finalize 串等 CI 合并**是有意语义**（合并确认+关单后才进 i+1，关单由 agent 核对 AC），不改。

**CI 红灯 / PR 冲突——同 run 自愈优先（#286/#1161/#1212）**：finalize 等待期间轮询 PR checks 与合并度（`gh pr view --json state,mergeable,mergeStateStatus`；UNKNOWN 不误报）。**默认自愈，不弃 run**——交付物是本 run 写的，跨会话返工等于重做：

   - **红灯**：定位失败 → 属本次 diff / 机械回归（lint、构建、类型、测试、ESM 互操作等）→ 修复 → commit + push 同分支 → 重新 finalize 等待。**无次数上限**，但每轮推送前必须本地复现并验证修复；每轮内容记 `$LOG#CI 红灯`。
   - **冲突**（`CONFLICTING`/`DIRTY`）：`rebase.mjs` 机械解 → 失败则手工 rebase 逐文件解决（交叠内容 agent 裁决：取 upstream 语义 + 重放本方语义，如扩展名/导入类机械补丁重套）→ 重推 → 回到轮询。
   - **极端情况（不自愈，拦截）**：失败面**不在本 diff 触及范围**且影响所有 PR（流水线基础设施故障，如 CI 脚本回归）→ finalize 写 `## CI 红灯`、issue 评论 @author、**落账 defect issue**、保留 in-progress 退出，交批量 #4 继续 i+1。生产凭证/PII 类 §7 拦截同理。

   判据一句话：**能靠改代码在本 run 收敛的自愈；环境坏了（别人的流水线、凭证、配额）才停**。

   **Stale checks 兜底（#754）**：等待期每轮同时取 PR head 的 check-runs 计数——连续 3 轮（≈3 分钟）为零即判定 pull_request 工作流未触发（实测形态 F-5：活 PR 一分钟内必有 check-run——零 check-run 即异常信号）。脚本自动 `close + reopen` PR 一次（`reopened` 是 pull_request 默认触发类型，必重跑工作流），写日志 `## Stale checks`、issue 评论留痕后**继续等待**（不退出）；#1214 起 reopen 带 3 次重试与终态校验——重试耗尽仍 CLOSED（head 疑被并发 force-push）则写日志、issue 评论告警后退出，绝不静默留 PR 于 closed；每次 finalize 至多 nudge 一次防循环扰动，check-runs 查询失败不误判，且只对 state=OPEN 的 PR 动作（人工关闭的不自动复活）。GitHub 侧事件吞没不可控——兜底优于指望「head 更新必然重触发」。

---
