// Skills loader (goose port): project `.agents/skills` before global `~/.agents/skills`,
// first-parsed-name-wins. System prompt gets a catalog only; bodies load via load_skill tool.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

export interface Skill {
  name: string;
  description: string;
  body: string;
  source: string;
}

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n?/;

function parseSkill(file: string): Skill | null {
  const raw = readFileSync(file, "utf8");
  const m = raw.match(FRONTMATTER_RE);
  if (!m) return null;
  let fm: Record<string, unknown>;
  try {
    fm = parseYaml(m[1]) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof fm.name !== "string" || !fm.name) return null;
  return {
    name: fm.name,
    description: typeof fm.description === "string" ? fm.description : "",
    body: raw.slice(m[0].length),
    source: file,
  };
}

export function scanSkills(): Skill[] {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  const roots = [
    join(process.cwd(), ".agents", "skills"),
    ...(home ? [join(home, ".agents", "skills")] : []),
  ];
  const out = new Map<string, Skill>();
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const dir of readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const file = join(root, dir.name, "SKILL.md");
      if (!existsSync(file)) continue;
      const skill = parseSkill(file);
      if (skill && !out.has(skill.name)) out.set(skill.name, skill);
    }
  }
  return [...out.values()];
}

export function skillsCatalog(skills: Skill[]): string {
  if (!skills.length) return "";
  return (
    "# Skills\n" +
    skills.map((s) => `- ${s.name}: ${s.description}`).join("\n") +
    "\nCall load_skill(name) to load full instructions when a task matches a skill."
  );
}

export function loadSkillBody(skills: Skill[], name: string, args?: string): string | null {
  const s = skills.find((x) => x.name === name);
  if (!s) return null;
  // ponytail: caveman-compression hook — apply a body compressor here when one exists as code.
  const body = args ? s.body.replace(/\$ARGUMENTS/g, args) : s.body;
  return `# Loaded Skill: ${s.name}\n\n${body}`;
}
