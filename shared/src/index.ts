// Shared types across desktop UI and agent daemon.

export interface ServerProfile {
  id: number;
  name: string;
  panelUrl: string; // Pterodactyl panel base URL
  nodeId: number | null;
  uuid: string; // Pterodactyl server UUID
  credentialsRef: string; // Windows Credential Manager entry key, never a raw token
}

export type MemoryKind = "bugfix" | "anomaly" | "context";

export interface ServerMemory {
  id: number;
  serverUuid: string;
  kind: MemoryKind;
  content: string;
  createdAt: string; // ISO 8601
}

export type ExecutionStatus = "success" | "failed" | "rolled_back";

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
  /** Guardrail: must be true for the loop to execute destructive tools (write_file, power). */
  confirmDestructive?: boolean;
  createdAt: string;
}
