// CI path filter 行为模拟器：复现 GitHub Actions 的 paths / paths-ignore 语义。
// 用途：本地 + skill-test 验证 ci.yml / skill-test.yml 等工作流的触发条件。
// 零依赖（不引入 minimatch/js-yaml）——用 node 内置实现路径段匹配 + 手工 YAML 解析。
//
// 用法：node .agents/skills/idd/scripts/execute/path-filter-sim.mjs <workflow-name> <changed-files...>

import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const [, , workflowName, ...files] = process.argv;
if (!workflowName || files.length === 0) {
  console.error("用法: node path-filter-sim.mjs <workflow> <files...>");
  process.exit(2);
}

/** GitHub Actions glob 风格匹配：** 匹配零或多段（含零段）；* 匹配单段。 */
function globMatch(pattern, str) {
  const norm = (s) => s.replace(/^\.\//, "");
  const pParts = norm(pattern).split("/");
  const sParts = norm(str).split("/");
  return matchParts(pParts, 0, sParts, 0);
}

function matchParts(p, pi, s, si) {
  if (pi === p.length) return si === s.length;
  if (p[pi] === "**") {
    if (matchParts(p, pi + 1, s, si)) return true;
    if (si < s.length) return matchParts(p, pi, s, si + 1);
    return false;
  }
  if (si >= s.length) return false;
  const re = new RegExp(
    "^" +
      p[pi]
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]") +
      "$",
  );
  if (!re.test(s[si])) return false;
  return matchParts(p, pi + 1, s, si + 1);
}

const HERE = dirname(fileURLToPath(import.meta.url));
function findRepoRoot(start) {
  let cur = resolve(start);
  while (true) {
    if (existsSync(join(cur, ".github", "workflows"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) throw new Error("找不到仓库根（.github/workflows 不存在）");
    cur = parent;
  }
}
const REPO_ROOT = findRepoRoot(HERE);
const wfPath = join(REPO_ROOT, ".github", "workflows", `${workflowName}.yml`);
const text = readFileSync(wfPath, "utf8");

const triggers = parseOnBlock(text);
let triggered = false;
const evalLog = [];

for (const [event, cfg] of Object.entries(triggers)) {
  if (!cfg || typeof cfg !== "object") continue;
  if (event === "workflow_run") {
    evalLog.push({ event, type: "workflow_run", note: "无路径语义（上游 workflow 决定）" });
    continue;
  }
  if (event === "workflow_dispatch") {
    evalLog.push({ event, type: "workflow_dispatch", note: "手动触发器，绕过路径过滤（设计意图）" });
    continue;
  }
  const paths = cfg.paths ?? [];
  const pathsIgnore = cfg["paths-ignore"] ?? [];

  const candidates = paths.length === 0
    ? files
    : files.filter((f) => paths.some((p) => globMatch(p, f)));

  const passedPathsFilter = candidates.length > 0;
  const allIgnored = pathsIgnore.length > 0
    && candidates.length > 0
    && candidates.every((f) => pathsIgnore.some((p) => globMatch(p, f)));

  const fire = passedPathsFilter && !allIgnored;
  evalLog.push({ event, paths, pathsIgnore, candidates, allIgnored, fire });
  if (fire) triggered = true;
}

console.log(`workflow=${workflowName} triggered=${triggered}`);
for (const r of evalLog) {
  console.log(`  [${r.event}] ${r.type ? `(${r.type}) ${r.note}` : `paths=${JSON.stringify(r.paths)} paths-ignore=${JSON.stringify(r.pathsIgnore)}`}`);
  if (!r.type) {
    console.log(`    candidates=${JSON.stringify(r.candidates)} allIgnored=${r.allIgnored} fire=${r.fire}`);
  }
}

process.exit(triggered ? 0 : 1);

function parseOnBlock(yaml) {
  const lines = yaml.split("\n");
  let inOn = false;
  let baseIndent = -1;
  const result = {};
  let currentKey = null;

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (line.startsWith("#")) continue;
    if (!inOn) {
      const m = line.match(/^on:\s*$/);
      if (m) {
        inOn = true;
        baseIndent = 0;
      }
      continue;
    }
    if (line === "") continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) {
      inOn = false;
      continue;
    }
    if (indent === 2) {
      const m = line.match(/^\s{2}(\S+):\s*$/);
      if (m) {
        currentKey = m[1];
        result[currentKey] = {};
      } else if (currentKey) {
        const inline = line.match(/^\s{2}(\S+):\s*$/);
        if (inline) {
          currentKey = inline[1];
          result[currentKey] = {};
        }
      }
    } else if (currentKey && indent === 4) {
      const itemMatch = line.match(/^\s{4}(\S+):\s*$/);
      if (itemMatch) {
        const key = itemMatch[1];
        result[currentKey][key] = [];
      }
    } else if (currentKey && indent === 6) {
      const item = line.match(/^\s{6}-\s+'?([^']+)'?\s*$/);
      if (item) {
        const lastArr = Object.keys(result[currentKey]).filter(
          (k) => Array.isArray(result[currentKey][k]),
        );
        if (lastArr.length > 0) {
          result[currentKey][lastArr[lastArr.length - 1]].push(item[1]);
        }
      }
    }
  }
  return result;
}