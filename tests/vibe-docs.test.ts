import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, readdirSync } from "node:fs"
import os from "node:os"
import path from "node:path"

setDefaultTimeout(30_000)

const repoRoot = path.join(import.meta.dir, "..")

describe("Vibe documentation", () => {
  test("documents commands that run every Vibe test and native setup test", () => {
    const spec = readFileSync(path.join(repoRoot, "docs", "specs", "vibe.md"), "utf8")
    const commands = [...spec.matchAll(/^bun (?:test|run test --) (tests\/.*)$/gm)].map((match) => match[1])
    const vibeTests = readdirSync(path.join(repoRoot, "tests"))
      .filter((name) => /^vibe-.*\.test\.ts$/.test(name))
      .sort()

    expect(commands).toHaveLength(2)
    for (const command of commands) {
      expect(command).toContain("tests/vibe-*.test.ts")
      expect(command).toContain("tests/setup-vibe-plugin.test.ts")
    }
    expect(vibeTests).toContain("vibe-e2e.test.ts")
  })

  test("documents both user and project native plugin scopes", () => {
    const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8")
    const vibeSection = readme.split("### Vibe\n")[1]?.split("\n---\n")[0] ?? ""

    expect(vibeSection).toContain("Scope `user`")
    expect(vibeSection).toContain("Scope `project`")
  })
})

describe("Vibe generated paths", () => {
  test.each([
    ".vibe-plugin/skills/generated/SKILL.md",
    ".vibe-plugin/.skills-stage-abcd/generated/SKILL.md",
    ".vibe-plugin/.skills-backup-abcd/previous/skills/generated/SKILL.md",
    ".vibe/plugins/compound-engineering",
  ])("ignores %s", (relativePath) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "vibe-ignore-test-"))
    cpSync(path.join(repoRoot, ".gitignore"), path.join(root, ".gitignore"))
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(root, "global-gitconfig"),
    }
    const initialized = spawnSync("git", ["init", "-q", root], { env, encoding: "utf8" })
    expect(initialized.status).toBe(0)

    const result = spawnSync("git", ["-C", root, "check-ignore", "-q", relativePath], { env, encoding: "utf8" })

    expect(result.status, result.stderr).toBe(0)
  })
})
