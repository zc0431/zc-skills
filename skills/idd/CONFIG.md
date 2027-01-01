# idd 项目配置与 LLM 配置说明

`idd` 的项目配置只回答三个问题：

1. 项目有哪些组件？
2. 每个组件怎么安装、怎么算就绪、怎么验证？
3. 本次运行有哪些资源上限？

它不描述 webpack、Turbo、Vite、编译器、loader、插件或业务构建规则。这些内容继续留在项目原有的 `package.json`、`pyproject.toml`、`Makefile`、`justfile` 等文件中。

## 快速开始

在目标仓库根目录执行：

```bash
node /path/to/zc-skills/skills/idd/scripts/cli/idd.mjs config init
node /path/to/zc-skills/skills/idd/scripts/cli/idd.mjs config show
node /path/to/zc-skills/skills/idd/scripts/cli/idd.mjs config check
```

`config init` 会扫描常见 manifest，并生成 `.agents/idd.json`。它不会覆盖已有配置；确需重写时显式加 `--force`。

## LLM 配置流程

LLM 应按以下顺序配置，不允许凭猜测写死命令：

1. 读取仓库说明、`docs/git-workflow.md`、现有 manifest 和任务入口。
2. 执行 `idd config init` 自动发现组件。
3. 检查生成的组件路径、install 和 ready 命令是否符合仓库真实结构。
4. 从项目已有脚本中选择 verify 命令；不要复制构建参数。
5. 执行 `idd config check` 验证依赖是否就绪。
6. 将 `.agents/idd.json` 随仓库提交，供其他人和 Agent 共享。

如果自动探测不正确，LLM 应修正配置并说明理由，而不是在每次 run 前临时注入一长串环境变量。

## 配置结构

```json
{
  "version": 1,
  "components": [
    {
      "name": "web",
      "path": "web",
      "tool": "pnpm",
      "install": ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"],
      "ready": ["node", "-e", "require('fs').statSync('node_modules')"],
      "verify": ["pnpm", "test"]
    },
    {
      "name": "api",
      "path": "api",
      "tool": "uv",
      "install": ["uv", "sync", "--frozen"],
      "ready": ["uv", "sync", "--check", "--frozen"],
      "verify": ["uv", "run", "pytest"]
    }
  ],
  "verify": [],
  "runtime": {
    "maxParallel": 2,
    "assembleSlots": 1,
    "installBg": true,
    "turboForce": true,
    "finalizeWaitMs": 1200000
  }
}
```

字段说明：

| 字段 | 含义 |
|---|---|
| `version` | 配置版本，当前为 `1` |
| `components` | 组件列表；每个组件有独立 path、install、ready、verify |
| `name` | 组件名，必须唯一 |
| `path` | 相对仓库根的目录，`.` 表示根目录 |
| `tool` | 包管理器或工具名，用于缓存信号量分组 |
| `install` | 安装命令；空数组表示无需安装 |
| `ready` | 就绪检查命令；退出码 0 表示就绪 |
| `verify` | 组件验证命令，可有多条 |
| `verify`（顶层） | 跨组件验证命令，可有多条 |
| `runtime` | 并发、后台安装、Turbo 缓存、CI 等待等运行上限 |

命令推荐使用字符串数组，避免引号和 shell 元字符歧义。简单字符串也支持，但不要依赖管道、重定向或 shell 变量；复杂逻辑应封装成项目自己的脚本。

## 多栈项目

跨栈项目不需要共享 `node_modules` 或 venv。每个组件保留自己的安装环境，idd 只共享包管理器缓存并分别验证：

| 组件 | install | ready |
|---|---|---|
| Node / pnpm | `pnpm install --frozen-lockfile --prefer-offline` | 检查 `node_modules` |
| Node / npm | `npm ci --prefer-offline` | 检查 `node_modules` |
| Python / uv | `uv sync --frozen` | `uv sync --check --frozen` |
| Python / pip | `python -m pip install -r requirements.txt` | 按 requirements/project 名称检查 `importlib.metadata`，并尊重环境 markers |
| Rust | `cargo fetch --locked` | `cargo metadata --locked --format-version 1` |
| Go | `go mod download` | `go list ./...` |

## 命令化编排

LLM 只需要调用单一入口：

```bash
idd config init
idd config show
idd config check
idd init
idd pick
idd claim 123 feat export
idd install
idd tdd-red -- <test command>
idd verify
idd deliver 123 "feat: export (#123)" "$LOG"
idd finalize 123 456 "$LOG" "AC 5/5 green"
idd cleanup
```

底层脚本仍然存在，但新流程统一通过 `idd.mjs`，避免漏阶段和命令名漂移。

## 配置边界

以下内容不应放进 `.agents/idd.json`：

- webpack/Turbo/Vite 构建规则。
- loader、插件、编译参数。
- 业务环境变量和密钥。
- 某台机器特有的绝对路径。
- 完整的任务依赖图或工作流 DSL。

机器专属路径优先使用环境变量覆盖，例如 `IDD_WT_ROOT`。项目共享配置只保存稳定、可复现的命令和组件关系。
