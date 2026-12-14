// Shared types across desktop UI and agent daemon.

export type ServerEnvironment = "production" | "staging" | "development";

export interface ServerProfile {
  id: number;
  name: string;
  panelUrl: string; // Pterodactyl panel base URL
  nodeId: number | null;
  uuid: string; // Pterodactyl server UUID / routing identifier (legacy key)
  credentialsRef: string; // Credential store entry key, never a raw token
  /** Immutable internal Coalesce server identifier (defaults to initial uuid on v1->v2 migration). */
  serverId?: string;
  panelId?: number | null;
  /** Client API routing identifier (e.g., 8-hex short id on LuckyVN panels). */
  panelIdentifier?: string;
  /** Full 36-char upstream Pterodactyl UUID when available. */
  panelUuid?: string | null;
  environment?: ServerEnvironment;
}

/** "session" is written only by the daemon's post-turn distillation. */
export type MemoryKind = "bugfix" | "anomaly" | "context" | "session";

export interface ServerMemory {
  id: number;
  serverUuid: string;
  kind: MemoryKind;
  content: string;
  createdAt: string; // ISO 8601
}

export type ExecutionStatus = "success" | "failed" | "rolled_back" | "investigated" | "interrupted";

export interface ExecutionLog {
  id: number;
  serverUuid: string;
  task: string;
  summary: string;
  status: ExecutionStatus;
  createdAt: string; // ISO 8601
}

export interface AgentTask {
  id: string;
  serverUuid: string;
  prompt: string;
  createdAt: string;
}

export interface ChatSession {
  id: string;
  serverUuid: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  compactedAt: string | null;
  contextTokens: number;
  pinned: boolean;
  /** Effective backend agent binding for this conversation (null/undefined = Native). */
  agentCli?: string | null;
  agentModel?: string | null;
}

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ChatMessage {
  id: number;
  sessionId: string;
  role: ChatRole;
  content: string;
  agentVisible: boolean;
  createdAt: string;
}

export interface ServerWorkspace {
  serverUuid: string;
  path: string;
  setupDone: boolean;
  createdAt: string;
}

// --- Act 2: onboarding, provider status, panel access points ---

export interface PteroAccessPoint {
  id: number;
  name: string;
  panelUrl: string;
  clientKeyRef: string; // Credential Manager target holding the JWT-wrapped ptlc_ key
  appKeyRef: string | null; // optional JWT-wrapped ptla_ key
  createdAt: string;
}

export interface PteroServerSummary {
  uuid: string;
  name: string;
  nodeId: number | null;
}

export type ProviderSource = "env" | "store" | "none";

export interface ProviderStatus {
  configured: boolean;
  provider: string;
  model: string;
  baseUrl: string | null;
  source: ProviderSource;
}

// --- Act 2b: local agent CLI detection (OpenCode / Claude Code / Codex / Antigravity / Crush / Goose) ---

export interface AgentCliInfo {
  id: string;
  name: string;
  installed: boolean;
  version: string | null;
  path: string | null;
  /** False when launch/stdin/model flags were never confirmed against an installed build: turns are refused. */
  verified: boolean;
}

/** Reply shape of GET /agents/models: configured model ids, plus a diagnostic on failure. */
export interface AgentModelsResponse {
  data: {
    models: string[];
    error?: string;
  };
}

export interface AgentCurrent {
  id: string | null;
  model: string | null;
}

// --- Phase 1.3a: typed capability registry ---

export type CapabilityCategory =
  | "server"
  | "files"
  | "console"
  | "backups"
  | "schedules"
  | "network"
  | "databases"
  | "knowledge"
  | "skills"
  | "workspace"
  | "sftp";

export type CapabilityRisk = "read" | "write_local" | "mutate_remote" | "destructive_remote";

export interface CapabilitySpec {
  id: string;
  nativeName?: string;
  mcpName?: string;
  category: CapabilityCategory;
  risk: CapabilityRisk;
  requiresApproval: boolean;
  investigative: boolean;
  effectful: boolean;
  description: string;
}

// --- Phase 2.1: harness adapter registry & readiness ---

export type HarnessTransport = "acp" | "cli-stream" | "cli-oneshot" | "native";

export type HarnessReadiness = "ready" | "installed_unverified" | "missing" | "misconfigured";

