// GitHub Actions workflow 路径触发器语义回归测试（#570 / #573 / #583）。
// 模拟器自身的行为契约见 path-filter-sim.mjs 的注释。
//
// #583 重构（Phase 1）：CI 由单体 ci.yml 拆成 10 个并行/串行 workflow（按多包
// monorepo 拓扑细分）。shared 不再独立 workflow，由 consumer 自动构建。
// integration 按 api/web 拆分。本测试覆盖全部 11 个 workflow 的路径触发契约：
//   ci-guard                 PR 协作规范（#603 起无 paths 过滤，兼作 auto-merge 统一入口）
//   ci-api                   apps/api + packages
//   ci-web                   apps/web + packages
//   ci-admin                 apps/admin + packages
//   ci-integration-api       apps/api/** only（精准按域触发）
//   ci-integration-web       apps/web/** only（精准按域触发，占位）
//   skill-test               .agents/skills + scripts/**/*.test.*（旁路）
//   deploy                   main push，apps + deploy/
//   auto-rebase              main push，无过滤（家务活）
//   auto-merge               workflow_run，监听多 CI workflow
//   main-watchdog            workflow_run on main，监听多 CI workflow

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
// 宿主上下文守卫：这些用例断言的是宿主 monorepo 的 11 个 workflow 触发契约——
// 实体仓库（share--skills）没有 .github/workflows/ci-*.yml，宿主缺位时整文件 skip（#拆册适配）。
const HOST_WORKFLOWS = existsSync(join(HERE, "..", "..", "..", "..", "..", ".github", "workflows"));
const tcase = (name, fn) => test(name, { skip: HOST_WORKFLOWS ? false : "宿主 monorepo 上下文缺失（workflow 文件不存在）" }, fn);
const SIM = join(HERE, "path-filter-sim.mjs");

function runSim(workflow, ...files) {
  try {
    execFileSync("node", [SIM, workflow, ...files], { encoding: "utf8" });
    return true;
  } catch (e) {
    if (e.status === 1) return false;
    throw e;
  }
}

// ===== ci-guard.yml：PR 协作规范（分支/合并/契约/迁移）=====

tcase("ci-guard: 业务包改动 → 触发", () => {
  assert.equal(runSim("ci-guard", "apps/api/src/main.ts"), true);
  assert.equal(runSim("ci-guard", "packages/shared/src/index.ts"), true);
});

tcase("ci-guard: 根构建配置 → 触发", () => {
  assert.equal(runSim("ci-guard", "pnpm-lock.yaml"), true);
  assert.equal(runSim("ci-guard", "turbo.json"), true);
});

// #603：ci-guard 去掉 paths 白名单，改为对**所有 PR** 触发，兼任 auto-merge 的统一入口。
// 此前纯 docs/** PR 既不触发 ci-* 也不触发 skill-test，没有任何 workflow_run 入口，
// auto-merge 永不被调用——治理 run 的文档 PR 只能人工合并。
// 代价是每个 PR 多跑一个秒级 job；收益是「分支命名」「禁 merge 提交」两项协作规范真正
// 对所有 PR 生效（另两项检查天然条件性，对文档 PR 是 no-op）。
tcase("ci-guard: 无 paths 过滤——文档/配置/skills 改动同样触发（#603 统一入口）", () => {
  assert.equal(runSim("ci-guard", ".gitignore"), true);
  assert.equal(runSim("ci-guard", ".agents/skills/idd/SKILL.md"), true);
  assert.equal(runSim("ci-guard", "CLAUDE.md"), true);
  assert.equal(runSim("ci-guard", "docs/git-workflow.md"), true);
  assert.equal(runSim("ci-guard", "docs/prod/cicd/architecture.md"), true);
});

// ===== ci-api.yml：apps/api 构建 + 单测（detect: turbo query affected）=====

tcase("ci-api: apps/api/** → 触发", () => {
  assert.equal(runSim("ci-api", "apps/api/src/main.ts"), true);
  assert.equal(runSim("ci-api", "apps/api/prisma/schema.prisma"), true);
});

tcase("ci-api: 共享契约（packages/**）→ 触发（传递依赖）", () => {
  assert.equal(runSim("ci-api", "packages/shared/src/index.ts"), true);
});

