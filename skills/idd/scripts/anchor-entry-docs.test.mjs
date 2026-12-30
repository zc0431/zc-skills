import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findEntryDocs, applyAnchor, main } from "./anchor-entry-docs.mjs";

const START = "<!-- idd:docs-prod-anchor:start -->";
const END = "<!-- idd:docs-prod-anchor:end -->";

test("findEntryDocs: 直接探测两个固定文件名，AGENTS.md 优先于 CLAUDE.md，缺失返回空", () => {
  const dir = mkdtempSync(join(tmpdir(), "anchor-"));
  try {
    assert.deepEqual(findEntryDocs(dir), []);
    writeFileSync(join(dir, "CLAUDE.md"), "x");
    assert.deepEqual(findEntryDocs(dir), ["CLAUDE.md"]);
    writeFileSync(join(dir, "AGENTS.md"), "x");
    assert.deepEqual(findEntryDocs(dir), ["AGENTS.md", "CLAUDE.md"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("applyAnchor: 追加 → 首次注入带空行分隔", () => {
  const { status, content } = applyAnchor("# Title\n\n正文。");
  assert.equal(status, "injected");
  assert.ok(content.includes(START) && content.includes(END));
  assert.match(content, /正文。\n\n<!-- idd:docs-prod-anchor:start -->/);
});

test("applyAnchor: 幂等——重放返回 ok 且内容不变", () => {
  const first = applyAnchor("").content;
  const second = applyAnchor(first);
  assert.equal(second.status, "ok");
  assert.equal(second.content, first);
});

test("applyAnchor: 块内漂移 → updated 原地替换，块外内容保留", () => {
  const first = applyAnchor("头部\n").content;
  const drifted = first.replace("权威来源", "被篡改");
  const third = applyAnchor(drifted);
  assert.equal(third.status, "updated");
  assert.ok(third.content.startsWith("头部\n"));
  assert.ok(third.content.includes("权威来源"));
  assert.equal(third.content, first);
});

test("applyAnchor: 标记残缺 → error 且不动内容", () => {
  const { status, content, reason } = applyAnchor(`前面\n${START}\n只有头没有尾`);
  assert.equal(status, "error");
  assert.equal(content, `前面\n${START}\n只有头没有尾`);
  assert.match(reason, /不成对/);
});

test("main: 集成——注入/幂等/跳过三路径与退出码", async () => {
  const dir = mkdtempSync(join(tmpdir(), "anchor-"));
  try {
    writeFileSync(join(dir, "CLAUDE.md"), "# 约定\n");
    assert.equal(await main([dir]), 0);
    const after = readFileSync(join(dir, "CLAUDE.md"), "utf8");
    assert.ok(after.includes(START));
    assert.equal(await main([dir]), 0); // 幂等重跑不报 error

    const empty = mkdtempSync(join(tmpdir(), "anchor-"));
    try {
      assert.equal(await main([empty]), 0); // 无入口文档 → skipped
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
