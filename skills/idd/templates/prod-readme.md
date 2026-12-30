# <repo> 业务功能全景

> 状态标记：`todo`（规划中，未实现）| `wip`（实现中/部分交付）| `done`（已交付且验收通过）| `reject`（经评审否决，注明原因与裁决 issue）

| 业务 | 状态 | PRD | Spec | Tech | 一句话流程 |
|---|---|---|---|---|---|
| 用户认证 | done | [prd](./auth/prd.md) | [spec](./auth/spec.md) | [tech](./auth/tech.md) | 邮箱/OAuth 登录 → session → me 页 |
| 分享 | wip | [prd](./share/prd.md) | [spec](./share/spec.md) | [tech](./share/tech.md) | 生成分享链接 → 受控访问 → 数据看板 |
| … | | | | | |

## 阶段规划
<跨业务 roadmap 摘要，链接 ${REPO_ROOT}/<全局 PRD 文件名>.md——具体文件名由各项目约定>

## 变更日志
- <YYYY-MM-DD>：初始化全景 / 迁移自 docs/specs/<x>.md / <业务> 状态 todo→wip（issue #N / PR #M）