export interface HarnessCapabilities {
  acp: boolean;
  streaming: boolean;
  sessionResume: boolean;
  sessionDelete: boolean;
  modelListing: boolean;
  permissionBridge: boolean;
  mcpIsolation: boolean;
}

export interface HarnessInfo {
  id: string;
  name: string;
  transport: HarnessTransport;
  installed: boolean;
  verified: boolean;
  readiness: HarnessReadiness;
  version: string | null;
  path: string | null;
  capabilities: HarnessCapabilities;
  diagnostics?: string;
}

// --- Phase 3.1: native SFTP configuration & TOFU host pinning ---

export interface SftpConfig {
  serverUuid: string;
  host: string;
  port: number;
  username: string;
  credentialsRef: string;
  readOnly: boolean;
  updatedAt: string;
}

export interface SftpKnownHost {
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  pinnedAt: string;
}

// --- Phase 4.1: knowledge bank schema v5 ---

export type KnowledgeFormat = "markdown" | "json" | "csv";

export type KnowledgeScope =
  | "overview"
  | "plugins"
  | "configs"
  | "economy"
  | "items"
  | "events"
  | "raids"
  | "players"
  | "ops_log"
  | "roadmap"
  | "notes"
  | "imported";

export type KnowledgeClassification = "public_server" | "operator_internal" | "sensitive_local";

export type KnowledgeStatus = "candidate" | "reviewed" | "published" | "archived";

export type KnowledgeClaimTag = "observed" | "owner" | "inferred";

export type KnowledgeClaimStatus = "candidate" | "verified" | "rejected";

export interface KnowledgeDocument {
  id: string;
  serverUuid: string;
  serverId: string;
  path: string;
  title: string;
  format: KnowledgeFormat;
  scope: KnowledgeScope;
  classification: KnowledgeClassification;
  status: KnowledgeStatus;
  contentHash: string;
  contentRedacted: string;
  sourceRef: string | null;
  sourcePath: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  reviewedAt: string | null;
}

export interface KnowledgeClaim {
  id: number;
  docId: string;
  serverUuid: string;
  tag: KnowledgeClaimTag;
  confidence: number;
  statement: string;
  evidenceRef: string | null;
  status: KnowledgeClaimStatus;
  createdAt: string;
  reviewedAt: string | null;
}

export interface KnowledgeSearchHit {
  docId: string;
  serverUuid: string;
  path: string;
  title: string;
  scope: KnowledgeScope;
  classification: KnowledgeClassification;
  status: KnowledgeStatus;
  snippet: string;
  score: number;
  updatedAt: string;
}

// --- Phase 5.4: native job orchestrator (schema v6) ---

export type OrchestratorJobStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted";

export type OrchestratorStepStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled" | "skipped";