tcase("ci-api: 纯 apps/web / apps/admin 改动 → 不触发", () => {
  assert.equal(runSim("ci-api", "apps/web/src/main.vue"), false);
  assert.equal(runSim("ci-api", "apps/admin/src/main.ts"), false);
});

// ===== ci-web.yml：apps/web 构建 + typecheck =====

tcase("ci-web: apps/web/** → 触发", () => {
  assert.equal(runSim("ci-web", "apps/web/src/main.vue"), true);
});

tcase("ci-web: 共享契约 → 触发", () => {
  assert.equal(runSim("ci-web", "packages/shared/src/index.ts"), true);
});

tcase("ci-web: 纯 apps/api / apps/admin 改动 → 不触发", () => {
  assert.equal(runSim("ci-web", "apps/api/src/main.ts"), false);
  assert.equal(runSim("ci-web", "apps/admin/src/main.ts"), false);
});

// ===== ci-admin.yml：apps/admin 构建 + typecheck =====

tcase("ci-admin: apps/admin/** → 触发", () => {
  assert.equal(runSim("ci-admin", "apps/admin/src/main.ts"), true);
});

tcase("ci-admin: 共享契约 → 触发", () => {
  assert.equal(runSim("ci-admin", "packages/shared/src/index.ts"), true);
});

tcase("ci-admin: 纯 apps/api / apps/web 改动 → 不触发", () => {
  assert.equal(runSim("ci-admin", "apps/api/src/main.ts"), false);
  assert.equal(runSim("ci-admin", "apps/web/src/main.vue"), false);
});

// ===== ci-integration-api.yml：精准按域触发（apps/api/** only）=====

tcase("ci-integration-api: apps/api/** → 触发", () => {
  assert.equal(runSim("ci-integration-api", "apps/api/src/main.ts"), true);
});

tcase("ci-integration-api: 纯 packages/** 改动 → 不触发（精准按域，不混入）", () => {
  // #583 关键约束：shared 单独改不触发 api e2e——consumer workflow 的 build/test
  // 已经验证 shared，integration 只管 api 域行为
  assert.equal(runSim("ci-integration-api", "packages/shared/src/index.ts"), false);
});

tcase("ci-integration-api: 纯 apps/web / apps/admin → 不触发", () => {
  assert.equal(runSim("ci-integration-api", "apps/web/src/main.vue"), false);
  assert.equal(runSim("ci-integration-api", "apps/admin/src/main.ts"), false);
});

tcase("ci-integration-api: 纯 .gitignore / .agents/ / *.md → 不触发", () => {
  assert.equal(runSim("ci-integration-api", ".gitignore"), false);
  assert.equal(runSim("ci-integration-api", ".agents/skills/idd/SKILL.md"), false);
  assert.equal(runSim("ci-integration-api", "CLAUDE.md"), false);
});

// ===== ci-integration-web.yml：精准按域触发（apps/web/** only，占位）=====

tcase("ci-integration-web: apps/web/** → 触发", () => {
  assert.equal(runSim("ci-integration-web", "apps/web/src/main.vue"), true);
});

tcase("ci-integration-web: 纯 apps/api / apps/admin / packages → 不触发", () => {
  assert.equal(runSim("ci-integration-web", "apps/api/src/main.ts"), false);
  assert.equal(runSim("ci-integration-web", "apps/admin/src/main.ts"), false);
  assert.equal(runSim("ci-integration-web", "packages/shared/src/index.ts"), false);
});

// ===== skill-test.yml：旁路 =====

tcase("skill-test: .agents/skills/** → 触发", () => {
  assert.equal(runSim("skill-test", ".agents/skills/idd/scripts/issue/pick-issue.test.mjs"), true);
  assert.equal(runSim("skill-test", ".agents/skills/idd/SKILL.md"), true);
});

tcase("skill-test: scripts/**/*.test.{mjs,ts} → 触发", () => {
  assert.equal(runSim("skill-test", "scripts/git-hooks/lib.test.mjs"), true);
  assert.equal(runSim("skill-test", "scripts/mcp-smoke-expect.test.mjs"), true);
});

