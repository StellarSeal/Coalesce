// Navigation metadata and keyboard shortcuts for Coalesce's 8-view shell.

import type { NavIconName } from "../components/Icons";

export type AppViewId =
  | "overview"
  | "agent"
  | "tasks"
  | "knowledge"
  | "files"
  | "console"
  | "activity"
  | "connections";

export interface NavItem {
  id: AppViewId;
  label: string;
  icon: NavIconName;
  group: "primary" | "operations" | "footer";
  shortcut: string;
  description: string;
}

export const NAV_ITEMS: NavItem[] = [
  {
    id: "overview",
    label: "Overview",
    icon: "overview",
    group: "primary",
    shortcut: "Alt+1",
    description: "Server health, metrics, and quick actions",
  },
  {
    id: "agent",
    label: "Agent",
    icon: "agent",
    group: "primary",
    shortcut: "Alt+2",
    description: "Conversations, live runs, and approvals",
  },
  {
    id: "tasks",
    label: "Tasks",
    icon: "tasks",
    group: "primary",
    shortcut: "Alt+3",
    description: "Orchestrator jobs and scheduled tasks",
  },
  {
    id: "knowledge",
    label: "Knowledge",
    icon: "knowledge",
    group: "operations",
    shortcut: "Alt+4",
    description: "Reviewed server knowledge and discovery swarm",
  },
  {
    id: "files",
    label: "Files / SFTP",
    icon: "files",
    group: "operations",
    shortcut: "Alt+5",
    description: "Native SFTP config, TOFU hosts, and workspace",
  },
  {
    id: "console",
    label: "Console",
    icon: "console",
    group: "operations",
    shortcut: "Alt+6",
    description: "Live daemon and server log output",
  },
  {
    id: "activity",
    label: "Activity",
    icon: "activity",
    group: "operations",
    shortcut: "Alt+7",
    description: "Durable approval and operational audit trail",
  },
  {
    id: "connections",
    label: "Connections",
    icon: "connections",
    group: "footer",
    shortcut: "Alt+8",
    description: "Panels, external harnesses, and MCP registrations",
  },
];

export function viewForAltDigit(key: string): AppViewId | null {
  const num = Number(key);
  if (!Number.isInteger(num) || num < 1 || num > NAV_ITEMS.length) return null;
  return NAV_ITEMS[num - 1].id;
}
