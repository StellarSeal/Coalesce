export interface RequestGuard {
  next(): number;
  isCurrent(id: number): boolean;
  invalidate(): void;
}

/** Monotonic token guard for ignoring stale async responses after rapid switches. */
export function createRequestGuard(): RequestGuard {
  let seq = 0;
  return {
    next() {
      seq += 1;
      return seq;
    },
    isCurrent(id: number) {
      return id === seq;
    },
    invalidate() {
      seq += 1;
    },
  };
}
