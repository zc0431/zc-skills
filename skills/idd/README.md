# idd — Issue-Driven Development

[![CI](https://github.com/zc0431/zc-skills/actions/workflows/ci.yml/badge.svg)](https://github.com/zc0431/zc-skills/actions/workflows/ci.yml)

`idd` turns a GitHub issue into a complete development delivery: claim the issue, create an isolated worktree, implement and test the change, update documentation, open a pull request, follow CI, merge, and clean up.

It is designed for coding agents that need to process a backlog without stepping on other agents or human work.

## Why idd

- **Global claim, single owner** — one issue has one active owner, reducing duplicate work.
- **Isolated execution** — every run uses its own worktree, branch, logs, and identity.
- **Mechanical delivery** — scripts handle claim arbitration, rebase, PR creation, CI waiting, merge confirmation, and cleanup.
- **Documentation in the same loop** — code, specs, product docs, and acceptance evidence are delivered together.
- **Recoverable and auditable** — interrupted runs can be recovered, and every decision leaves a log trail.
- **Governance mode** — when the issue pool is empty, the agent inspects architecture, quality, security, UI, and documentation instead of idling.

## Requirements

| Requirement | Notes |
|---|---|
| Node.js | 22 or newer |
| Git | required for worktree and branch isolation |
| GitHub CLI | must be authenticated with access to the target repository |
| Repository instructions | `CLAUDE.md` or `AGENTS.md`; `docs/git-workflow.md` is strongly recommended |
| CI | optional for local use, required for the full merge gate |

## Install

Clone this repository once, then link the skill into each repository that should use it:

```bash
git clone https://github.com/zc0431/zc-skills.git ~/zc-skills
cd /path/to/your/repo
mkdir -p .agents/skills
ln -s ~/zc-skills/skills/idd .agents/skills/idd
```

The skill must remain a single canonical entity. Use links instead of independent copies so updates do not fork across repositories.

## Quick start

Run an unattended development loop:

```text
/idd
```

Target one issue or one feature:

```text
/idd —target "#123"
/idd —target "Add CSV export"
```

Process several issues serially in one session:

```text
/idd —count 3
```

The agent does not ask questions during a run. Missing decisions are recorded as blockers or follow-up issues.

## Project configuration

Generate a thin project config once, then commit it with the repository:

```bash
node /path/to/zc-skills/skills/idd/scripts/cli/idd.mjs config init
node /path/to/zc-skills/skills/idd/scripts/cli/idd.mjs config check
```

The generated `.agents/idd.json` describes components, install/readiness/verification commands, and runtime limits. It supports multi-stack repositories without sharing `node_modules` or virtual environments. See [CONFIG.md](CONFIG.md) for the LLM configuration rules.

## Workflow

```mermaid
flowchart LR
    A[Issue pool] --> B[Claim and lock]
    B --> C[Isolated worktree]
    C --> D[Spec or PRD]
    D --> E[TDD implementation]
    E --> F[Local verification]
    F --> G[Documentation update]
    G --> H[Pull request]
    H --> I[CI and review]
    I --> J[Merge and close]
    J --> K[Cleanup]
    I -->|Failure or conflict| L[Repair or record blocker]
    L --> H
```

## Operating modes

| Mode | Trigger | Result |
|---|---|---|
| Automatic | `/idd` | Claims the highest-priority eligible issue and completes one delivery loop |
| Targeted | `/idd —target "#123"` | Locks the run to one issue |
| Feature intake | `/idd —target "Add export"` | Finds or creates an issue, then implements it |
| Batch | `/idd —count 3` | Runs three complete issue loops serially |
| Governance | Issue pool is empty | Inspects the repository and records actionable findings |

## Safety model

`idd` is conservative by default:

- The main checkout is treated as the human workspace. Agents write only in run worktrees, log directories, and GitHub.
- Direct pushes to `main`, force-pushing shared branches, and bypassing hooks are forbidden.
- Secrets, production credentials, migrations, file deletion, and workflow changes require explicit approval.
- A red verification loop preserves the worktree instead of deleting unfinished work.
- A PR is closed only after its acceptance criteria and documentation status are checked.

These controls reduce coordination failures; they do not replace code review or domain judgment.

## Documentation map

| Document | Use it when |
|---|---|
| [`SKILL.md`](SKILL.md) | You need the execution contract and command sequence |
| [`CONFIG.md`](CONFIG.md) | You are configuring install, readiness, verification, or runtime limits |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | You are changing scripts, identity, locking, or lifecycle behavior |
| [`EXEC.md`](EXEC.md) | You are implementing a change and need the review, spec, TDD, and verification rules |
| [`DELIVER.md`](DELIVER.md) | You are committing, opening a PR, handling conflicts, or finalizing |
| [`GOVERNANCE.md`](GOVERNANCE.md) | The issue pool is empty and the agent must find useful work |
| [`RECOVERY.md`](RECOVERY.md) | A run was interrupted or left orphaned state |
| [`FAULTS.md`](FAULTS.md) | You are diagnosing a known failure pattern |
| [`SCRIPTS.md`](SCRIPTS.md) | You need the script responsibility index |

## Development

Run all tests:

```bash
find skills/idd/scripts -name '*.test.mjs' -print0 | xargs -0 node --test
```

The suite uses Node's built-in test runner and has no package-install step. Some integration cases are platform-specific and skip when the required operating-system features are unavailable.

## Source and licensing

This directory is a standalone snapshot of [`Project-Nine-Studio/share--skills/idd`](https://github.com/Project-Nine-Studio/share--skills/tree/main/idd) at commit [`808e7421`](https://github.com/Project-Nine-Studio/share--skills/commit/808e74217b1926925a82fac25ae6073d8bf0c95c).

The upstream snapshot did not include a license file. Confirm the upstream licensing terms before redistributing or modifying the code outside your own account.
