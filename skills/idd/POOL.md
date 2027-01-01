## 2. 拉取并排序领取池

**可领取判定（状态机）**：open + 无 assignee + 无 `in-progress` + 无 `delivered` + 无 `do-not-touch`/`blocked`/`readme-backlog`/`review-required`（#1850 重大变更路由——denyByDefault 类 diff 的 issue 不进无人值守池，唯一执行方式是显式点名走在线确认；交付闸 scenario-gate 会按 diff 实测 deny 类命中，建单漏标也会被拦）（README 积攒 issue 只归治理 run 评论/处理，#1435）。`in-progress`（有 agent 认领在执行）与 `delivered`（PR 已合并但 AC 有遗留项，等主管裁决）都不可领——assignee 只是兜底信号，标签才是权威状态。`deferred`（有价值但暂不排期，§5.1 储备池）**可以领取**：主池（非 deferred）按 p0→p1→p2→无标签取完后，再以同样排序领储备项；认领时摘 `deferred`（claim.mjs）。点名 `—target "#N"` 仍可提前解锁。**已交付未关单去重（#463）**：GITHUB_TOKEN 合并不触发 `Closes #N` 自动关单（#67），「交付 PR 已合并进 main 但 issue 仍 open」的僵尸项会被重复认领——领取池三形态（无参队列 / —target 点名 / 文本匹配）一律跳过并在点名时评论报告请主管收口；配对语义与 §1.2 一致（只认 PR body 关闭关键字，纯提及不算），清单查询失败或合并窗口外漏检均 fail-open 放行。

**多步 issue 的子任务（§4.0 拆分的产物）**：带 `step:N` 标签的子任务照常入池，但 `pick-issue.mjs` 查原生 sub-issue 关系做**串行门控**——同父下更低 step 的兄句未全部 closed 时视同 blocked 跳过（点名同样拦截）。归属与进度由平台 sub-issue 关系承载（父 issue 自动渲染 x of n），`step:N` 只定序，标题前缀只作人读/git 锚点——**机器判断永不解析标题**。

**父 umbrella 门控（#511）**：拆分工具默认关闭父 issue（§4.0 流程），但被重开或外部操作残留 open 状态时仍会入池抢跑。pick-issue.mjs 增加 `umbrellaGated()`：父 issue 自身无 `step:N` 但 `subIssues` 仍有 OPEN 状态的 step:N 子任务 → 视同裁决存档载体，跳过入池（与 `stepGated()` 对偶——`stepGated` 查 `parent.subIssues` 验更低 step 兄句；`umbrellaGated` 查 `subIssues` 验子任务活跃度）。GraphQL 失败 fail-open，认领仲裁仍由 §3 GitHub label 兜底。

```bash
# 无 target：p0 → p1 → p2 逐层取最旧（同层 bug 优先于 enhancement，再按 createdAt 升序）；
# 无优先级标签则回落普通队列最旧。池空 → 输出 "governance"。
NEXT=$(node "$SKILL_DIR/issue/pick-issue.mjs")

# 有 target：issue 引用形态（#N / 纯数字 / issue URL）直接锁定；文本形态输出 "text-match:<N>" / "text-no-match"。
# 拦截（不存在/已关闭/冲突）一律非零退出（脚本已评论+写 boot log）——必须 || exit 1，否则空 NEXT 流入 claim。
NEXT=$(node "$SKILL_DIR/issue/pick-issue.mjs" "<target text>") || exit 1
NEXT="${NEXT#text-match:}"   # 剥前缀，取纯 issue 号

# text-no-match 时：从目标文本新建 enhancement 桩 issue（origin/ai 标签），输出 issue 号
NEXT=$(node "$SKILL_DIR/issue/create-issue.mjs" "<target text>" "<一句收敛标题>") || exit 1
```

文本匹配同样允许 `deferred`（与无参队列同一套 `claimable`）。issue 正文刻意做成桩：§4.B 本就治理无 spec issue 的自拟 PRD，agent 在那里回填验收标准。

若结果为 `governance` → 跳到 **§5（治理模式）**。
