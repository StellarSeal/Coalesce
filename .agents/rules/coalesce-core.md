# Coalesce Core Agent Rule

Workspace-level rule for Antigravity and rule-aware agentic engines operating on Coalesce.

## Core Directives

1. **AI Artifact Isolation:**
   - Any AI-generated helper scripts, prompt templates, investigation scratchpads, or debug utilities must be placed in `.agents/`.
   - Never commit agent debris, prompt traces, or scratchpad files to the repository root or app workspaces (`apps/`, `shared/`).

2. **VoltAgent Commit Compliance:**
   - Format: `<type>(<scope>): <description>`
   - Scope is mandatory, kebab-case (e.g. `daemon`, `desktop`, `shared`, `agent`, `api`, `db`, `security`, `docs`, `config`, `rules`).
   - Types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`, `security`.
   - Imperative mood, lowercase start, no period, ≤ 50 chars max.
   - Stage files explicitly. Never use blind `git add .` or `git add -A`.
   - Commit subjects, bodies and trailers describe product behavior only; exclude internal increment IDs, phase/task labels, plan paths and agent orchestration details. Review the whole message, not just its format.

3. **Engineering Standards:**
   - **Desktop UI (`apps/desktop`):** Tauri v2 + React 19 + TypeScript. Keep UI lightweight, minimal re-renders, and responsive.
   - **Agent Daemon (`apps/daemon`):** Bun + TypeScript. Use `bun:sqlite` with WAL mode for embedded memory.
   - **Security:** Use `jose` for HS256 JWT tokens. Never persist plaintext server API keys in files or database tables; resolve them via Windows Credential Manager references (`credentials_ref`).

4. **Verification Requirement:**
   - Typecheck modified packages prior to completing tasks:
     - `cd apps/desktop && node ../../node_modules/typescript/bin/tsc --noEmit`
     - `cd apps/daemon && node ../../node_modules/typescript/bin/tsc --noEmit`
