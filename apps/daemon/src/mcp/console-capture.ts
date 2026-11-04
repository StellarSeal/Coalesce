const CAPTURE_MS = 1500;
const MAX_LINES = 200;
const MAX_CHARS = 32_000;

export class ConsoleCapture {
  private active?: { lines: string[]; chars: number; truncated: boolean; deadline: number };

  push(line: string): void {
    const capture = this.active;
    if (!capture || Date.now() >= capture.deadline) return;
    const remaining = MAX_CHARS - capture.chars;
    if (capture.lines.length >= MAX_LINES || remaining <= 0) {
      capture.truncated = true;
      return;
    }
    capture.lines.push(line.slice(0, remaining));
    capture.chars += Math.min(line.length, remaining);
    if (line.length > remaining) capture.truncated = true;
  }

  async send(send: () => void): Promise<{ lines: string[]; truncated: boolean; window_ms: number }> {
    if (this.active) throw new Error("A console command capture is already in progress; wait for its result");
    const capture = { lines: [] as string[], chars: 0, truncated: false, deadline: Date.now() + CAPTURE_MS };
    this.active = capture;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const elapsed = new Promise<void>((resolve) => { timer = setTimeout(resolve, CAPTURE_MS); });
      send();
      await elapsed;
      return { lines: capture.lines, truncated: capture.truncated, window_ms: CAPTURE_MS };
    } finally {
      clearTimeout(timer);
      this.active = undefined;
    }
  }
}
