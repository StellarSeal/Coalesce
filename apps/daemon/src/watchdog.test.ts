import { describe, expect, test } from "bun:test";
import { watchParent } from "./watchdog";

const sleeper = () =>
  Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 300000)"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });

const timeout = (ms: number) => new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms));

describe("watchParent", () => {
  test("fires when the parent process dies", async () => {
    const child = sleeper();
    const dead = new Promise<void>((resolve) => watchParent(child.pid!, () => resolve(), 50));
    await new Promise((r) => setTimeout(r, 150)); // armed and confirmed alive at least once
    child.kill();
    await Promise.race([dead, timeout(5000)]);
    expect(true).toBe(true);
  });

  test("cancel stops watching", async () => {
    const child = sleeper();
    let fired = false;
    const stop = watchParent(child.pid!, () => { fired = true; }, 50);
    stop();
    child.kill();
    await new Promise((r) => setTimeout(r, 300));
    expect(fired).toBe(false);
  });
});
