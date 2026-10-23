// Shared offline fake for the credential subprocess boundary: maps DPAPI
// targets to raw values, counts reads/writes. No real store, no real keys.

import { join } from "node:path";

export interface FakeStore {
  files: Map<string, string>;
  reads: () => string[];
  writes: () => string[];
  restore: () => void;
}

export function fakeCredentialStore(initial: Record<string, string>): FakeStore {
  const realSpawn = Bun.spawn;
  const files = new Map<string, string>(Object.entries(initial));
  const reads: string[] = [];
  const writes: string[] = [];
  const targetOf = (script: string): string => {
    const m = /creds\\([A-Za-z0-9_.-]+)\.bin/.exec(script);
    const safe = m?.[1] ?? "unknown";
    return [...files.keys()].find((k) => k.replace(/[/\\]/g, "_") === safe) ?? safe;
  };
  const streamOf = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(text));
        c.close();
      },
    });
  (Bun as { spawn: typeof Bun.spawn }).spawn = ((cmd: string[]) => {
    const script = cmd[cmd.length - 1] as string;
    const target = targetOf(script);
    if (script.includes("WriteAllBytes")) {
      const b64 = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(script)?.[1] ?? "";
      files.set(target, Buffer.from(b64, "base64").toString("utf8"));
      writes.push(target);
      return { stdout: streamOf(""), stderr: streamOf(""), exited: Promise.resolve(0), kill: () => {} } as never;
    }
    reads.push(target);
    const v = files.get(target);
    if (v === undefined) {
      // Exit 3 mirrors the real read script's never-stored signal.
      return { stdout: streamOf(""), stderr: streamOf("missing"), exited: Promise.resolve(3), kill: () => {} } as never;
    }
    return {
      stdout: streamOf(Buffer.from(v, "utf8").toString("base64")),
      stderr: streamOf(""),
      exited: Promise.resolve(0),
      kill: () => {},
    } as never;
  }) as unknown as typeof Bun.spawn;
  return {
    files,
    reads: () => reads,
    writes: () => writes,
    restore: () => {
      (Bun as { spawn: typeof Bun.spawn }).spawn = realSpawn;
    },
  };
}

// Absolute import specifier for subprocess isolation tests.
export const jwtModuleUrl = () => "file:///" + join(import.meta.dir, "jwt.ts").replace(/\\/g, "/");
