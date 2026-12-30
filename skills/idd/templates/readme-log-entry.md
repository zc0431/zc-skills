# README 变更积攒条目模板（readme-backlog issue 评论用）

治理 run 向积攒 issue（label `readme-backlog`）评论记账时，每条待记条目按本模板逐条列出；处理 run 落盘时逐条摘录进 `docs/prod/README.md`。**每轮 run 至多评论一次**（一条评论含本轮全部条目），记账前按 PR 号对既有评论去重。

```markdown
- 类型: changelog | row-align        # changelog=变更日志条目；row-align=业务状态表行对齐
  日期: YYYY-MM-DD
  PR: #<PR 号>                        # row-align 无 PR 时写 issue #N 或 gov
  业务: <biz 目录名>
  一句话: <将写入 README 的最终措辞>
```

**记要规则（#1757）**：一句话措辞只写**要点**（交付/裁决/新约定 + issue 号）、**关注点**（偏离/风险/遗留/finding）、**需要更新的点**；例行验证通过态（lint 0 警告、audit 无高危、测试全绿、prod-consistency 通过、anchor ok、TODO 扫描、符号/token/图标零残留等）**不入账**——判据：删掉这条读者会错过什么？答不出即噪音。

处理 run 落盘规则：`changelog` 条目重插「## 变更日志」顶部（新的在上）；`row-align` 条目改对应业务表行状态。落盘 PR 合并确认后显式 `gh issue close` 旧积攒 issue（PR body 禁 `Closes`——#1089 防 `gov` 占位外强注关闭）。
