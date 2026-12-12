import { describe, expect, test } from "bun:test";
import { initDb } from "../src/db";
import { deleteServer, upsertServer } from "../src/db/queries";
import { cancelJob, createJob, getJob, listJobs, runJob, withServerMutationLock } from "../src/orchestrator/jobs";

describe("native job orchestrator (schema v6)", () => {
  test("executes steps sequentially, retries transient failures, redacts output, and skips downstream on failure", async () => {
    const db = initDb(":memory:");
    try {
      upsertServer(db, {
        name: "Alpha",
        panelUrl: "https://panel.example.com",
        uuid: "srv-alpha",
        credentialsRef: "cred-alpha",
      });

      const job = createJob(db, {
        serverUuid: "srv-alpha",
        title: "Inspect plugins",
        steps: [
          { name: "Fetch list", harnessId: "goose", prompt: "List plugins", maxRetries: 1 },
          { name: "Analyze", harnessId: "claude", prompt: "Analyze list" },
        ],
      });
      expect(job.status).toBe("pending");
      expect(job.steps).toHaveLength(2);

      let firstCalls = 0;
      const done = await runJob(db, job.id, async (step) => {
        if (step.stepIndex === 0) {
          firstCalls++;
          if (firstCalls === 1) throw new Error("transient network glitch");
          return "found api_key=sk-secret1234567890abcdef";
        }
        return "analysis complete";
      });

      expect(done.status).toBe("succeeded");
      expect(done.steps?.[0].attempts).toBe(2);
      expect(done.steps?.[0].outputRedacted).not.toContain("sk-secret1234567890abcdef");
      expect(done.steps?.[0].outputRedacted).toContain("[redacted]");
      expect(done.steps?.[1].status).toBe("succeeded");

      // Failure skips remaining steps
      const failJob = createJob(db, {
        serverUuid: "srv-alpha",
        title: "Failing job",
        steps: [
          { name: "Step 1", prompt: "fail" },
          { name: "Step 2", prompt: "never" },
        ],
      });
      const failed = await runJob(db, failJob.id, async () => {
        throw new Error("boom");
      });
      expect(failed.status).toBe("failed");
      expect(failed.steps?.[0].status).toBe("failed");
      expect(failed.steps?.[1].status).toBe("skipped");

      // Cancellation prevents pending job from running
      const cJob = createJob(db, {
        serverUuid: "srv-alpha",
        title: "Cancelled job",
        steps: [{ name: "Wait", prompt: "wait" }],
      });
      expect(cancelJob(db, cJob.id)?.status).toBe("cancelled");
      const ran = await runJob(db, cJob.id, async () => "should not run");
      expect(ran.status).toBe("cancelled");
      expect(getJob(db, cJob.id)?.steps?.[0].attempts).toBe(0);

      // deleteServer cascades jobs and steps
      expect(listJobs(db, "srv-alpha")).toHaveLength(3);
      expect(deleteServer(db, "srv-alpha")).toBe(true);
      expect(listJobs(db, "srv-alpha")).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("withServerMutationLock serializes mutating work per server without blocking other servers", async () => {
    const order: string[] = [];
    const a1 = withServerMutationLock("srv-a", async () => {
      order.push("a1-start");
      await new Promise((r) => setTimeout(r, 40));
      order.push("a1-end");
    });
    const a2 = withServerMutationLock("srv-a", async () => {
      order.push("a2-start");
      order.push("a2-end");
    });
    const b1 = withServerMutationLock("srv-b", async () => {
      order.push("b1-start");
      order.push("b1-end");
    });
    await Promise.all([a1, a2, b1]);
    expect(order.indexOf("a1-end")).toBeLessThan(order.indexOf("a2-start"));
    expect(order.indexOf("b1-start")).toBeLessThan(order.indexOf("a1-end"));
  });
});