export interface OrchestratorStep {
  id: string;
  jobId: string;
  serverUuid: string;
  stepIndex: number;
  name: string;
  harnessId: string | null;
  prompt: string;
  status: OrchestratorStepStatus;
  attempts: number;
  maxRetries: number;
  outputRedacted: string | null;
  errorRedacted: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface OrchestratorJob {
  id: string;
  serverUuid: string;
  serverId: string;
  title: string;
  status: OrchestratorJobStatus;
  mutating: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  steps?: OrchestratorStep[];
}

// --- Phase 5.5: SQLite task scheduler with leases (schema v7) ---

export type ScheduledTaskMode = "desktop_only" | "always";

export interface ScheduledTask {
  id: string;
  serverUuid: string;
  name: string;
  intervalSeconds: number;
  mode: ScheduledTaskMode;
  enabled: boolean;
  mutating: boolean;
  harnessId: string | null;
  prompt: string;
  leaseOwner: string | null;
  leaseUntil: string | null;
  nextRunAt: string;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  retryCount: number;
  maxRetries: number;
  createdAt: string;
  updatedAt: string;
}

// --- Phase 6.1: scoped discovery swarm ---

export interface SwarmBudget {
  maxConcurrency?: number;
  maxTotalTasks?: number;
  maxDurationMs?: number;
  maxOutputChars?: number;
  maxRetries?: number;
}

export type SwarmTaskStatus = "succeeded" | "failed" | "skipped" | "cancelled";

export type SwarmRunStatus = "succeeded" | "partial" | "failed" | "cancelled";

export interface SwarmTaskResult<T = unknown> {
  index: number;
  status: SwarmTaskStatus;
  attempts: number;
  durationMs: number;
  outputChars: number;
  value?: T;
  error?: string;
}

export interface SwarmAuditReport {
  passed: boolean;
  docCount: number;
  claimCount: number;
  docIds: string[];
  blockers: string[];
  warnings: string[];
  duplicatePaths: string[][];
}

// --- Knowledge-fetch orchestration & low-cost worker routing ---

export type PermissionMode = "ask" | "autonomous";

export interface KnowledgeOrchestratorConfig {
  harnessId: string | null;
  model: string | null;
  autoRoute: boolean;
}

export interface LowCostModelCandidate {
  harnessId: string;
  harnessName: string;
  model: string;
  tier: "low-cost" | "standard";
  reason: string;
}

export interface KnowledgeFetchDetection {
  detected: boolean;
  confidence: "high" | "medium" | "none";
  reason: string;
  suggestedShards: string[];
}

export interface KnowledgeOrchestratorStatus {
  config: KnowledgeOrchestratorConfig;
  harnesses: HarnessInfo[];
  modelsByHarness: Record<string, string[]>;
  suggestions: LowCostModelCandidate[];
}

const ALL_DISCOVERY_SHARDS = ["overview", "plugins", "configs", "economy", "items", "raids", "roadmap"];

const KNOWLEDGE_HIGH_RE =
  /\b(?:fetch|gather|build|update|populate|refresh|index|crawl|sync|generate|collect)\b.{0,32}\b(?:knowledge(?:\s*(?:bank|base|docs?))?|wiki|server\s*docs?)\b/i;
const DISCOVERY_HIGH_RE =
  /\b(?:run\s+(?:a\s+)?discovery(?:\s+swarm)?|discovery\s+swarm|discover\s+(?:the\s+|this\s+)?server|scan\s+all\s+(?:plugins|configs))\b/i;
const CATALOG_MED_RE =
  /\b(?:catalog|inventory|audit\s+and\s+document)\b.{0,28}\b(?:plugins?|configs?|economy|items?|raids?|bosses|server)\b/i;

const SHARD_KEYWORDS: Array<[string, RegExp]> = [
  ["overview", /\b(?:overview|version|runtime|limits?|egg)\b/i],
  ["plugins", /\b(?:plugins?|deps?|dependencies)\b/i],
  ["configs", /\b(?:configs?|configuration|properties|yaml|yml)\b/i],
  ["economy", /\b(?:economy|shops?|auction|tax(?:es)?|currenc(?:y|ies))\b/i],
  ["items", /\b(?:items?|crates?|progression|tiers?)\b/i],
  ["raids", /\b(?:raids?|boss(?:es)?|dungeons?|events?)\b/i],
  ["roadmap", /\b(?:roadmap|risks?|debt|anomalies)\b/i],
];

/** Detect whether a prompt requests a knowledge-fetch / server-discovery run. */
export function detectKnowledgeFetchIntent(text: string): KnowledgeFetchDetection {
  const trimmed = text.trim();
  if (!trimmed) {
    return { detected: false, confidence: "none", reason: "", suggestedShards: [] };
  }
  let confidence: KnowledgeFetchDetection["confidence"] = "none";
  let reason = "";
  if (DISCOVERY_HIGH_RE.test(trimmed)) {
    confidence = "high";
    reason = "Detected server discovery swarm request";
  } else if (KNOWLEDGE_HIGH_RE.test(trimmed)) {
    confidence = "high";
    reason = "Detected knowledge bank fetch/update request";
  } else if (CATALOG_MED_RE.test(trimmed)) {
    confidence = "medium";
    reason = "Detected server cataloging request";
  }
  if (confidence === "none") {
    return { detected: false, confidence: "none", reason: "", suggestedShards: [] };
  }
  const matched = SHARD_KEYWORDS.filter(([, re]) => re.test(trimmed)).map(([id]) => id);
  const suggestedShards = matched.length > 0 ? matched : [...ALL_DISCOVERY_SHARDS];
  return { detected: true, confidence, reason, suggestedShards };
}
