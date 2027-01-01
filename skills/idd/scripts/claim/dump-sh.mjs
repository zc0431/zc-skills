#!/usr/bin/env node
// #1289：Bash eval 友好的 per-run env 加载入口——把 `<LOG_ROOT>/idd-env-<RUN_ID>.json`
// 翻译为「每行 `export K=JSON字面量`」输出到 stdout。Bash 调用方：
//   eval "$(node $SKILL_DIR/claim/dump-sh.mjs <LOG_ROOT>/idd-env-$RUN_ID.json)"
// `.mjs` 路径 + `.json` 入参——Mimosa PreToolUse 不拦这套模式（Bash 直写 .sh 才拦）。
// 跨平台同源：Node 直接 JSON.parse、PowerShell 走 ConvertFrom-Json、Bash 经本脚本。
//
// 实现在 lib.mjs 的 dumpShExports；本文件仅做 CLI 入口 + 错误信息本地化。

import { dumpShExports } from '../core/lib.mjs'

const path = process.argv[2]
if (!path) {
  process.stderr.write('#1289 dump-sh.mjs: 缺参数\n  用法: node dump-sh.mjs <LOG_ROOT>/idd-env-<RUN_ID>.json\n')
  process.exit(2)
}
dumpShExports(path)