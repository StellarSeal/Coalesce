import { expect, test } from "bun:test";
import { withSessionLock, withSessionLocks, SessionBusyError, isSessionBusy, withServerDeletion, isServerDeleting } from "./index";

const gate = () => {
  let release!: () => void;
  const wait = new Promise<void>((r) => { release = r; });
  return { wait, release };
};

test("batch locks conflict before action; never partially acquire or release another owner", async () => {
  const g = gate();
  const held = withSessionLock("lock-b", () => g.wait);
  try {
    let called = false;
    await expect(withSessionLocks(["lock-a", "lock-b"], async () => { called = true; })).rejects.toThrow(SessionBusyError);
    expect(called).toBe(false);
    expect(isSessionBusy("lock-a")).toBe(false);
    expect(isSessionBusy("lock-b")).toBe(true);
  } finally { g.release(); await held; }
});

test("deletion batch blocks all sends; duplicate ids release on failure", async () => {
  const g = gate();
  const deletion = withSessionLocks(["delete-b", "delete-a", "delete-b"], async () => { await g.wait; throw Error("delete failed"); });
  try {
    for (const id of ["delete-a", "delete-b"]) {
      await expect(withSessionLock(id, async () => {})).rejects.toThrow(SessionBusyError);
    }
    await expect(withSessionLock("unrelated", async () => "ok")).resolves.toBe("ok");
  } finally { g.release(); await expect(deletion).rejects.toThrow("delete failed"); }
  expect(isSessionBusy("delete-a")).toBe(false);
  expect(isSessionBusy("delete-b")).toBe(false);
});

test("server deletion marker rejects concurrent deletion; releases after errors", async () => {
  const g = gate();
  const deletion = withServerDeletion("server-delete", async () => { await g.wait; throw Error("backend failed"); });
  try {
    expect(isServerDeleting("server-delete")).toBe(true);
    await expect(withServerDeletion("server-delete", async () => {})).rejects.toThrow(SessionBusyError);
    expect(isServerDeleting("server-delete")).toBe(true);
  } finally { g.release(); await expect(deletion).rejects.toThrow("backend failed"); }
  expect(isServerDeleting("server-delete")).toBe(false);
});
