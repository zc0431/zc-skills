# idd 批量执行契约（BATCH 册）

> **何时加载**：触发契约带 `—count N`（多 issue 串行循环）时读本册；单次 run 不需加载。
> 主流程契约见 SKILL.md；本册编号沿用主册 §批量 段（跨引用「批量执行契约」即指向本文）。

## 批量执行契约（多 issue 串行循环，可选）

领取池积压时单 issue 节奏（一次会话只解一个）吞吐太低；本节定义**显式 opt-in** 的批量串行——`/idd —count N` / `IDD_COUNT=N` 时 agent 在会话内**重复跑完整 §0→§8 流程 N 次**，每 i 与既有单 run 完全相同，agent 自己计数。**缺省不限数量——连续跑到领取池空或会话上下文告急为止**（每轮照常走完整循环，绝不为凑固定次数强行中断会话）；用户显式指定 N 时按 N 执行（1≤N≤5，非法值拦截报错）。

**触发**（任一即生效，CLI 优先于 env）：

| 形态 | 例子 | 备注 |
|---|---|---|
| CLI 参数 | `/idd —count 3`、`/idd --count 3`、`/idd —count=3` | agent 在 i=1 §0 解析并落 `IDD_COUNT` + 同步设 `IDD_BATCH_I=1` `IDD_BATCH_N=N`（#513）；`—` 与 `--` 都接受 |
| 环境变量 | `IDD_COUNT=3 /idd` | 调度器场景（cron / CI / wrapper）；CLI 形式优先 |
| 缺省 | `1` | 本节全部机制不触发——等价于既有 `/idd` |

**校验**：任何 >5、0、负数、非整数、空串由 **agent 校验并拦截**（boot log + stderr 报错退出——无脚本读取 IDD_COUNT，这是 agent 义务不是机检）。理由：单会话多 issue 串行耗时长（每次都跑完整 §0→§8 含 CI 合并等待），AC 失败/护栏触发的回退成本陡增；>5 应拆会话或分配到多个 cron 触发，**不靠单会话硬扛**。

**循环契约**（N 次独立 run，迭代计数 `i ∈ [1, N]`）：

1. **每 i 跑完整 §0→§1→§2→§3→§4→§6→§8**——每 i 是独立 run，有自己的 `AGENT_ID` / `RUN_ID` / `WORKTREE_DIR` / 锁 / 分支 / PR / `finalize.mjs` 等待。每 i 的 `init-run.mjs` 调用与单 run 完全相同（fetch / gh 自举 / 限流 / dirty 树检查 / env 双写——全部走标准路径，**不为 i>1 做任何跳过或简化**）。单 i 多花的 ~2-5s 换 #471 per-run env 文件机制的完整性，**不优化掉**。
2. **§1 每 i 都跑**——上一 i 交付后做孤儿清扫/补关扫描是必须的（防上一 run 合并后漏关导致本 run 撞 §1.2 僵尸；防 §1.3 孤儿 worktree 兜底时仍误用陈尸路径）。与单 run 完全一致。
3. **领取池回落治理**：第 i 次 `pick-issue.mjs` 返回 `governance` 时——照常执行该次治理 run（§5），治理算一次有效迭代、消耗 1/N；治理完成后继续尝试第 i+1 次 pick-issue。**防抖早退**：批量内**连续 2 次**返回 `governance`（即连续两轮领取池为空）才退出批量循环——单次判空不终止 batch，避免 N 未用完即终结；连续判空说明池彻底干涸，继续空转只会堆重复治理 run。
4. **失败不中断批量（自愈优先，#1212）**：第 i 次迭代的任何中途拦截——§7 护栏、方案评审 🛑、claim/pick 状态机拒绝、finalize 红灯/冲突——**默认同 run 自愈**（见 §6.4：rebase 解冲突重推、红灯修复推送，循环至绿），自愈不可收敛的极端情况（CI 基础设施故障、生产凭证缺失）才写「## 拦截」+ 落账 defect issue。**无论拦截结果如何，i+1 照常开始**——单 issue 的失败不得烧掉剩余配额；每 i 的 worktree/锁独立，不存在「半成品污染」。仅在环境级故障（gh 不可用 / 限流不足 / 仓库错误，init-run 早退）时中断整个批量。
5. **iteration 不开始**：第 i 次 §2 pick-issue 状态机拦截（点名已关闭 / 已交付未关单 / step 门控）或 init-run / claim 环境级早退——记 boot log 后，前者**照常尝试 i+1**（池内还有别的 issue），后者按 #4 环境级故障中断批量。
6. **§6 迭代收口后即进 i+1**：`finalize.mjs` 走完（closed / delivered / 自愈失败拦截后释放认领）即视为该迭代结束，进 i+1。
7. **`—target` 与 `—count` 同存**：`—target` 锁第 1 次 run 的目标；第 2..N 次走正常 pick-issue 池；若两者同时给，target 是「这次先解这个」，count 是「接着再解几个」——不存在「锁定一个 issue 跑 N 次」的语义（重跑同一 issue 由 §9 自我迭代路径走，不进本循环）。

**§8 单行总结**（`N>1` 时附 batch 后缀；`N=1` 不加，保持既有契约完全一致）：

```bash
# 第 i 轮（N=1 时完全一致）——第二参传**本轮 issue 号**（非 batch 计数 N）；
# batch 后缀不用手工拼：IDD_BATCH_I/N 在 env 里时 finalize-log 自动往 ## metric 追加 `- batch: i/N`
node "$SKILL_DIR/deliver/finalize-log.mjs" "$LOG" "${ISSUE_N:-gov}" \
  "📋 #${ISSUE_N:-gov} → <type>(<scope>) PR #<M|-> | AC <n>/<n> green | 遗留 <count>"
```

**§5（治理）在批量内**：领取池空时由 §2 回落治理——治理 run 走 §5 自己的 init-run/cleanup 路径，**不在批量循环内做特殊化**（§5 已规定治理不碰 §3.1 lock；工作面与认领 run 同规——一次性 worktree 内巡检与文档修改，§7 人机隔离）。批量循环收到 governance 输出按 #3 处理：消耗 1/N 后继续 i+1，连续 2 次判空才早退。

**调度器读取建议**：每 i 是独立 run，`## metric` 在 N>1 时多输出 `- batch: i/N` 一行（#512 落地），N=1 / 未设 / 仅设一边均省略；agent 在每 i 调 init-run.mjs 前 export `IDD_BATCH_I` / `IDD_BATCH_N`（#513 计划透传至 per-run env 文件）。lock 不承载 batch 信息；会话归属由 agent 自身维护（本会话上下文 + boot log 的 `## 拦截: batch aborted...`）。调度器把每次 `/idd` 调用（无论单 run 还是批量）当作独立 run 处理，与 §1.2 跨 run 补扫 / §4.4.1 孤儿清扫的设计兼容。
