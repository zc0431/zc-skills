# idd 自我迭代与手动清理（ITERATION 册）

> **何时加载**：发现 skill 自身缺陷（mid-run §9.1 / post-run §9.2）、需要手动清理
> （§10 clean.mjs）、或执行 file-defect 落账/去重清扫时读本册。file-defect 是唯一
> 落账入口，命令形态在 §9.1。

## 9. 自我迭代（skill 自身的缺陷由循环自己修）

skill 及其脚本（`scripts/**/*.mjs`、`templates/*`、本文）在 run 中暴露缺陷时，按**发现时机**分两条路径处理：

### 9.1 mid-run 发现（agent 自己处理 + 不拦截 run）——**优先**

**触发**：§0 init-run / §1 recovery-sweep / §2 pick-issue / §3 claim / §4 guard / §6 finalize 任一脚本抛错或行为与本文契约不符。

**原则**：脚本 bug **不可**拦截 run 的 feature 交付；agent 直接处理是默认值，不是兜底。

**通用性红线（#899，9.1 与 9.2 同规；#65 扩面）**：修复与迭代**不得**把 env 文件路径或项目/业务特定目录硬编码进 skill（scripts / templates / 本文）——skill 只允许引用 `docs/` 与 `.agents/` 目录；其余路径一律走通用机制（gitignore / git 探测、由 agent 按仓库实际结构自行识别）。通用工具（pnpm、git、gh 等）不算项目特定，缺失时提醒安装即可。违反本红线视为评审不过。

**可移植性要求（#65，用户 2026-10-20 立：skill 不绑定特定机器/环境/工具/目录，除非自己搭载配套工具）**——#899 只管住「skill 代码/文档里的路径假设」，本款补上另外三层，适用于 scripts / templates / 本文 / **测试断言与期望值**全表面：

1. **测试断言不得假设 ambient 环境**：不得断言具体 clone/实体目录名、绝对路径、机器名、当前分发态。期望值只能来自结构性质（如「是 git 根」「是脚本位置的祖先」）或测试自建的 fixture。实证：`endsWith('share--skills')` 类断言在异名 clone 下假红（#63 实录）。
2. **双分发态 + 异名实证**：涉及路径解析/实体定位的改动，证明必须同时覆盖项目安装态（`.agents/skills/idd/`，落 repo 根）与全局分发态（`~/.agents/skills/idd` 软链，落 skill 实体根），且在**随机命名的 clone** 下跑绿——CI 的「可移植性机检」job（clone 到随机名临时目录跑全套）是强制门禁，不是可选步骤。
3. **配套工具例外**：确需绑死机器路径的本机 helper（如 `~/bin/idd/` 驱动脚本）属「自己搭载配套工具」——允许存在，但路径必须 env 可覆盖（如 `IDD_SKILL_DIR`/`IDD_LOG_ROOT`），缺省值只是本机惯用位置。

**步骤**（每步缺一不可）：

1. **file defect**：走 `file-defect.mjs` 落账为独立 issue（独立跟踪，不挤占当前 issue 槽位）：
   ```bash
   node "$SKILL_DIR/issue/file-defect.mjs" "fix(skills): idd <一句话缺陷>" "<2-4 个区分性关键词>" "<正文：证据（命令+输出/文件:行号）、期望行为、修复建议>"
   ```
   脚本按关键词查 open issue：file 去重走 fuzzy 匹配（关键词与标题的 token 交集 ≥ min(3, 关键词 token 数)，#621——容忍各 agent 关键词集漂移）→ 命中最老 issue 追加「复现+1」评论不新建（`duplicate: #N`）；无命中 → 建新（`created: #N`）。