tcase("skill-test: 业务路径改动 → 不触发（白名单外）", () => {
  assert.equal(runSim("skill-test", "apps/web/src/main.ts"), false);
  assert.equal(runSim("skill-test", "packages/shared/index.ts"), false);
});

// ===== deploy.yml：生产部署（main push only）=====

tcase("deploy: 业务包改动推 main → 触发", () => {
  assert.equal(runSim("deploy", "apps/api/src/main.ts"), true);
  assert.equal(runSim("deploy", "apps/web/dist/index.html"), true);
  assert.equal(runSim("deploy", "apps/admin/src/main.ts"), true);
});

tcase("deploy: 共享契约 / 部署配置 / 锁文件 → 触发", () => {
  assert.equal(runSim("deploy", "packages/shared/index.ts"), true);
  assert.equal(runSim("deploy", "deploy/nginx/aideo.conf"), true);
  assert.equal(runSim("deploy", "pnpm-lock.yaml"), true);
});

tcase("deploy: 纯 .agents/ / .gitignore / *.md / docs/ → 不触发", () => {
  assert.equal(runSim("deploy", ".agents/skills/idd/scripts/core/lib.mjs"), false);
  assert.equal(runSim("deploy", ".gitignore"), false);
  assert.equal(runSim("deploy", "CLAUDE.md"), false);
  assert.equal(runSim("deploy", "docs/git-workflow.md"), false);
});

tcase("deploy: workflow 自身改动 → 触发（paths 含 .github/workflows/deploy.yml）", () => {
  assert.equal(runSim("deploy", ".github/workflows/deploy.yml"), true);
});

// ===== auto-rebase.yml：main push，无过滤（家务活）=====

tcase("auto-rebase: #573 任何 push 到 main 都触发（无路径过滤）", () => {
  assert.equal(runSim("auto-rebase", "apps/api/src/foo.ts"), true);
  assert.equal(runSim("auto-rebase", ".agents/skills/idd/scripts/core/lib.mjs"), true);
  assert.equal(runSim("auto-rebase", ".gitignore"), true);
  assert.equal(runSim("auto-rebase", "CLAUDE.md"), true);
});

// ===== auto-merge.yml + main-watchdog.yml：workflow_run，无路径语义 =====

tcase("auto-merge + main-watchdog: workflow_run 触发器（无路径过滤）", () => {
  assert.equal(runSim("auto-merge", ".agents/skills/idd/scripts/core/lib.mjs"), false);
  assert.equal(runSim("main-watchdog", ".agents/skills/idd/scripts/core/lib.mjs"), false);
});

// ===== 共同契约：CI/CD 各司其职，不重叠 =====

tcase("纯 skills 改动 → 触发 skill-test + ci-guard，其余 CI 一律不触发", () => {
  const skillFile = ".agents/skills/idd/scripts/core/lib.mjs";
  assert.equal(runSim("skill-test", skillFile), true, "skill-test 必须触发");
  // #603：ci-guard 无 paths 过滤，作为 auto-merge 统一入口对所有 PR 触发
  assert.equal(runSim("ci-guard", skillFile), true, "ci-guard 是统一入口，任何 PR 都触发");

  // 其余 ci-* 系列：不触发（skills 不在 apps/packages 白名单）
  for (const wf of ["ci-api", "ci-web", "ci-admin", "ci-integration-api", "ci-integration-web"]) {
    assert.equal(runSim(wf, skillFile), false, `${wf} 不应被纯 skill 改动触发`);
  }
  // deploy / auto-merge / main-watchdog：均不触发
  assert.equal(runSim("deploy", skillFile), false);
  assert.equal(runSim("auto-rebase", skillFile), true, "auto-rebase 任何 main push 都触发");
});

tcase("纯 apps/api 改动 → ci-guard / ci-api / ci-integration-api 触发，ci-web/admin/integration-web 不触发", () => {
  const apiFile = "apps/api/src/main.ts";
  // 必触发（与 api 直接相关）
  assert.equal(runSim("ci-guard", apiFile), true);
  assert.equal(runSim("ci-api", apiFile), true);
  assert.equal(runSim("ci-integration-api", apiFile), true);

  // 不触发（与 api 无关的包）
  assert.equal(runSim("ci-web", apiFile), false);
  assert.equal(runSim("ci-admin", apiFile), false);
  assert.equal(runSim("ci-integration-web", apiFile), false, "#583 关键：api 改不触发 web e2e（精准按域）");
});

