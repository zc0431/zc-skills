# zc-skills

[![CI](https://github.com/zc0431/zc-skills/actions/workflows/ci.yml/badge.svg)](https://github.com/zc0431/zc-skills/actions/workflows/ci.yml)

Reusable agent skills maintained by **zc0431**. Each skill lives in its own directory under `skills/` and can be installed independently.

## Skills

| Skill | Purpose | Best for | Entry point |
|---|---|---|---|
| [`idd`](skills/idd/README.md) | Issue-driven development workflow: claim, implement, verify, document, open a PR, wait for CI, merge, and clean up. | unattended development, backlog processing, multi-agent delivery | [`skills/idd/SKILL.md`](skills/idd/SKILL.md) |

## Install

Requirements: Git, Node.js 22+, GitHub CLI, and an authenticated GitHub account.

```bash
git clone https://github.com/zc0431/zc-skills.git ~/zc-skills
mkdir -p .agents/skills
ln -s ~/zc-skills/skills/idd .agents/skills/idd
```

Keep one canonical copy of each skill and link it into repositories. Do not copy the same skill into multiple repositories independently.

## Quick start

Inside a repository with the skill linked:

```text
/idd
```

Common forms:

```text
/idd —target "Add export support"
/idd —target "#123"
/idd —count 3
```

The agent reads the repository instructions, claims an issue, creates an isolated worktree, implements and verifies the change, opens a PR, and follows it through merge or an explicit blocked state.

Generate the optional project-level configuration for multi-stack repositories:

```bash
node /path/to/zc-skills/skills/idd/scripts/cli/idd.mjs config init
```

See [`skills/idd/CONFIG.md`](skills/idd/CONFIG.md) for the configuration schema and LLM setup rules.

## Repository layout

```text
.
├── README.md
├── .github/workflows/ci.yml
└── skills/
    └── idd/
        ├── README.md
        ├── SKILL.md
        ├── CONFIG.md
        ├── ARCHITECTURE.md
        ├── scripts/
        │   ├── cli/
        │   ├── core/
        │   ├── issue/
        │   ├── claim/
        │   ├── execute/
        │   ├── deliver/
        │   ├── recover/
        │   └── governance/
        └── templates/
```

## Development

Run the skill test suite:

```bash
find skills/idd/scripts -name '*.test.mjs' -print0 | xargs -0 node --test
```

When adding a skill, create `skills/<name>/SKILL.md`, add a short `skills/<name>/README.md`, and update the catalog table above.

## Source

`idd` is a standalone snapshot of [`Project-Nine-Studio/share--skills/idd`](https://github.com/Project-Nine-Studio/share--skills/tree/main/idd), sourced from commit [`808e7421`](https://github.com/Project-Nine-Studio/share--skills/commit/808e74217b1926925a82fac25ae6073d8bf0c95c). The upstream `selfhosted-runner-ci` operations test was omitted because it tests a separate skill that is not included here.
