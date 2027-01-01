#!/usr/bin/env node
/**
 * §5.2 agent 入口文档锚定：向仓库根的 AGENTS.md / CLAUDE.md（有则注入，都有都注入）幂等注入
 * docs/prod 文档体系锚点块。文本固定为本脚本常量，幂等三态：
 *   - 标记存在 → 用固定块原地替换（块外一字不碰）
 *   - 标记缺失 → 追加到文件末尾
 *   - 都不存在（AGENTS.md / CLAUDE.md 均无）→ 跳过，exit 0
 * 通用性红线（§9.1）：块文本只引用 docs/prod/ 这一本 skill 自有约定，禁项目特定路径。
 *
 * 用法：node anchor-entry-docs.mjs [repoRoot]（缺省 cwd；run 内在 worktree 根执行，
 * 改动随功能/治理 PR 交付）。输出每行 <status>: <file>，status ∈ injected|updated|ok|skipped|error。
 * 零依赖 node ESM（node>=22），不经 shell。
 */
import { existsSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const START = "<!-- idd:docs-prod-anchor:start -->";
const END = "<!-- idd:docs-prod-anchor:end -->";
const BLOCK = `${START}
## 业务文档体系（idd 维护）

业务现状、流程与政策的**权威来源**是 \`docs/prod/\`（每业务三件套：\`prd.md\` 状态与验收 / \`spec.md\` 流程与场景矩阵 / \`tech.md\` 表字段接口配置）。回答业务问题、评审方案、改代码前，**先查对应业务的 \`docs/prod/<biz>/\`**，不要只从代码或 env 样例反推。文档间冲突以 \`prd.md\` 为准；总地图见 \`docs/prod/README.md\`。
${END}`;

/** 直接探测仓库根两个固定文件名（AGENTS 优先于 CLAUDE；大小写变体在大小写敏感 FS 上天然不命中） */
export function findEntryDocs(root) {
  return ["AGENTS.md", "CLAUDE.md"].filter((name) => existsSync(join(root, name)));
}

/** 幂等注入单文件：返回 injected|updated|ok|error 与新内容（error 时内容不变） */
export function applyAnchor(content) {
  const s = content.indexOf(START);
  const e = content.indexOf(END);
  if (s === -1 && e === -1) {
    const lead = content === "" || content.endsWith("\n\n") ? "" : content.endsWith("\n") ? "\n" : "\n\n";
    return { status: "injected", content: `${content}${lead}${BLOCK}\n` };
  }
  if (s === -1 || e === -1 || e < s) {
    return { status: "error", content, reason: "锚点标记残缺（start/end 不成对）" };
  }
  const next = content.slice(0, s) + BLOCK + content.slice(e + END.length);
  if (next === content) return { status: "ok", content };
  return { status: "updated", content: next };
}

export async function main(argv) {
  const root = resolve(argv[0] ?? process.cwd());
  const docs = findEntryDocs(root);
  if (docs.length === 0) {
    console.log("skipped: no AGENTS.md / CLAUDE.md at repo root");
    return 0;
  }
  let failed = 0;
  for (const name of docs) {
    const file = join(root, name);
    try {
      const { status, content, reason } = applyAnchor(readFileSync(file, "utf8"));
      if (status === "error") {
        console.log(`error: ${name} — ${reason}（人工清理后重跑）`);
        failed++;
        continue;
      }
      if (status !== "ok") writeFileSync(file, content, "utf8");
      console.log(`${status}: ${name}`);
    } catch (err) {
      console.log(`error: ${name} — ${err.message}`);
      failed++;
    }
  }
  return failed ? 1 : 0;
}

// argv[1] 必须 realpath 归一后再比：经软链（.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 CLI 主流程被静默跳过
//（无输出、exit 0——入口文档锚定被跳过）。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
if (process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href) {
  process.exit(await main(process.argv.slice(2)));
}
