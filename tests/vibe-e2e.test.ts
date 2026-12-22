import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

setDefaultTimeout(120_000)

const repoRoot = path.join(import.meta.dir, "..")

function writeSkill(directory: string, name: string): void {
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    path.join(directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} verification skill\n---\n\n${name} body.\n`,
  )
}

describe("Vibe end-to-end harness", () => {
  test("offline mode verifies the full inventory without Vibe or credentials", () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), "vibe-e2e-test-"))
    const evidenceDir = path.join(tempRoot, "evidence")
    const result = spawnSync(process.execPath, [
      path.join(repoRoot, "scripts", "verify-vibe-e2e.ts"),
      "--evidence-dir",
      evidenceDir,
    ], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: path.join(tempRoot, "home"),
        LANG: "C.UTF-8",
      },
      encoding: "utf8",
      timeout: 110_000,
    })

    expect(result.status).toBe(0)
    const report = JSON.parse(readFileSync(path.join(evidenceDir, "report.json"), "utf8"))
    expect(report.status).toBe("passed")
    expect(report.mode).toBe("offline")
    expect(report.vibeVersion).toBeNull()
    expect(report.source.realSkillCount).toBeGreaterThan(0)
    expect(report.source.probeSkillCount).toBe(3)
    expect(report.checks.map((entry: { name: string }) => entry.name)).toEqual([
      "source inventory is complete and valid",
      "native setup copies and links the complete skill tree twice",
      "native setup refuses an unrecognized existing tree without changing it",
      "CLI conversion emits the complete inventory with independent invocation flags",
      "primary conversion omits ignored safety, model pins, scoped Bash, and retired tools",
      "subagent conversion preserves only enforceable scoped Bash allowlists",
      "setup and conversion leave the source skill tree byte-identical",
    ])
    expect(report.checks.every((entry: { status: string }) => entry.status === "passed")).toBe(true)
    expect(report.sessions).toEqual([])
  })

  test("offline mode includes top-level symlinked skill directories", () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), "vibe-e2e-symlink-test-"))
    const fixtureRoot = path.join(tempRoot, "repo")
    const evidenceDir = path.join(tempRoot, "evidence")
    mkdirSync(path.join(fixtureRoot, "scripts"), { recursive: true })
    mkdirSync(path.join(fixtureRoot, ".claude-plugin"), { recursive: true })
    mkdirSync(path.join(fixtureRoot, ".vibe-plugin"), { recursive: true })
    cpSync(path.join(repoRoot, "scripts", "verify-vibe-e2e.ts"), path.join(fixtureRoot, "scripts", "verify-vibe-e2e.ts"))
    cpSync(path.join(repoRoot, "scripts", "setup-vibe-plugin.ts"), path.join(fixtureRoot, "scripts", "setup-vibe-plugin.ts"))
    cpSync(path.join(repoRoot, ".vibe-plugin", "plugin.json"), path.join(fixtureRoot, ".vibe-plugin", "plugin.json"))
    writeFileSync(path.join(fixtureRoot, ".claude-plugin", "plugin.json"), '{"name":"vibe-symlink-e2e","version":"1.0.0"}\n')
    const linkType = process.platform === "win32" ? "junction" : "dir"
    symlinkSync(path.join(repoRoot, "src"), path.join(fixtureRoot, "src"), linkType)
    symlinkSync(path.join(repoRoot, "node_modules"), path.join(fixtureRoot, "node_modules"), linkType)
    writeSkill(path.join(fixtureRoot, "skills", "regular"), "regular")
    writeSkill(path.join(tempRoot, "external-skill"), "linked")
    symlinkSync(path.join(tempRoot, "external-skill"), path.join(fixtureRoot, "skills", "linked"), linkType)

    const result = spawnSync(process.execPath, [
      path.join(fixtureRoot, "scripts", "verify-vibe-e2e.ts"),
      "--evidence-dir",
      evidenceDir,
    ], {
      cwd: fixtureRoot,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: path.join(tempRoot, "home"),
        LANG: "C.UTF-8",
      },
      encoding: "utf8",
      timeout: 110_000,
    })

    expect(result.status, result.stderr).toBe(0)
    const report = JSON.parse(readFileSync(path.join(evidenceDir, "report.json"), "utf8"))
    expect(report.status).toBe("passed")
    expect(report.source.realSkillCount).toBe(2)
    expect(report.checks.find((entry: { name: string }) => entry.name === "native setup copies and links the complete skill tree twice")?.details.skillCount).toBe(5)
    expect(report.checks.find((entry: { name: string }) => entry.name === "CLI conversion emits the complete inventory with independent invocation flags")?.details.skillCount).toBe(5)
  })
})
