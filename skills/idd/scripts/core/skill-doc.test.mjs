// SKILL.md 文档契约机检（#1121）。
//
// 2026-08-28 部署链四层串联事故（#1093/#1106/#1109/#1114）：校验器每轮只报第一个错 +
// conf.d 字典序加载，串联错误逐层遮蔽，CI 盲跑四轮才剥完；本地 docker 同构预检一次剥完。
// 流程修复 = SKILL.md §4.A 增加「部署链改动本地同构预检」条款。本测试钉住条款存在，
// 防止后续被当作冗余删掉——那等于拆掉事故复发的防线。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// 阶段化渐进加载：断言对象 = SKILL.md + 全部分册（契约内容分布跨文件同样有效）
const combined = () => ["SKILL.md", ...readdirSync(SKILL_DIR).filter(f => f.endsWith(".md") && f !== "SKILL.md")]
  .map(f => readFileSync(join(SKILL_DIR, f), "utf8")).join("\n");

test("SKILL.md §4.A 记载部署链本地同构预检条款（#1121）", () => {
  const md = combined();
  assert.ok(md.includes("部署链改动本地同构预检"), "SKILL.md 缺少部署链本地同构预检条款——串联遮蔽事故的流程防线被移除？");
  assert.ok(md.includes("容器内自检挂载真实落地"), "预检条款缺少挂载假阳性防线（本次事故中 MSYS 路径改写曾造成假绿灯）");
  assert.ok(md.includes("不得静默跳过"), "预检条款缺少 docker 不可用时的显式降级要求");
});

test("SKILL.md 正文零 #N issue 引用（文档纪律——追溯锚点用 F-x，story 归 issue 本体）", () => {
  const md = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8"); // 仅正文——分册允许承载 #N 追溯锚点
  const hits = md.match(/#\d{2,4}/g) ?? [];
  assert.equal(hits.length, 0, `SKILL.md 残留 issue 引用: ${hits.join(",")}——按 ITERATION.md 文档纪律移除`);
});
