import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

setDefaultTimeout(120_000)

const repoRoot = path.join(import.meta.dir, "..")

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
})
