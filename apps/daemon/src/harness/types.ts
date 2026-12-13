// Common harness adapter contract shared by CLI-backed and ACP-backed external agents.

import type { HarnessCapabilities, HarnessInfo, HarnessTransport } from "@coalesce/shared";
import type { CliStreamEvent } from "../agent/detect";
import type { AcpPermissionHandler } from "./acp-client";

export type HarnessEventCallback = (ev: CliStreamEvent) => void;

export interface HarnessTurnRequest {
  prompt: string;
  model?: string;
  cwd?: string;
  env?: Record<string, string>;
  extraArgs?: string[];
  sessionRef?: string | null;
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: HarnessEventCallback;
  permissionHandler?: AcpPermissionHandler;
}

export interface HarnessTurnResult {
  reply: string;
  sessionRef?: string | null;
}

export interface HarnessAdapter {
  readonly id: string;
  readonly name: string;
  readonly transport: HarnessTransport;
  readonly verified: boolean;
  readonly capabilities: HarnessCapabilities;
  probe(): Promise<HarnessInfo>;
  listModels?(): Promise<string[]>;
  runTurn?(req: HarnessTurnRequest): Promise<HarnessTurnResult>;
  sessionExists?(ref: string, cwd?: string): Promise<boolean>;
  resolveSessionRef?(sessionId: string, cwd?: string): Promise<string | null>;
  deleteSession?(ref: string, cwd?: string): Promise<void>;
}
