# Coalesce Claude Instructions

All autonomous and assistant operations on Coalesce follow the canonical rules defined in:
- `AGENTS.md`
- `.agents/rules/coalesce-core.md`

Before editing code:
1. Ensure all agent tools, scripts, and temporary materials are confined to `.agents/`.
2. Adhere strictly to VoltAgent commit guidelines (`<type>(<scope>): <description>`).
3. Validate changes with TypeScript checks on `apps/desktop` or `apps/daemon` before completion.
