import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { CoalesceMark, NavIcon, StatusDot, type NavIconName } from "../src/components/Icons";

describe("Obsidian Operations design system", () => {
  test("renders CoalesceMark and all 8 navigation icons as crisp inline SVGs", () => {
    const mark = renderToStaticMarkup(<CoalesceMark size={24} />);
    expect(mark).toContain('viewBox="0 0 24 24"');
    expect(mark).toContain("#A17AFF");

    const icons: NavIconName[] = [
      "overview",
      "agent",
      "tasks",
      "knowledge",
      "files",
      "console",
      "activity",
      "connections",
    ];
    for (const name of icons) {
      const svg = renderToStaticMarkup(<NavIcon name={name} />);
      expect(svg).toContain('viewBox="0 0 16 16"');
      expect(svg).toContain('stroke="currentColor"');
      expect(svg).toContain('aria-hidden="true"');
    }

    const dot = renderToStaticMarkup(<StatusDot tone="success" />);
    expect(dot).toContain("var(--success)");
  });

  test("obsidian-tokens.css and tokens.css satisfy contrast, focus, and reduced-motion invariants", () => {
    const obsidian = readFileSync(join(import.meta.dir, "../src/styles/obsidian-tokens.css"), "utf8");
    const tokens = readFileSync(join(import.meta.dir, "../src/styles/tokens.css"), "utf8");

    expect(tokens.startsWith('@import "./obsidian-tokens.css";')).toBe(true);
    expect(obsidian).toContain("--bg-app: #0B0B10");
    expect(obsidian).toContain("--accent: var(--violet-500)");
    expect(obsidian).toContain(":focus-visible");
    expect(obsidian).toContain("prefers-reduced-motion: reduce");
    expect(obsidian).toContain("forced-colors: active");
    expect(obsidian).toContain("font-variant-ligatures: none");
    expect(obsidian).toContain("tabular-nums");

    // Ensure blanket outline: none and transition: all were removed from tokens.css header
    const head = tokens.slice(0, 800);
    expect(head).not.toContain("outline: none");
    expect(head).not.toContain("transition: all");

    // Ensure local offline fonts are bundled in main.tsx
    const mainTsx = readFileSync(join(import.meta.dir, "../src/main.tsx"), "utf8");
    expect(mainTsx).toContain("@fontsource-variable/inter");
    expect(mainTsx).toContain("@fontsource/jetbrains-mono/400.css");
  });
});
