# goose Compaction & Skills — Port Reference

Source: research delegate 20261021_17 (completed 2026-10-21, verified against `aaif-goose/goose` main branch source). Feeds: Main UI increments 8 (compact) + 9 (skills).

## 1. Session Compaction

### Size tracking
- Primary: `session.usage.total_tokens` from last provider response + `unreported_tool_tokens` (tool responses since last inference, tokenizer-counted). Fallback: `count_context_tokens` — tokenizer estimate of **agent-visible** messages only.
- Context limit: `get_context_limit(provider, model_name)`.

### Triggers
- **Auto**: `CompactionOperation::run` — only ahead of an inference (skips if last effective role is Assistant). Threshold = `GOOSE_AUTO_COMPACT_THRESHOLD` (default **0.8**) min'd with `GOOSE_AUTO_COMPACT_TOKEN_LIMIT / context_limit` (default limit 225k tokens). Threshold ≤0 or ≥1 disables.
- **Reactive**: on `ContextLengthExceeded` error — hide error, compact; capped `MAX_CONTEXT_ERROR_COMPACTIONS = 2` per session.
- **Manual**: `/compact` and `/clear` slash commands.
- Providers with `manages_own_context()` are skipped entirely.

### Algorithm (`compact_messages`)
1. Summarize **all agent-visible messages** (turn-context events excluded). Nothing kept verbatim except:
   - **Most recent text-only user message** (non-manual compact): re-appended after the summary so the current prompt survives.
2. Original messages: **kept in history but flipped `agent_invisible`** (still user-visible in UI). Not deleted.
3. Summary: single **user-role message** with `MessageMetadata::agent_only()` — a real message, not frontmatter.
4. Appended assistant "continuation" message: "Your context was compacted. The previous message contains a summary… Do not mention that you read a summary…" (3 variants: manual / conversation / tool-loop).
5. `CompactConversation` effect → persisted to session file. Resume = reload; agent sees summary + preserved user message; old messages present but hidden.

### Summarization prompt (`compaction.md`)
- System prompt = full formatted history; user request = "Please summarize the conversation history provided in the system prompt."
- Model emits `<analysis>` scratchpad + one JSON block: `user_intent`, `technical_concepts`, `files[{path, summary, key_code}]`, `errors_and_fixes` (verbatim quotes), `problem_solving`, `user_messages`, `pending_tasks`, `current_work`, `next_step`. Rules: self-contained, importance-ordered, quote liberally, omit-don't-invent.
- JSON → Tera template `compaction_summary.md` → markdown "# Conversation Summary". **User-overridable** at `~/.config/goose/prompts/compaction_summary.md`. JSON-parse failure → raw response kept as summary.
- Overflow retry ladder (`summarize.rs`): `REMOVAL_PERCENTAGES [0,10,20,50,100]` — drops tool responses **middle-outwards** until summarizer fits.

### Secondary: tool-pair compaction
- Opt-in `GOOSE_TOOL_PAIR_SUMMARIZATION` (default **false**). Replaces old tool request/response **pairs** with one-line LLM summaries; originals hidden agent-side. Cutoff = `(3 × effective_limit / 20_000).clamp(10, 500)` tool calls; batches of 10; current-turn calls protected.

### Key source files
- `crates/goose/src/context_mgmt/mod.rs` — `compact_messages`, thresholds, `count_context_tokens`, `summarize_tool_call`
- `crates/goose/src/agents/state_machine/ops_compaction.rs` — trigger state machine
- `crates/goose-context-management/src/{lib,summarize,structured,templates}.rs`, `src/prompts/compaction{,_summary}.md`
- Tests: `crates/goose/tests/{compaction,auto_compact_token_limit}.rs`

## 2. Skills Loading

### Discovery
- Recursive `SKILL.md` walk per root; skips `.git/.hg/.svn`; symlink-following, cycle-safe; first-parsed-name-wins (case-sensitive), **project roots before global**.
- Roots: project `{wd}/.agents/skills`, `{wd}/.goose/skills`, `{wd}/.claude/skills`; global `~/.agents/skills`, `~/.config/goose/skills`, `~/.claude/skills`, `~/.config/agents/skills`; plugin dirs (`.agents/plugins/*/skills` via `plugin.json`, read-only); builtins.

### SKILL.md schema
```yaml
---
name: lower-case-digits-hyphens   # required, ≤64 chars, no '/'
description: what/when to use     # required string
metadata:                          # free-form map (agentskills.io spec)
  argument-hint: "component from to"
---
Body: markdown instructions; $ARGUMENTS placeholder; supporting files
```
- Supporting files: every file in skill dir except `SKILL.md` (no descent into nested skill dirs), enumerated at discovery.

### Injection — description-based, on-demand
- **Not** all-at-once. System prompt gets only a `# Skills` index: `- {name}: {description}` per skill.
- Full body loaded via `load_skill(name, args)` tool (MCP extension `SkillsClient`): renders `# Loaded Skill: {name} (skill)` + body, `$ARGUMENTS` → args, supporting-file paths resolved + note for on-demand reads. Miss → fuzzy suggestions ("Did you mean…").
- Also exposed as slash command and CLI.

### Key source files
- `crates/goose/src/skills/{mod,client,builtin,supporting_files}.rs`
- `crates/goose-agent/src/skills/{discovery,arguments}.rs`
- `crates/goose/src/agents/state_machine/ops_skills.rs`
- Docs: `documentation/docs/guides/context-engineering/using-skills.md`

## 3. Coalesce port decisions (TS/Bun)

- Token estimate: chars/4 (`ponytail` — no tokenizer dep until misbehavior proven).
- `agent_invisible` → `chat_messages.agent_visible INTEGER DEFAULT 1` column; UI reads all, agent reads visible-only.
- Summary message: role `user`, `agent_only` flag → agent-visible, UI-hidden (or UI-badged "summary").
- Structured JSON summary → fixed markdown template in `src/session/compact-template.md` (user-overridable later).
- Skills: index in system prompt + `load_skill` tool; project `.agents/skills` before global `~/.agents/skills`.
