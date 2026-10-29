// CLI execution boundary (N2b, operator chose Option B).
//
// The problem this closes: a CLI agent brings its own host tools (shell, file
// write, process control). Coalesce's destructive gate covers only its own
// tools, so a CLI turn could act on the host machine with no approval — while
// TARGET_POLICY merely *asks* it not to.
//
// Option B, chosen because hard restriction "can deprecate agent capabilities":
// keep the CLI's native tools and make the CLI's own permission system the
// approval point. Nothing is removed; the operator stays the approver.
//
// IMPORTANT, verified 2026-10-29 on this machine: the Coalesce MCP server is
// NOT currently registered in either CLI config (no `coalesce` key under
// goose's `extensions:`, no `mcp` block in opencode.json). So a CLI turn today
// reaches MCP tools not at all. Any argv here must therefore NOT depend on
// MCP registration to keep the agent functional.

export interface CliBoundary {
  /** How this CLI is gated, for the log and the UI. */
  mechanism: "builtin-approval" | "extension-isolation" | "none";
  /** Extra argv for a turn. Empty means "the CLI's own default is the gate". */
  argv: string[];
  /** Statement shipped to the model so it plans for the approval step. */
  disclosure: string;
}

/**
 * Verified restrictions, keyed by CLI id. Anything absent is unverified and must
 * not be presented to the operator as gated.
 *
 * opencode 1.18.x: `--auto` is opt-in and defaults to false, so unapproved
 * permissions are already denied or asked about. The safe state is the default,
 * so no argv is added. This entry exists to record that default and to
 * document that adding `--auto` anywhere would silently remove the gate.
 *
 * goose 1.52.0: no permission flag exists; tools come from the extension set.
 * `--no-profile` would restrict to CLI-named extensions — but the Coalesce MCP
 * extension is not registered here, so using it would leave the agent with no
 * operational tools at all. goose's developer builtin also has no
 * ask-before-write mode, so there is no argv that gates it without crippling
 * it. Left ungated and disclosed honestly instead of faked.
 */
export const CLI_BOUNDARIES: Record<string, CliBoundary> = {
  opencode: {
    mechanism: "builtin-approval",
    argv: [],
    disclosure:
      "OpenCode asks before running tools it has not been pre-approved to use. State the change you intend and wait for approval rather than assuming it will run.",
  },
  goose: {
    mechanism: "none",
    argv: [],
    disclosure:
      "Goose has no per-tool approval prompt in this configuration. Before any destructive step (write, delete, restart, kill, console command), describe it and stop for operator confirmation. Never operate on the host machine.",
  },
};

/** The boundary for a CLI, or undefined when unverified. */
export function cliBoundary(id: string): CliBoundary | undefined {
  return CLI_BOUNDARIES[id];
}

/** Extra argv for a gated turn. Empty when nothing extra applies. */
export function boundaryArgs(id: string): string[] {
  return CLI_BOUNDARIES[id]?.argv ?? [];
}

/** What to say in the prompt about this turn's boundary, or "" when unknown. */
export function boundaryDisclosure(id: string): string {
  return CLI_BOUNDARIES[id]?.disclosure ?? "";
}

/** True when the operator can rely on a real approval gate for this CLI. */
export function isGated(id: string): boolean {
  const b = CLI_BOUNDARIES[id];
  return b !== undefined && b.mechanism !== "none";
}