2. **不在 $LOG 写 `## 拦截`**——这是流程的硬区分点：拦截 = 退 run；mid-run 修复 = 继续 run。
3. **agent 直接 patch 脚本**：patch 落点 = **run worktree 内的脚本副本** `$WORKTREE_DIR/.agents/skills/idd/scripts/**/*.mjs`——**严禁改主检出路径下的副本**（§7 人机隔离/#875：那是主人的工作区，实测 mid-run patch 曾以未提交脏改动形态落在主人 `git status` 里）。改完跑 `node --test "$WORKTREE_DIR/.agents/skills/idd/scripts/<file>.test.mjs"` 验证；本 run 后续要调用已 patch 的脚本，一律用 `$WORKTREE_DIR` 下的路径（worktree 基于 upstream/main，若与主检出副本版本有差异，以 worktree 副本语义为准并在 PR 描述注明）。修复经本 PR 合并后，未来 run 才拿到新脚本；治理 run 或其他无 worktree 场景先按 §5 建轻量 worktree 再 patch——**没有任何例外允许改主检出**。
4. **从中断点继续**：fix 应用后，回到抛错的那一步重跑（pick-issue 重跑 / claim 重跑 / guard 重跑），不再退 run。
5. **同 PR 或独立 PR（agent 决定）**：fix + feature work 同 PR 便于一次性合并；分 PR 便于评审粒度更细——二选一，PR 描述注明。
6. **关 defect issue**：fix PR 合并后 `gh issue close <defect-N> --comment "🤖 AI 修复：PR #<M>，commit <sha>"`。

**反面案例（不许）**：脚本 bug → agent 写 `## 拦截` → 退 run → 下次 run 重头再来——浪费本轮 work，违反「run 不准被拦截」硬规。

**修测试**：fix 必须带回归测试（参见 #611 → lib.test.mjs 的 `REPO_FULL Proxy 属性转发` describe 块是模板）；裸 patch 无测试视为评审不过。

### 9.2 post-run 发现（run 已结束后）——下个 run 修复

旧路径保留：run 已结束（拦截退出或正常交付）后回看才意识到的缺陷——按下面走，不走 §9.1。

**触发情形**（不限于此）：脚本报错或行为与本文契约不符；某步骤的调用契约有歧义（agent 不知道传什么）；拦截逻辑误伤/漏放；模板与 spec 漂移；发现本文规则自相矛盾；**摩擦型缺陷**——run 内出现重复性手工步骤（上一 run 也做过同样的人工操作，如手动装配环境/手动收拾脚本半途状态），不报错但持续损耗，同样是缺陷，照常落账开 issue（#287 教训：install 摩擦连续三轮 run 无人落账）。

**处置**（当前 run 内，任一环节发现后）：

1. 当前 run 按§7 护栏正常收尾（拦截退出或正常交付），**不**顺手改 skill 文件。
2. 落账走**唯一入口**（#450——同缺陷多 run 各开一 issue 曾产生七连胞胎，必须机检去重）：
   命令、关键词约定与 fuzzy 去重语义同 §9.1 步骤 1（#1851 去重：双入口曾全文重复，漂移温床）；--sweep 关单路径保持严格全关键词命中 + dry-run 先行不变。
3. 在 `$LOG` 记 `## skill-defect: <issue #N（或 duplicate:#N）>`，随运行日志留痕。

**修复**：下一次 `/idd` 照常从领取池认领该 issue——修复 run 就是普通的认领 run（分支 `fix/skills-<slug>`、PR 走 §6、review 走 §4.0 origin/ai 强制自审路径）。skill 的修改与其他代码同权：过 guard、同 PR 更新本文的契约描述、PR 描述注明改了哪些调用点。**修复 run 在 PR 合并后清扫重复**：`node "$SKILL_DIR/issue/file-defect.mjs" --sweep <N> "<同款关键词>"`（dry-run 打印 `would close` 清单，核对无误后加 `--confirm` 执行关闭）——泛词误伤防护：关键词须全部命中且 dry-run 先行。

**例外**：脚本的 typo 级小修（错别字、注释）不值得一个 run 的，记入 `docs/prod/deferred.md` 双轨池，由 governance run 批量处理。