tcase("纯 shared 改动 → ci-guard / ci-api / ci-web / ci-admin 触发，integration 不触发", () => {
  // 共享契约是消费端依赖，shared 改了 consumer 必须重跑（build/test/typecheck
  // 各自验证）；integration 是 api/web 域行为，shared 不直接触发 e2e
  const sharedFile = "packages/shared/src/index.ts";
  for (const wf of ["ci-guard", "ci-api", "ci-web", "ci-admin"]) {
    assert.equal(runSim(wf, sharedFile), true, `${wf} 必须被 shared 改动触发`);
  }
  // 关键约束：shared 单独改不触发 integration（精准按域）
  assert.equal(runSim("ci-integration-api", sharedFile), false, "#583 关键：shared 改不触发 api e2e");
  assert.equal(runSim("ci-integration-web", sharedFile), false, "#583 关键：shared 改不触发 web e2e");
});

tcase("纯 apps/admin 改动 → ci-guard / ci-admin 触发，其他不触发（admin 无 e2e）", () => {
  const adminFile = "apps/admin/src/main.ts";
  assert.equal(runSim("ci-guard", adminFile), true);
  assert.equal(runSim("ci-admin", adminFile), true);
  assert.equal(runSim("ci-api", adminFile), false);
  assert.equal(runSim("ci-web", adminFile), false);
  // admin 无 e2e
  assert.equal(runSim("ci-integration-api", adminFile), false);
  assert.equal(runSim("ci-integration-web", adminFile), false);
});

tcase("纯 pnpm-lock.yaml / turbo.json 改动 → ci-guard + ci-api/ci-web/ci-admin 全触发，integration 不触发", () => {
  // 锁文件/turbo.json 变了等于 monorepo 全链路 invalidate → 各包 build/test 必须重跑
  // 但 integration 是按包路径精准触发，pnpm-lock 不触发（#583 关键约束）
  for (const lockfile of ["pnpm-lock.yaml", "turbo.json"]) {
    for (const wf of ["ci-guard", "ci-api", "ci-web", "ci-admin"]) {
      assert.equal(runSim(wf, lockfile), true, `${wf} 必须被 ${lockfile} 改动触发`);
    }
    // 关键约束：pnpm-lock 改不触发 integration
    assert.equal(runSim("ci-integration-api", lockfile), false, `pnpm-lock 不应触发 ci-integration-api`);
    assert.equal(runSim("ci-integration-web", lockfile), false, `pnpm-lock 不应触发 ci-integration-web`);
  }
});

tcase("纯非业务改动（.gitignore + CLAUDE.md）→ 只触发 ci-guard，其余 CI/CD 一律不触发", () => {
  const files = [".gitignore", "CLAUDE.md"];
  // #603：ci-guard 是 auto-merge 的统一入口，必须对这类 PR 也触发——否则它们没有任何
  // workflow_run 入口，auto-merge 永不被调用，打了标签也只能人工合并。
  assert.equal(runSim("ci-guard", ...files), true, "ci-guard 是统一入口，任何 PR 都触发");
  const shouldNotFire = [
    "ci-api", "ci-web", "ci-admin",
    "ci-integration-api", "ci-integration-web",
    "skill-test", "deploy",
    "auto-merge", "main-watchdog",
  ];
  for (const wf of shouldNotFire) {
    assert.equal(runSim(wf, ...files), false, `${wf} 不应被纯非业务改动触发`);
  }
  // auto-rebase 是无过滤的家务活
  assert.equal(runSim("auto-rebase", ...files), true);
});

tcase("#583 关键约束：ci-integration 仅在对应包路径触发，互不串扰", () => {
  // 验证 integration-api 与 integration-web 完全独立（精准按域）
  assert.equal(runSim("ci-integration-api", "apps/api/src/main.ts"), true);
  assert.equal(runSim("ci-integration-api", "apps/web/src/main.vue"), false);
  assert.equal(runSim("ci-integration-web", "apps/web/src/main.vue"), true);
  assert.equal(runSim("ci-integration-web", "apps/api/src/main.ts"), false);
});