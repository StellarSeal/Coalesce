import { describe, expect, test } from "bun:test";
import { initDb } from "../src/db";
import { deleteServer, upsertServer } from "../src/db/queries";
import {
  claimDueTasks,
  createScheduledTask,
  deleteScheduledTask,
  getScheduledTask,
  listScheduledTasks,
  tickScheduler,
  updateScheduledTask,
} from "../src/orchestrator/scheduler";

describe("SQLite task scheduler with leases (schema v7)", () => {
  test("claims due tasks atomically without double-firing and enforces desktop_only mode", async () => {
    const db = initDb(":memory:");
    try {
      upsertServer(db, {
        name: "Alpha",
        panelUrl: "https://panel.example.com",
        uuid: "srv-alpha",
        credentialsRef: "cred-alpha",
      });

      const past = new Date(Date.now() - 10_000).toISOString();
      const desktopTask = createScheduledTask(db, {
        serverUuid: "srv-alpha",
        name: "Desktop health check",
        intervalSeconds: 300,
        mode: "desktop_only",
        prompt: "Check TPS",
        nextRunAt: past,
      });
      const alwaysTask = createScheduledTask(db, {
        serverUuid: "srv-alpha",
        name: "Always audit",
        intervalSeconds: 600,
        mode: "always",
        prompt: "Check logs",
        nextRunAt: past,
      });

      // When desktop is inactive, only 'always' task is claimed
      const inactiveClaims = claimDueTasks(db, "worker-1", new Date(), 60_000, { desktopActive: false });
      expect(inactiveClaims.map((t) => t.id)).toEqual([alwaysTask.id]);

      // Second worker cannot claim already-leased task
      const secondClaims = claimDueTasks(db, "worker-2", new Date(), 60_000, { desktopActive: false });
      expect(secondClaims).toHaveLength(0);

      // Reset lease on alwaysTask so tickScheduler runs both
      db.query("UPDATE scheduled_tasks SET lease_owner = NULL, lease_until = NULL").run();

      const executed: string[] = [];
      const res = await tickScheduler(db, {
        now: new Date(),
        desktopActive: true,
        executor: async (step) => {
          executed.push(step.name);
          if (step.name === "Always audit") throw new Error("temporary failure");
          return "ok";
        },
      });
      expect(res.claimed).toBe(2);
      expect(res.succeeded).toBe(1);
      expect(res.failed).toBe(1);

      // Successful task resets retry count and clears lease
      const afterOk = getScheduledTask(db, desktopTask.id)!;
      expect(afterOk.lastStatus).toBe("succeeded");
      expect(afterOk.retryCount).toBe(0);
      expect(afterOk.leaseOwner).toBeNull();

      // Failed task increments retry count and applies backoff
      const afterFail = getScheduledTask(db, alwaysTask.id)!;
      expect(afterFail.lastStatus).toBe("failed");
      expect(afterFail.retryCount).toBe(1);
      expect(afterFail.lastError).toContain("temporary failure");

      // Update & delete & cascade
      expect(updateScheduledTask(db, desktopTask.id, { enabled: false })?.enabled).toBe(false);
      expect(deleteScheduledTask(db, alwaysTask.id)).toBe(true);
      expect(listScheduledTasks(db, "srv-alpha")).toHaveLength(1);
      expect(deleteServer(db, "srv-alpha")).toBe(true);
      expect(listScheduledTasks(db, "srv-alpha")).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
