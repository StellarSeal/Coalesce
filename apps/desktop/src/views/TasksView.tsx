// Tasks & Scheduler view: orchestrator jobs and lease-based scheduled tasks.

import { useEffect, useState } from "react";
import type { OrchestratorJob, ScheduledTask, ScheduledTaskMode, ServerProfile } from "@coalesce/shared";
import {
  cancelJob,
  createScheduledTask,
  deleteScheduledTask,
  listJobs,
  listScheduledTasks,
  updateScheduledTask,
} from "../lib/ipc";

function statusClass(status: string): string {
  if (status === "succeeded") return "status-pill--success";
  if (status === "failed") return "status-pill--danger";
  if (status === "running") return "status-pill--violet";
  if (status === "cancelled" || status === "interrupted") return "status-pill--warning";
  return "";
}

export function TasksView({
  server,
  initialJobs,
  initialTasks,
}: {
  server: ServerProfile | null;
  initialJobs?: OrchestratorJob[];
  initialTasks?: ScheduledTask[];
}) {
  const [jobs, setJobs] = useState<OrchestratorJob[]>(initialJobs ?? []);
  const [tasks, setTasks] = useState<ScheduledTask[]>(initialTasks ?? []);
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [intervalSec, setIntervalSec] = useState("300");
  const [mode, setMode] = useState<ScheduledTaskMode>("desktop_only");
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    void listJobs(server?.uuid).then(setJobs).catch((e) => setError(String(e instanceof Error ? e.message : e)));
    void listScheduledTasks(server?.uuid).then(setTasks).catch((e) => setError(String(e instanceof Error ? e.message : e)));
  };

  useEffect(() => {
    if (initialJobs !== undefined || initialTasks !== undefined) return;
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server?.uuid]);

  const handleCreate = async () => {
    if (!server || !name.trim() || !prompt.trim()) return;
    setError(null);
    try {
      await createScheduledTask({
        serverUuid: server.uuid,
        name: name.trim(),
        prompt: prompt.trim(),
        intervalSeconds: Math.max(10, Number(intervalSec) || 300),
        mode,
      });
      setName("");
      setPrompt("");
      load();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  };

  return (
    <div className="shell-view-scroll">
      <div className="shell-view-header">
        <div>
          <h1 className="shell-view-title">Tasks & Scheduler</h1>
          <p className="shell-view-subtitle">
            Durable orchestrator jobs and lease-based scheduled checks {server ? `for ${server.name}` : ""}
          </p>
        </div>
        <button type="button" className="btn-secondary" onClick={load}>
          Refresh
        </button>
      </div>

      {error && (
        <div className="surface-card" style={{ borderColor: "var(--danger)", color: "var(--danger)", marginBottom: "var(--s-4)" }}>
          {error}
        </div>
      )}

      {server && (
        <div className="surface-card" style={{ marginBottom: "var(--s-4)", display: "flex", flexDirection: "column", gap: "var(--s-3)" }}>
          <div style={{ fontWeight: 600 }}>Schedule new task</div>
          <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr", gap: "var(--s-2)" }}>
            <input
              type="text"
              aria-label="Task name"
              placeholder="Health check"
              value={name}
              onChange={(e) => setName(e.target.value)}
              style={{ minHeight: 34, padding: "0 10px", borderRadius: "var(--radius-sm)", border: "1px solid var(--border-strong)", background: "var(--bg-input)" }}
            />
            <input
              type="number"
              aria-label="Interval seconds"
              value={intervalSec}
              onChange={(e) => setIntervalSec(e.target.value)}
              style={{ minHeight: 34, padding: "0 10px", borderRadius: "var(--radius-sm)", border: "1px solid var(--border-strong)", background: "var(--bg-input)" }}
            />
            <select
              aria-label="Execution mode"
              value={mode}
              onChange={(e) => setMode(e.target.value as ScheduledTaskMode)}
              style={{ minHeight: 34, padding: "0 10px", borderRadius: "var(--radius-sm)", border: "1px solid var(--border-strong)", background: "var(--bg-input)" }}
            >
              <option value="desktop_only">desktop_only</option>
              <option value="always">always</option>
            </select>
          </div>
          <input
            type="text"
            aria-label="Task prompt"
            placeholder="Check server TPS and recent error spikes"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            style={{ minHeight: 34, padding: "0 10px", borderRadius: "var(--radius-sm)", border: "1px solid var(--border-strong)", background: "var(--bg-input)" }}
          />
          <div>
            <button type="button" className="btn-primary" onClick={() => void handleCreate()}>
              Create Scheduled Task
            </button>
          </div>
        </div>
      )}

      <div className="surface-card" style={{ marginBottom: "var(--s-4)" }}>
        <div style={{ fontWeight: 600, marginBottom: "var(--s-3)" }}>Scheduled Tasks ({tasks.length})</div>
        {tasks.length === 0 ? (
          <div style={{ color: "var(--text-muted)" }}>No scheduled tasks configured.</div>
        ) : (
          tasks.map((task) => (
            <div
              key={task.id}
              style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "var(--s-3)", padding: "8px 0", borderBottom: "1px solid var(--border-subtle)" }}
            >
              <div>
                <div style={{ fontWeight: 500 }}>{task.name}</div>
                <div style={{ fontSize: "12px", color: "var(--text-dim)" }}>
                  Every {task.intervalSeconds}s · {task.mode} · {task.lastStatus ?? "never run"}
                </div>
              </div>
              <div style={{ display: "flex", gap: "var(--s-2)" }}>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={async () => {
                    await updateScheduledTask(task.id, { enabled: !task.enabled });
                    load();
                  }}
                >
                  {task.enabled ? "Disable" : "Enable"}
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={async () => {
                    await deleteScheduledTask(task.id);
                    load();
                  }}
                >
                  Delete
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      <div className="surface-card">
        <div style={{ fontWeight: 600, marginBottom: "var(--s-3)" }}>Orchestrator Jobs ({jobs.length})</div>
        {jobs.length === 0 ? (
          <div style={{ color: "var(--text-muted)" }}>No orchestrator jobs recorded yet.</div>
        ) : (
          jobs.map((job) => (
            <div
              key={job.id}
              style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "var(--s-3)", padding: "8px 0", borderBottom: "1px solid var(--border-subtle)" }}
            >
              <div>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <span style={{ fontWeight: 500 }}>{job.title}</span>
                  <span className={`status-pill ${statusClass(job.status)}`}>{job.status}</span>
                  {job.mutating && <span className="status-pill status-pill--warning">mutating</span>}
                </div>
                <div style={{ fontSize: "12px", color: "var(--text-dim)" }}>
                  by {job.createdBy} · {job.createdAt.replace("T", " ").slice(0, 19)}
                </div>
              </div>
              {(job.status === "pending" || job.status === "running") && (
                <button
                  type="button"
                  className="btn-danger"
                  onClick={async () => {
                    await cancelJob(job.id);
                    load();
                  }}
                >
                  Cancel
                </button>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
