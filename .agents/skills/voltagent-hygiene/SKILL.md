---
name: voltagent-hygiene
description: Apply to every repository change. Enforce one verified logical change per commit, feature-scoped README updates when requested, explicit staging, and VoltAgent commit standards.
---

# VoltAgent Hygiene Guidelines

Enforces repository cleanliness and standards across autonomous agent operations.

## 1. Commit Message Standard

All commits must match the following Conventional Commit specification:

```text
<type>(<scope>): <description>
```

### Constraints:
- **Scope is Mandatory:** Non-empty, alphanumeric kebab-case (e.g. `daemon`, `desktop`, `shared`, `agent`, `api`, `db`, `security`, `docs`, `config`, `rules`).
- **Allowed Types:**
  - `feat`: New feature or user-facing capability.
  - `fix`: Bug fix.
  - `docs`: Documentation updates.
  - `style`: Formatting, missing semicolons, no code logic changes.
  - `refactor`: Code restructuring without bug fix or feature addition.
  - `perf`: Performance optimization.
  - `test`: Adding or correcting tests.
  - `build`: Build system or external dependency updates.
  - `ci`: CI configuration changes.
  - `chore`: Miscellaneous housekeeping tasks.
  - `revert`: Reverting prior commits.
  - `security`: Vulnerability fixes, hardening, secret management.
- **Imperative Voice:** Begin with an active imperative verb (e.g. `add`, `fix`, `update`, `remove`).
- **No Trailing Dot:** Never end the subject line with a period.
- **Length Limit:** 50 characters maximum for the subject line.
- **Public Wording:** Describe the actual product change. Never include internal increment identifiers (e.g. I0, I1A, I1B), phase/task labels, plan filenames, agent/reviewer identities, or orchestration details in commit subjects, bodies, or trailers. Do not copy internal task references from generic commit examples.
- **Message Review:** Inspect the entire proposed message against the staged diff before committing; reject internal planning references even when the subject format passes.

## 2. Allowed vs Prohibited Artifacts

### Allowed:
- Product source code in `apps/` and `shared/`
- Requested integration tests and unit tests
- Official project documentation (`README.md`, `LICENSE`, etc.)
- Structured agent skills, rules, and configuration stored under `.agents/`

### Prohibited:
- Ephemeral agent scratchpads, prompt logs, or debug dumps in source directories
- Agent test scripts or temp files in project root
- Plaintext API tokens, private keys, or credentials anywhere in git history

## 3. Change Boundaries & README Updates

- Commit each completed, verified logical change before starting an unrelated change. Do not accumulate features for a bulk commit.
- Keep implementation, its regression tests, and directly related documentation together. A logical change may span files; do not split it into broken intermediate commits.
- When a README update is requested, update only the sections relevant to that feature and include those README hunks in the feature's commit, not a later bulk documentation commit.
- Preserve unrelated pre-existing edits, including README edits. Stage only the current change's files or hunks; if ownership cannot be separated safely, stop and ask rather than commit someone else's work.
- Failed verification blocks the commit. Report the blocker instead of committing unverified work.
- Commit authorization does not authorize a push; push only when separately requested.

## 4. Staging & Verification Workflow

1. **Targeted Staging:** Explicitly stage intended files with `git add <path/to/file>`. Do not use `git add .` or `git add -A`.
2. **Diff Inspection:** Run `git diff --cached` to verify changes and ensure zero secrets or unintended files are staged.
3. **Pre-Commit Verification:** Run the relevant TypeScript typecheck:
   - Desktop: `cd apps/desktop && node ../../node_modules/typescript/bin/tsc --noEmit`
   - Daemon: `cd apps/daemon && node ../../node_modules/typescript/bin/tsc --noEmit`
4. **Post-Commit Audit:** Verify subject format via `git log -1 --format=%s`.
