# Coalesce Agent Operating Guidelines

Ground rules for autonomous agentic models and AI coding assistants operating on the Coalesce codebase.

---

## 1. Directory & Artifact Organization

- **AI-Generated Artifacts Must Live in `.agents/`:** All AI-specific tools, skills, scratchpads, workflows, session references, and prompt definitions must be organized exclusively under `.agents/`.
- **Zero Pollution in Product Trees:** Do not create ad-hoc scripts, debug helpers, test dumps, or temporary markdown plans in project root, `apps/`, or `shared/`.
- **Allowed Project Artifacts:** Product code, requested tests, user-facing documentation, and project configuration are valid artifacts. All other agent-only tooling belongs strictly in `.agents/`.

---

## 2. VoltAgent Commit Guidelines

All commits created by or on behalf of AI agents must adhere strictly to VoltAgent standards:

### Commit Format
```text
<type>(<scope>): <description>
```

- **Scope is Mandatory:** Non-empty and kebab-case.
  - Allowed scopes: `daemon`, `desktop`, `shared`, `agent`, `api`, `db`, `security`, `docs`, `config`, `rules`.
- **Allowed Types:** `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`, `security`.
- **Imperative Mood:** Use active verb (e.g., `add`, `fix`, `update`, `refactor`), not past tense (`added`, `fixed`).
- **No Trailing Period:** Never end the subject line with a dot.
- **Length Limit:** Subject line must not exceed 50 characters.
- **Never Use Generic Messages:** "update code", "fix bugs", or "make changes" are strictly prohibited.

---

## 3. Git Staging & Hygiene

- **Explicit Staging:** Never use blind `git add .` or `git add -A`. Stage only files explicitly modified as part of the assigned task.
- **Pre-Commit Review:** Inspect `git diff --cached` / `git status --short` before committing to ensure no unintended files, secrets, or ephemeral logs are staged.
- **Post-Commit Verification:** Run `git log -1 --format=%s` to verify format compliance.
- **No Plaintext Secrets:** Ensure zero credentials, tokens, or private endpoints enter the repository.

---

## 4. Verification Before Completion

- Run the smallest meaningful typecheck or test covering the modified package before claiming work is finished.
  - Desktop: `cd apps/desktop && node ../../node_modules/typescript/bin/tsc --noEmit`
  - Daemon: `cd apps/daemon && node ../../node_modules/typescript/bin/tsc --noEmit`
- Report evidence of successful verification.

---

## 5. Core Skill References

Before modifying code, consult canonical guidelines:
- Workspace rules: [`.agents/rules/coalesce-core.md`](.agents/rules/coalesce-core.md)
- VoltAgent hygiene skill: [`.agents/skills/voltagent-hygiene/SKILL.md`](.agents/skills/voltagent-hygiene/SKILL.md)
- Architecture details: [`.agents/skills/coalesce-architecture/SKILL.md`](.agents/skills/coalesce-architecture/SKILL.md)
