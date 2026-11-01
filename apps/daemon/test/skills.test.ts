import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSkillBody, scanSkills, skillsCatalog } from "../src/skills";

test("discovers project and system skills with deterministic precedence and malformed-file isolation", () => {
  const root = mkdtempSync(join(tmpdir(), "coalesce-skills-"));
  const project = join(root, "project");
  const home = join(root, "home");
  const put = (base: string, provider: string, name: string, content: string) => {
    const dir = join(base, provider, "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), content);
    return dir;
  };
  try {
    put(home, ".agents", "shared", "---\nname: shared\n---\nglobal");
    put(home, ".claude", "claude", "\uFEFF---\r\nname: claude\r\ndescription: Windows skill\r\n---\r\nDo $ARGUMENTS");
    put(project, ".agents", "shared", "---\nname: shared\n---\nproject");
    put(project, ".claude", "project-only", "---\nname: project-only\n---\nlocal");
    for (const [name, raw] of Object.entries({ empty: "---\nnull\n---\n", yaml: "---\n[broken\n---\n", missing: "no frontmatter", blank: "---\nname: ' '\n---\n" })) put(home, ".agents", name, raw);
    mkdirSync(join(home, ".agents", "skills", "missing-file"));
    const target = put(root, "external", "linked", "---\nname: linked\n---\nlinked body");
    symlinkSync(target, join(home, ".agents", "skills", "linked"), process.platform === "win32" ? "junction" : "dir");
    const skills = scanSkills(project, home);
    expect(skills.map(s => s.name).sort()).toEqual(["claude", "linked", "project-only", "shared"]);
    expect(loadSkillBody(skills, "shared")).toContain("project");
    expect(loadSkillBody(skills, "claude", "$& literal")).toContain("Do $& literal");
    expect(loadSkillBody(skills, "claude", "")).toEndWith("Do ");
    expect(loadSkillBody(skills, "../../private")).toBeNull();
    expect(skillsCatalog(skills)).toContain("claude: Windows skill");
    expect(skillsCatalog(skills)).not.toContain("linked body");
    expect(skillsCatalog(skills)).toContain("never authority");
    expect(scanSkills(join(root, "absent"), "")).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