**单 PR 批量关闭多个 skills 缺陷（#1236）**：fix(skills) 类 issue 的修复 run 允许——且当池内存在**多个 open 的 skills 缺陷**时应当——把多个 issue 合并到**同一个 PR** 交付，避免细碎提交（skills 修复大多是契约措辞/脚本小改，一 issue 一 PR 只会制造评审与合并噪音）。形态是**一个 PR 处理多个 issue**，不是 `--count` 批量循环：

- 主 issue 走 §3 claim 正式认领（分支/日志/锁照常）；同批其余 skills 缺陷 issue 不单独认领，由交付 PR body 的 `Closes #N, #M, …` 同时承载交付关系
- commit/PR 标题挂主 issue 号；PR 描述逐条列出同批关闭的 issue 与各自改动点
- 合并后核对：finalize 关闭主 issue 之外，agent 显式核对同批 issue 全部 closed（漏关的逐个 `gh issue close --comment` 补关，同 §1.2 语义）
- **边界**：仅限 idd 自身缺陷（`fix(skills)` 前缀、SKILL.md/scripts/templates 面）；业务 feature/bugfix 不适用，仍一 issue 一 PR。同批 issue 改动面冲突或需独立评审时拆开，不硬凑

## 10. 手动清理触发（clean.mjs）

主 run 之外的**一次性手动触发**清理——补 §1 兜底覆盖不到的场景。**不跑 cron、不写 schedule**——按需手动 `node .agents/skills/idd/scripts/recover/clean.mjs` 触发。

**覆盖的 4 类场景**（详情见 `scripts/recover/clean.mjs` 顶部决策矩阵注释）：

1. **PR 已 merged 但 issue 漏关**——§1.2 漏检兜底
2. **跨机 agent 中断卡住的 issue**——人工 claim 仍在、推进停滞（#1346：takeover 前做分支活性旁证——该 agent 的 run-id 相关远端分支 <2h 内有 push 即视为 run 存活，推迟接管防撞车）
3. **merged PR 覆盖本 issue 但无 `Closes #N` 关键字**（commit message / body 顺带引用）——软覆盖，提醒作者确认
4. **PR 常驻迟迟不合并**（开 ≥4h、非 draft、CI 无明确红）——评论作者推进或 close

**触发契约**：

| 形态 | 行为 |
|---|---|
| `node scripts/recover/clean.mjs` | 扫描 + 决策 + 自动动作；输出 clean 日志 |
| 被 `import`（含测试） | 直跑守卫拦截，只导出 `clean` / `countReminders` / `lastReminderAt` |

**5 维边界**（与主 run 隔离）：

| 维度 | 主 run | clean |
|---|---|---|
| 触发 | 调度器按需 | **手动 only** |
| 写权限 | 认领 / 提交 / 开 PR | 只读 + 评论 + 关 issue |
| worktree | §3.5 run worktree | 不开 |
| 锁 | §3.1 per-run | 不用 |
| 领取池影响 | pick-issue 池 | 不入池——takeover 后下次主 run 自然 pick |

**决策矩阵**详见 `scripts/recover/clean.mjs` 顶部注释。**本机已知 agents** 落 `.agents/skills/idd/temp/state/known-agents.local.json`（gitignore 排除）。**自身缺陷**走 §9 file-defect 流程。

## 文档纪律（自进化硬约束——违反即回滚该次文档改动）

SKILL.md 是**操作契约与判定规则**，不是设计文档、不是事故记录簿。自进化落账时：

1. **禁止向 SKILL.md 塞入**：事故叙事/实证案例（→ FAULTS.md）、机制与设计脉络（→ ARCHITECTURE.md）、「详见 issue #N body」类引用（→ 分册或 issue 本体）、多于一行注释的 shell 片段（→ 分册）。
2. **正文（SKILL.md）禁止出现任何 `#N` issue 引用**——追溯锚点一律用 `F-x`（FAULTS.md 案例号）承载，story 留在 issue 本体；判定所需的规范语句必须自足可执行。
3. 新增内容先问：**run 中每一轮都需要读吗？** 不是 → 进分册并在分册索引登记加载时机。
4. 删不如链：内容确实需要但变冷时，迁分册留一行指针，不直接删除。
