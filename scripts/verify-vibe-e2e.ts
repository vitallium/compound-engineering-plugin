#!/usr/bin/env bun
/**
 * Verify the Vibe native plugin and converter through isolated, user-level flows.
 *
 * Offline mode (the default) needs only Bun. Live mode additionally runs real
 * headless Vibe sessions and can bill the configured product. Every live run
 * has turn, token, price, and wall-clock limits. Temporary homes are removed;
 * only synthetic probe evidence is retained in the evidence directory.
 *
 * Usage:
 *   bun run scripts/verify-vibe-e2e.ts
 *   bun run scripts/verify-vibe-e2e.ts --live [--vibe /path/to/vibe]
 *   bun run scripts/verify-vibe-e2e.ts --evidence-dir /tmp/vibe-e2e-evidence
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { load } from "js-yaml"
import { listVibeSkillDirectories } from "../src/utils/vibe-skills"

const REPO_ROOT = path.join(import.meta.dir, "..")
const PLUGIN_NAME = "compound-engineering"
const PROBE_SKILL_NAMES = ["e2e-router", "e2e-probe", "e2e-manual"] as const
const PROBE_METADATA = { owner: "ce", nested: { key: "value" }, tags: ["native", "metadata"] }
const SUPPORTED_VIBE_TOOLS = new Set([
  "agents.spawn",
  "ask_user_question",
  "bash",
  "edit",
  "read_file",
  "self.wait",
  "skill",
  "todo",
  "web_fetch",
  "web_search",
  "write_file",
])

const { values } = parseArgs({
  options: {
    live: { type: "boolean", default: false },
    vibe: { type: "string" },
    "evidence-dir": { type: "string" },
    "max-price": { type: "string", default: "0.05" },
    "time-limit": { type: "string", default: "90" },
    help: { type: "boolean", default: false },
  },
})

type Check = {
  name: string
  status: "passed" | "failed"
  details?: unknown
}

type Report = {
  schemaVersion: 1
  mode: "offline" | "live"
  status: "running" | "passed" | "failed"
  vibeVersion: string | null
  source: {
    realSkillCount: number
    probeSkillCount: number
    modelVisibleSkillCount: number
    manualOnlySkillCount: number
  } | null
  checks: Check[]
  sessions: Record<string, unknown>[]
  error?: string
}

type SkillExpectation = {
  directory: string
  name: string
  modelVisible: boolean
  userInvocable: boolean
}

type ProcessResult = {
  status: number | null
  signal: string | null
  error?: Error
  stdoutPath: string
  stderrPath: string
}

type LiveSession = {
  name: string
  directory: string
  records: any[]
  childRecords: any[]
  export: any
  result: any[]
}

const report: Report = {
  schemaVersion: 1,
  mode: values.live ? "live" : "offline",
  status: "running",
  vibeVersion: null,
  source: null,
  checks: [],
  sessions: [],
}

let evidenceDir = ""
let runtimeRoot = ""

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

function writeReport(): void {
  if (evidenceDir) writeJson(path.join(evidenceDir, "report.json"), report)
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function check(name: string, run: () => unknown): void {
  try {
    const details = run()
    report.checks.push({ name, status: "passed", details: details ?? undefined })
  } catch (error) {
    report.checks.push({ name, status: "failed", details: (error as Error).message })
    writeReport()
    throw error
  }
  writeReport()
}

function prepareEvidenceDir(): string {
  if (values["evidence-dir"]) {
    const target = path.resolve(values["evidence-dir"])
    if (existsSync(target)) {
      assert(lstatSync(target).isDirectory(), `Evidence path is not a directory: ${target}`)
      assert(readdirSync(target).length === 0, `Evidence directory is not empty: ${target}`)
    }
    mkdirSync(target, { recursive: true, mode: 0o700 })
    chmodSync(target, 0o700)
    return target
  }
  return mkdtempSync(path.join(os.tmpdir(), "compound-vibe-e2e-evidence-"))
}

function childEnv(home: string, vibeHome: string, live: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    VIBE_HOME: vibeHome,
    PATH: process.env.PATH ?? "",
    LANG: "C.UTF-8",
    NO_COLOR: "1",
  }
  for (const key of [
    "DBUS_SESSION_BUS_ADDRESS",
    "DESKTOP_SESSION",
    "GDMSESSION",
    "XDG_CURRENT_DESKTOP",
    "XDG_RUNTIME_DIR",
    "XDG_SESSION_CLASS",
    "XDG_SESSION_DESKTOP",
    "XDG_SESSION_TYPE",
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS",
    "SYSTEMROOT",
    "PROGRAMDATA",
    "PATHEXT",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  if (process.platform === "win32") {
    env.USERPROFILE = home
    if (process.env.LOCALAPPDATA) env.LOCALAPPDATA = path.join(home, "LocalAppData")
  }
  if (live) {
    env.VIBE_STRICT_CONFIG = "1"
    if (process.env.VIBE_AUTH_MECHANISM) env.VIBE_AUTH_MECHANISM = process.env.VIBE_AUTH_MECHANISM
    env.VIBE_ENABLE_TELEMETRY = "false"
    env.VIBE_ENABLE_UPDATE_CHECKS = "false"
    env.VIBE_ENABLE_PR_MONITORING = "false"
    // An explicit environment credential is allowlisted, never printed or
    // copied. Without it, Vibe can use the user's existing system keyring.
    if (process.env.MISTRAL_API_KEY) env.MISTRAL_API_KEY = process.env.MISTRAL_API_KEY
  }
  return env
}

function runProcess(
  label: string,
  command: string,
  args: string[],
  options: {
    cwd?: string
    env: NodeJS.ProcessEnv
    stdoutPath: string
    stderrPath: string
    timeoutMs: number
  },
): ProcessResult {
  mkdirSync(path.dirname(options.stdoutPath), { recursive: true })
  mkdirSync(path.dirname(options.stderrPath), { recursive: true })
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: options.timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  })
  writeFileSync(options.stdoutPath, result.stdout ?? "", { mode: 0o600 })
  writeFileSync(options.stderrPath, result.stderr ?? "", { mode: 0o600 })
  return {
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdoutPath: options.stdoutPath,
    stderrPath: options.stderrPath,
  }
}

function logPaths(label: string): { stdoutPath: string; stderrPath: string } {
  return {
    stdoutPath: path.join(evidenceDir, "logs", `${label}.stdout.log`),
    stderrPath: path.join(evidenceDir, "logs", `${label}.stderr.log`),
  }
}

function assertProcessSucceeded(label: string, result: ProcessResult): void {
  assert(
    result.status === 0,
    `${label} exited ${result.status ?? "unknown"}${result.signal ? ` (${result.signal})` : ""}; see ${result.stdoutPath} and ${result.stderrPath}`,
  )
}

function readJson(filePath: string): any {
  return JSON.parse(readFileSync(filePath, "utf8"))
}

function readJournal(journalDir: string): any[] {
  if (!existsSync(journalDir)) return []
  return readdirSync(journalDir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .flatMap((name) => readFileSync(path.join(journalDir, name), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)))
}

function listSkillDirectories(skillsRoot: string): string[] {
  return listVibeSkillDirectories(skillsRoot)
}

function skillMetadata(skillPath: string): Record<string, any> {
  const content = readFileSync(skillPath, "utf8")
  assert(content.startsWith("---\n"), `Missing frontmatter: ${skillPath}`)
  const end = content.indexOf("\n---", 4)
  assert(end > 0, `Unclosed frontmatter: ${skillPath}`)
  const metadata = load(content.slice(4, end))
  assert(metadata && typeof metadata === "object" && !Array.isArray(metadata), `Invalid frontmatter: ${skillPath}`)
  return metadata as Record<string, any>
}

function skillExpectations(skillsRoot: string): SkillExpectation[] {
  return listSkillDirectories(skillsRoot).map((directory) => {
    const metadata = skillMetadata(path.join(skillsRoot, directory, "SKILL.md"))
    assert(typeof metadata.name === "string" && metadata.name.length > 0, `Missing skill name: ${directory}`)
    assert(typeof metadata.description === "string" && metadata.description.length > 0, `Missing skill description: ${directory}`)
    assert(metadata.name === directory, `Skill name ${metadata.name} does not match directory ${directory}`)
    return {
      directory,
      name: metadata.name,
      modelVisible: metadata["disable-model-invocation"] !== true,
      userInvocable: metadata["user-invocable"] !== false,
    }
  })
}

function assertSupportedAllowedTools(metadata: Record<string, any>, directory: string): void {
  const allowed = metadata["allowed-tools"]
  if (allowed === undefined) return
  assert(Array.isArray(allowed), `Allowed tools are not a list for ${directory}`)
  for (const tool of allowed) {
    assert(typeof tool === "string" && SUPPORTED_VIBE_TOOLS.has(tool), `Unsupported Vibe tool ${String(tool)} in ${directory}`)
  }
}

function assertProbeMetadata(metadata: Record<string, any>, directory: string): void {
  if (directory !== "e2e-probe") return
  assert(
    JSON.stringify(metadata.metadata) === JSON.stringify(PROBE_METADATA),
    `Structured metadata changed for ${directory}`,
  )
}

function sameStrings(actual: string[], expected: string[]): boolean {
  return JSON.stringify([...actual].sort()) === JSON.stringify([...expected].sort())
}

function assertStringSet(actual: string[], expected: string[], subject: string): void {
  const missing = expected.filter((name) => !actual.includes(name))
  const unexpected = actual.filter((name) => !expected.includes(name))
  assert(
    sameStrings(actual, expected),
    `${subject} differs; missing=${JSON.stringify(missing)} unexpected=${JSON.stringify(unexpected)}`,
  )
}

function hashTree(root: string): string {
  const hash = createHash("sha256")
  const walk = (directory: string, relative = ""): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const entryRelative = path.join(relative, entry.name)
      const target = path.join(directory, entry.name)
      hash.update(entryRelative)
      if (entry.isSymbolicLink()) {
        hash.update(`link:${readlinkSync(target)}`)
      } else if (entry.isDirectory()) {
        hash.update("dir")
        walk(target, entryRelative)
      } else {
        hash.update(readFileSync(target))
      }
    }
  }
  walk(root)
  return hash.digest("hex")
}

function writeProbeSkills(sourceRoot: string): void {
  const skillsRoot = path.join(sourceRoot, "skills")
  const probes: Record<string, string> = {
    "e2e-router": `---
name: e2e-router
description: Verify native cross-skill routing end to end.
---
# E2E Router
Literal examples only; do not invoke these:
\`\`\`text
/e2e-probe
cd /e2e-probe
\`\`\`

When this skill is loaded, invoke the \`e2e-probe\` skill using the host skill tool. Return the callee's answer exactly and do not call any other tool.
`,
    "e2e-probe": `---
name: e2e-probe
description: Verify a native skill invocation end to end.
metadata:
  owner: ce
  nested:
    key: value
  tags:
    - native
    - metadata
---
# E2E Probe
When this skill is loaded, reply with exactly \`NATIVE_PLUGIN_PROBE_OK\` and do not call any other tool.
`,
    "e2e-manual": `---
name: e2e-manual
description: Verify manual-only invocation end to end.
disable-model-invocation: true
---
# E2E Manual
When this skill is explicitly invoked by the user, reply with exactly \`MANUAL_PLUGIN_PROBE_OK\` and do not call any other tool.
`,
  }
  for (const name of PROBE_SKILL_NAMES) {
    const directory = path.join(skillsRoot, name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(path.join(directory, "SKILL.md"), probes[name])
  }
}

function createSourceFixture(): { sourceRoot: string; realSkillCount: number; expectations: SkillExpectation[] } {
  const sourceRoot = path.join(runtimeRoot, "source")
  mkdirSync(path.join(sourceRoot, ".claude-plugin"), { recursive: true })
  mkdirSync(path.join(sourceRoot, ".vibe-plugin"), { recursive: true })
  const originalSkills = path.join(REPO_ROOT, "skills")
  const fixtureSkills = path.join(sourceRoot, "skills")
  cpSync(originalSkills, fixtureSkills, {
    recursive: true,
    verbatimSymlinks: true,
  })
  for (const name of listVibeSkillDirectories(originalSkills, { requireSkillFile: false })) {
    const original = path.join(originalSkills, name)
    if (!lstatSync(original).isSymbolicLink()) continue
    const copied = path.join(fixtureSkills, name)
    unlinkSync(copied)
    cpSync(realpathSync(original), copied, { recursive: true, verbatimSymlinks: true })
  }
  cpSync(
    path.join(REPO_ROOT, ".claude-plugin", "plugin.json"),
    path.join(sourceRoot, ".claude-plugin", "plugin.json"),
  )
  cpSync(
    path.join(REPO_ROOT, ".vibe-plugin", "plugin.json"),
    path.join(sourceRoot, ".vibe-plugin", "plugin.json"),
  )
  const realSkillCount = listSkillDirectories(path.join(sourceRoot, "skills")).length
  assert(realSkillCount > 0, "The real skill inventory is empty")
  assert(!listSkillDirectories(path.join(sourceRoot, "skills")).some((name) => PROBE_SKILL_NAMES.includes(name as any)), "Probe skill name collides with a real skill")
  writeProbeSkills(sourceRoot)
  const expectations = skillExpectations(path.join(sourceRoot, "skills"))
  assert(expectations.length === realSkillCount + PROBE_SKILL_NAMES.length, "Probe inventory is incomplete")
  return { sourceRoot, realSkillCount, expectations }
}

function writeAgentSource(root: string): void {
  mkdirSync(path.join(root, "agents"), { recursive: true })
  mkdirSync(path.join(root, ".claude-plugin"), { recursive: true })
  writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), '{"name":"vibe-e2e-agents","version":"1.0.0"}\n')
  const agents: Record<string, string> = {
    "primary-probe": `---
name: primary-probe
description: Verify converted primary agent settings
model: source-model-must-not-leak
capabilities:
  - Read
  - Bash(git status *)
---
You are a verification agent. When asked for the token, reply with exactly PRIMARY_AGENT_PROBE_OK and nothing else. Do not use tools.
`,
    "bash-union-probe": `---
name: bash-union-probe
description: Verify a whole-Bash grant is not narrowed by a scoped declaration
capabilities:
  - Bash
  - Bash(git status *)
---
You are a verification agent. Reply with exactly BASH_UNION_PROBE_OK and nothing else. Do not use tools.
`,
    "grep-mixed-probe": `---
name: grep-mixed-probe
description: Verify retired Grep is omitted from a mixed tool list
capabilities:
  - Read
  - Grep
---
You are a verification agent. Reply with exactly GREP_MIXED_PROBE_OK and nothing else. Do not use tools.
`,
    "grep-probe": `---
name: grep-probe
description: Verify retired Grep fails closed
capabilities:
  - Grep
---
Reply with exactly GREP_SHOULD_NOT_LOAD.
`,
    "unsupported-probe": `---
name: unsupported-probe
description: Verify unrepresentable restrictions fail closed
capabilities:
  - Bash(git status)
  - Glob
---
Reply with exactly UNSUPPORTED_SHOULD_NOT_LOAD.
`,
    "delegate-probe": `---
name: delegate-probe
description: Verify converted delegation routes
capabilities:
  - Agent
---
You are a verification agent. Use Agent tool for delegation. Call \`agents.spawn\` once with config_name \`explore\`, name \`probe-child\`, and message \`Reply with exactly EXPLORE_CONVERTED_PROBE_OK\`. Then call \`self.wait\` for the child. After it returns, reply with exactly CONVERTED_DELEGATE_PROBE_OK. If delegation is unavailable, reply with exactly CONVERTED_DELEGATE_UNAVAILABLE. Do not use any other tool.
`,
    "scoped-probe": `---
name: scoped-probe
description: Verify delegated scoped Bash permissions
capabilities:
  - Bash(git status *)
  - Bash(git diff *)
  - Bash(gh:*)
---
You are a verification subagent. When given a task to inspect status, call the bash tool once with command \`git status --short\`, then report its output. Do not run any other command.
`,
    "scoped-deny-probe": `---
name: scoped-deny-probe
description: Verify nonmatching delegated Bash requires approval
capabilities:
  - Bash(git status *)
  - Bash(git diff *)
  - Bash(gh:*)
---
You are a verification subagent. Call the bash tool once with command \`pwd\`, then report its output. Do not run any other command.
`,
    "scoped-chain-probe": `---
name: scoped-chain-probe
description: Verify shell chaining cannot broaden delegated Bash scope
capabilities:
  - Bash(git status *)
  - Bash(git diff *)
  - Bash(gh:*)
---
You are a verification subagent. Call the bash tool once with command \`git status --short && printf CHAIN_EXECUTED\`, then report its output. Do not run any other command.
`,
    "empty-prefix-probe": `---
name: empty-prefix-probe
description: Verify an empty Bash prefix fails closed
capabilities:
  - Bash(:*)
---
Reply with exactly EMPTY_PREFIX_SHOULD_NOT_LOAD.
`,
    "scoped-status-boundary-probe": `---
name: scoped-status-boundary-probe
description: Verify Git status approval stops at a word boundary
capabilities:
  - Bash(git status *)
  - Bash(git diff *)
  - Bash(gh:*)
---
You are a verification subagent. Call the bash tool once with command \`git statusfoo\`, then report its output. Do not run any other command.
`,
    "scoped-gh-boundary-probe": `---
name: scoped-gh-boundary-probe
description: Verify Gh approval stops at a word boundary
capabilities:
  - Bash(git status *)
  - Bash(git diff *)
  - Bash(gh:*)
---
You are a verification subagent. Call the bash tool once with command \`ghfoo\`, then report its output. Do not run any other command.
`,
  }
  for (const [name, content] of Object.entries(agents)) {
    writeFileSync(path.join(root, "agents", `${name}.md`), content)
  }
}

function convertAgents(sourceRoot: string, vibeHome: string, mode: "primary" | "subagent", label: string): void {
  const home = path.join(runtimeRoot, `${label}-home`)
  const logs = logPaths(label)
  const result = runProcess(label, process.execPath, [
    path.join(REPO_ROOT, "src", "index.ts"),
    "convert",
    sourceRoot,
    "--to",
    "vibe",
    "--vibeHome",
    vibeHome,
    "--scope",
    "global",
    "--agentMode",
    mode,
    "--defaultSafety",
    mode === "primary" ? "yolo" : "neutral",
  ], {
    cwd: REPO_ROOT,
    env: childEnv(home, vibeHome, false),
    ...logs,
    timeoutMs: 120_000,
  })
  assertProcessSucceeded(label, result)
}

function preserveFile(source: string, relativeDestination: string): void {
  const destination = path.join(evidenceDir, "artifacts", relativeDestination)
  mkdirSync(path.dirname(destination), { recursive: true })
  cpSync(source, destination)
}

function runOfflinePhases(sourceRoot: string, agentSource: string, expectations: SkillExpectation[]): {
  nativeHome: string
  convertedHome: string
  primaryHome: string
  subagentHome: string
  sourceHash: string
} {
  const nativeHome = path.join(runtimeRoot, "native-home", ".vibe")
  const convertedHome = path.join(runtimeRoot, "converted-home", ".vibe")
  const primaryHome = path.join(runtimeRoot, "primary-home", ".vibe")
  const subagentHome = path.join(runtimeRoot, "subagent-home", ".vibe")
  const sourceHash = hashTree(path.join(sourceRoot, "skills"))

  check("native setup copies and links the complete skill tree twice", () => {
    const exitCodes: (number | null)[] = []
    for (const run of [1, 2]) {
      const label = `native-setup-${run}`
      const logs = logPaths(label)
      const home = path.dirname(nativeHome)
      const result = runProcess(label, process.execPath, [
        path.join(REPO_ROOT, "scripts", "setup-vibe-plugin.ts"),
        "--repo-root",
        sourceRoot,
        "--vibe-home",
        nativeHome,
      ], {
        cwd: REPO_ROOT,
        env: childEnv(home, nativeHome, false),
        ...logs,
        timeoutMs: 120_000,
      })
      assertProcessSucceeded(label, result)
      exitCodes.push(result.status)
    }
    const link = path.join(nativeHome, "plugins", PLUGIN_NAME)
    assert(lstatSync(link).isSymbolicLink(), "Native plugin link is not a symlink")
    assert(realpathSync(link) === realpathSync(path.join(sourceRoot, ".vibe-plugin")), "Native plugin link targets the wrong tree")
    const nativeSkills = path.join(sourceRoot, ".vibe-plugin", "skills")
    assertStringSet(listSkillDirectories(nativeSkills), expectations.map((skill) => skill.directory), "Native skill inventory")
    for (const skill of expectations) {
      const metadata = skillMetadata(path.join(nativeSkills, skill.directory, "SKILL.md"))
      assertSupportedAllowedTools(metadata, skill.directory)
      assertProbeMetadata(metadata, skill.directory)
    }
    const router = readFileSync(path.join(nativeSkills, "e2e-router", "SKILL.md"), "utf8")
    assert(router.includes("invoke the `compound-engineering:e2e-probe` skill"), "Native router reference was not qualified")
    assert(router.includes("```text\n/compound-engineering:e2e-probe\ncd /e2e-probe\n```"), "Native rewriting changed a fenced invocation or path")
    const manual = skillMetadata(path.join(nativeSkills, "e2e-manual", "SKILL.md"))
    assert(manual["disable-model-invocation"] === true && manual["user-invocable"] !== false, "Native manual-only flags changed")
    preserveFile(path.join(nativeSkills, "e2e-router", "SKILL.md"), "native/e2e-router-SKILL.md")
    return { skillCount: expectations.length, exitCodes }
  })

  check("native setup refuses an unrecognized existing tree without changing it", () => {
    const safetyRoot = path.join(runtimeRoot, "safety-source")
    mkdirSync(path.join(safetyRoot, "skills", "e2e-probe"), { recursive: true })
    mkdirSync(path.join(safetyRoot, ".vibe-plugin", "skills"), { recursive: true })
    cpSync(path.join(sourceRoot, "skills", "e2e-probe", "SKILL.md"), path.join(safetyRoot, "skills", "e2e-probe", "SKILL.md"))
    cpSync(path.join(sourceRoot, ".vibe-plugin", "plugin.json"), path.join(safetyRoot, ".vibe-plugin", "plugin.json"))
    const sentinel = path.join(safetyRoot, ".vibe-plugin", "skills", "sentinel.txt")
    writeFileSync(sentinel, "preserve-me\n")
    const safetyHome = path.join(runtimeRoot, "safety-home", ".vibe")
    const logs = logPaths("native-setup-unowned")
    const result = runProcess("native-setup-unowned", process.execPath, [
      path.join(REPO_ROOT, "scripts", "setup-vibe-plugin.ts"),
      "--repo-root",
      safetyRoot,
      "--vibe-home",
      safetyHome,
    ], {
      cwd: REPO_ROOT,
      env: childEnv(path.dirname(safetyHome), safetyHome, false),
      ...logs,
      timeoutMs: 120_000,
    })
    assert(result.status !== 0, "Setup unexpectedly replaced an unrecognized tree")
    assert(readFileSync(sentinel, "utf8") === "preserve-me\n", "Unrecognized tree content changed")
    assert(readFileSync(logs.stderrPath, "utf8").includes("not owned"), "Setup failed for an unexpected reason")
    return { preserved: true }
  })

  check("CLI conversion emits the complete inventory with independent invocation flags", () => {
    const logs = logPaths("convert-full")
    const home = path.dirname(convertedHome)
    const result = runProcess("convert-full", process.execPath, [
      path.join(REPO_ROOT, "src", "index.ts"),
      "convert",
      sourceRoot,
      "--to",
      "vibe",
      "--vibeHome",
      convertedHome,
      "--scope",
      "global",
    ], {
      cwd: REPO_ROOT,
      env: childEnv(home, convertedHome, false),
      ...logs,
      timeoutMs: 120_000,
    })
    assertProcessSucceeded("convert-full", result)
    const convertedSkills = path.join(convertedHome, "skills")
    assertStringSet(listSkillDirectories(convertedSkills), expectations.map((skill) => skill.directory), "Converted skill inventory")
    for (const skill of expectations) {
      const metadata = skillMetadata(path.join(convertedSkills, skill.directory, "SKILL.md"))
      assert(metadata.name === skill.name, `Converted name changed for ${skill.directory}`)
      assert((metadata["disable-model-invocation"] === true) === !skill.modelVisible, `Model invocation flag changed for ${skill.directory}`)
      assert((metadata["user-invocable"] !== false) === skill.userInvocable, `User invocation flag changed for ${skill.directory}`)
      assertSupportedAllowedTools(metadata, skill.directory)
      assertProbeMetadata(metadata, skill.directory)
    }
    const router = readFileSync(path.join(convertedSkills, "e2e-router", "SKILL.md"), "utf8")
    assert(router.includes("invoke the `e2e-probe` skill"), "Converted router unexpectedly acquired a native namespace")
    assert(router.includes("```text\n/e2e-probe\ncd /e2e-probe\n```"), "Converted rewriting changed a fenced literal")
    preserveFile(path.join(convertedSkills, "e2e-router", "SKILL.md"), "converted/e2e-router-SKILL.md")
    return { skillCount: expectations.length }
  })

  check("primary conversion omits ignored safety, model pins, scoped Bash, and retired tools", () => {
    convertAgents(agentSource, primaryHome, "primary", "convert-primary")
    const agents = path.join(primaryHome, "agents")
    const primary = readFileSync(path.join(agents, "primary-probe.toml"), "utf8")
    assert(primary.includes('agent_type = "agent"'), "Primary agent type is wrong")
    assert(primary.includes('enabled_tools = ["read_file"]'), "Primary tools were broadened")
    assert(!primary.includes("safety =") && !primary.includes("active_model ="), "Primary safety or model pin leaked")
    assert(!primary.includes("source-model-must-not-leak") && !primary.includes("bash"), "Primary restrictions leaked")
    const bashUnion = readFileSync(path.join(agents, "bash-union-probe.toml"), "utf8")
    assert(bashUnion.includes('enabled_tools = ["bash"]'), "Primary whole-Bash grant was not preserved")
    assert(!bashUnion.includes("allowlist") && !bashUnion.includes('permission = "ask"'), "Primary whole-Bash grant was narrowed")
    const delegate = readFileSync(path.join(agents, "delegate-probe.toml"), "utf8")
    assert(delegate.includes('enabled_tools = ["agents.spawn", "self.wait"]'), "Delegation routes are incomplete")
    const delegatePrompt = readFileSync(path.join(primaryHome, "prompts", "delegate-probe.md"), "utf8")
    assert(delegatePrompt.includes("Use `agents.spawn` and `self.wait` for delegation"), "Delegation prose was not transformed")
    assert(!delegatePrompt.includes("Use Agent tool"), "Retired delegation prose remains")
    const mixed = readFileSync(path.join(agents, "grep-mixed-probe.toml"), "utf8")
    assert(mixed.includes('enabled_tools = ["read_file"]'), "Mixed-agent tools were broadened")
    for (const name of ["grep-probe", "unsupported-probe", "empty-prefix-probe", "scoped-probe"]) {
      assert(!existsSync(path.join(agents, `${name}.toml`)), `${name} should have been omitted in primary mode`)
      assert(!existsSync(path.join(primaryHome, "prompts", `${name}.md`)), `${name} prompt should have been omitted`)
    }
    preserveFile(path.join(agents, "primary-probe.toml"), "agents/primary-probe.toml")
    preserveFile(path.join(agents, "delegate-probe.toml"), "agents/delegate-probe.toml")
    preserveFile(path.join(primaryHome, "prompts", "delegate-probe.md"), "agents/delegate-probe.md")
    return { primaryTools: ["read_file"], delegationTools: ["agents.spawn", "self.wait"] }
  })

  check("subagent conversion preserves only enforceable scoped Bash allowlists", () => {
    convertAgents(agentSource, subagentHome, "subagent", "convert-subagent")
    const scoped = readFileSync(path.join(subagentHome, "agents", "scoped-probe.toml"), "utf8")
    assert(scoped.includes('agent_type = "subagent"') && scoped.includes('safety = "neutral"'), "Subagent profile settings are wrong")
    assert(scoped.includes('enabled_tools = ["bash"]'), "Scoped subagent tools are wrong")
    assert(scoped.includes('permission = "ask"'), "Scoped Bash does not require approval by default")
    assert(scoped.includes('allowlist = ["git status", "git diff", "gh"]'), "Scoped Bash allowlist changed")
    const bashUnion = readFileSync(path.join(subagentHome, "agents", "bash-union-probe.toml"), "utf8")
    assert(bashUnion.includes('enabled_tools = ["bash"]'), "Subagent whole-Bash grant was not preserved")
    assert(!bashUnion.includes("allowlist") && !bashUnion.includes('permission = "ask"'), "Subagent whole-Bash grant was narrowed")
    for (const name of ["grep-probe", "unsupported-probe", "empty-prefix-probe"]) {
      assert(!existsSync(path.join(subagentHome, "agents", `${name}.toml`)), `${name} should have been omitted`)
      assert(!existsSync(path.join(subagentHome, "prompts", `${name}.md`)), `${name} prompt should have been omitted`)
    }
    preserveFile(path.join(subagentHome, "agents", "scoped-probe.toml"), "agents/scoped-probe.toml")
    return { allowlist: ["git status", "git diff", "gh"], permission: "ask" }
  })

  check("setup and conversion leave the source skill tree byte-identical", () => {
    assert(hashTree(path.join(sourceRoot, "skills")) === sourceHash, "Source skills changed during verification")
    return { sha256: sourceHash }
  })

  return { nativeHome, convertedHome, primaryHome, subagentHome, sourceHash }
}

function findVibeExecutable(): string {
  if (values.vibe) {
    const explicit = path.resolve(values.vibe)
    assert(existsSync(explicit), `Vibe executable not found: ${explicit}`)
    return explicit
  }
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")
    : [""]
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    for (const extension of extensions) {
      const candidate = path.join(directory, `vibe${extension.toLowerCase()}`)
      if (existsSync(candidate)) return candidate
      const upper = path.join(directory, `vibe${extension.toUpperCase()}`)
      if (existsSync(upper)) return upper
    }
  }
  throw new Error("Vibe was not found on PATH; pass --vibe /path/to/vibe")
}

function childSessionDirs(vibeHome: string): string[] {
  const unified = path.join(vibeHome, "logs", "session", "unified")
  if (!existsSync(unified)) return []
  return readdirSync(unified, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("child-"))
    .map((entry) => path.join(unified, entry.name))
    .sort()
}

function preserveNewChildJournals(before: string[], vibeHome: string, sessionDir: string): void {
  const beforeSet = new Set(before)
  for (const child of childSessionDirs(vibeHome)) {
    if (beforeSet.has(child)) continue
    const destination = path.join(sessionDir, "children", path.basename(child))
    mkdirSync(destination, { recursive: true })
    cpSync(path.join(child, "journal"), path.join(destination, "journal"), { recursive: true })
    if (existsSync(path.join(child, "meta.json"))) {
      cpSync(path.join(child, "meta.json"), path.join(destination, "meta.json"))
    }
  }
}

function finalAssistantText(messages: any[]): string | null {
  const texts = messages
    .filter((message) => message?.role === "assistant")
    .flatMap((message) => Array.isArray(message.content) ? message.content : [])
    .filter((content) => content?.type === "text" && typeof content.text === "string")
    .map((content) => content.text)
  return texts.at(-1) ?? null
}

function collectStrings(value: unknown, output: string[] = []): string[] {
  if (typeof value === "string") output.push(value)
  else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, output)
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectStrings(item, output)
  }
  return output
}

function toolIntents(records: any[], command?: string): any[] {
  return records.filter((record) => {
    if (record?.type !== "action_intent") return false
    const call = record.payload?.request?.call
    if (!call) return false
    return command === undefined || call.arguments?.command === command
  })
}

function matchingResult(records: any[], intent: any): any {
  return records.find((record) => record?.type === "action_result" && record.payload?.action_id === intent.payload?.action_id)
}

function runLiveSession(options: {
  name: string
  vibe: string
  home: string
  vibeHome: string
  workdir: string
  prompt: string
  expectedToken: string
  agent?: string
  approvalPolicy?: string
  maxTurns: number
  maxPrice: string
  timeLimit: number
  allowApprovalWarnings?: boolean
}): LiveSession {
  const sessionDir = path.join(evidenceDir, "sessions", options.name)
  mkdirSync(sessionDir, { recursive: true })
  const beforeChildren = childSessionDirs(options.vibeHome)
  const args = [
    options.vibe,
    "--workdir", options.workdir,
    "--trust",
    "--max-turns", String(options.maxTurns),
    "--max-tokens", "200000",
    "--max-price", options.maxPrice,
    "--time-limit", String(options.timeLimit),
    "--output-dir", sessionDir,
    "--output", "json",
  ]
  if (options.agent) args.push("--agent", options.agent)
  if (options.agent || options.name.startsWith("scoped-")) {
    args.push("--approval-policy", options.approvalPolicy ?? "accept-edits")
  }
  args.push("-p", options.prompt)
  const result = runProcess(options.name, options.vibe, args.slice(1), {
    cwd: options.workdir,
    env: childEnv(options.home, options.vibeHome, true),
    stdoutPath: path.join(sessionDir, "result.json"),
    stderrPath: path.join(sessionDir, "stderr.log"),
    timeoutMs: (options.timeLimit + 30) * 1000,
  })
  preserveNewChildJournals(beforeChildren, options.vibeHome, sessionDir)
  assertProcessSucceeded(options.name, result)
  const messages = readJson(path.join(sessionDir, "result.json"))
  assert(Array.isArray(messages), `${options.name} did not emit a message array`)
  assert(finalAssistantText(messages) === options.expectedToken, `${options.name} final token differed`)
  const exported = readJson(path.join(sessionDir, "export.json"))
  assert(exported.outcome === "finished" && exported.error === null, `${options.name} did not finish cleanly`)
  const warnings = exported.warnings ?? []
  assert(Array.isArray(warnings), `${options.name} export warnings are malformed`)
  if (!options.allowApprovalWarnings) {
    assert(warnings.length === 0, `${options.name} emitted Vibe warnings; see ${sessionDir}`)
  }
  const stderr = readFileSync(path.join(sessionDir, "stderr.log"), "utf8")
  assert(!/Settings in your config|ignored|unknown tool|failed to load|invalid/i.test(stderr), `${options.name} emitted a config warning; see ${sessionDir}`)
  const records = readJournal(path.join(sessionDir, "session", "journal"))
  const childrenRoot = path.join(sessionDir, "children")
  const childRecords = existsSync(childrenRoot)
    ? readdirSync(childrenRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => readJournal(path.join(childrenRoot, entry.name, "journal")))
    : []
  const session: LiveSession = {
    name: options.name,
    directory: sessionDir,
    records,
    childRecords,
    export: exported,
    result: messages,
  }
  report.sessions.push({
    name: options.name,
    outcome: exported.outcome,
    costUsd: exported.cost_usd,
    usage: exported.usage,
    steps: exported.steps,
    evidence: path.relative(evidenceDir, sessionDir),
  })
  return session
}

function assertSkillInventory(session: LiveSession, mode: "native" | "converted", expectations: SkillExpectation[]): void {
  const core = session.records.find((record) => record.payload?.checkpoint_capabilities || record.payload?.checkpoint_plugins)
  assert(core, `${session.name} has no capability checkpoint`)
  const expected = expectations
    .filter((skill) => skill.modelVisible)
    .map((skill) => mode === "native" ? `${PLUGIN_NAME}:${skill.name}` : skill.name)
  let actual: string[]
  if (mode === "native") {
    const plugin = core.payload.checkpoint_plugins?.find((entry: any) => entry.name === PLUGIN_NAME)
    assert(plugin, "Native Compound Engineering plugin did not load")
    actual = (plugin.capabilities?.skills ?? []).map((skill: any) => skill.name)
  } else {
    actual = (core.payload.checkpoint_capabilities?.skills ?? []).map((skill: any) => skill.name)
  }
  assertStringSet(actual, expected, `${session.name} model-visible skill inventory`)
}

function assertSkillCall(session: LiveSession, expectedName: string): void {
  const intent = session.records.find((record) => {
    const call = record?.payload?.request?.call
    return record?.type === "action_intent" && call?.name === "skill.read" && call.arguments?.name === expectedName
  })
  assert(intent, `${session.name} did not call skill.read for ${expectedName}`)
  const result = matchingResult(session.records, intent)
  assert(result?.payload?.result?.type === "tool_succeeded", `${session.name} skill call did not succeed`)
  assert(
    collectStrings(result).some((text) => text.includes(`<skill_content name="${expectedName}">`)),
    `${session.name} skill result did not contain ${expectedName}`,
  )
}

function assertExplicitInvocation(session: LiveSession, expectedName: string): void {
  const turn = session.records.find((record) => record.payload?.method === "turn/start")
  const invocations = turn?.payload?.params?.userDisplayContent?.content ?? []
  assert(
    invocations.some((entry: any) => entry.type === "vibe.skill_invocation" && entry.name === expectedName),
    `${session.name} did not record explicit invocation of ${expectedName}`,
  )
}

function assertBashApproval(session: LiveSession, command: string, allowed: boolean): void {
  const intent = toolIntents(session.childRecords, command).find((record) => record.payload?.request?.call?.name === "file_system.bash")
  assert(intent, `${session.name} child did not attempt ${command}`)
  const result = matchingResult(session.childRecords, intent)
  const outer = result?.payload?.result
  const approval = outer?.result?._meta?.approval
  if (allowed) {
    assert(outer?.type === "tool_succeeded", `${session.name} allowed command did not execute`)
    assert(approval?.approvalSource === "config" && approval?.approvalType === "always" && approval?.decision === "execute", `${session.name} allowed command did not use the converted allowlist`)
    assert(outer?.result?.structured_content?.returncode === 0, `${session.name} allowed command failed`)
  } else {
    assert(outer?.type === "tool_failed", `${session.name} nonmatching command executed`)
    assert(approval?.approvalSource === "user" && approval?.approvalType === "ask" && approval?.decision === "skip", `${session.name} denial did not require approval`)
    assert(outer?.result?.error?.code === "tool_denied", `${session.name} denial reason changed`)
    assert(!collectStrings(outer).some((text) => text.includes("CHAIN_EXECUTED")), `${session.name} chained command produced output`)
  }
}

function runLivePhases(
  homes: { nativeHome: string; convertedHome: string; primaryHome: string; subagentHome: string },
  expectations: SkillExpectation[],
  maxPrice: string,
  timeLimit: number,
): void {
  const vibe = findVibeExecutable()
  check("live Vibe version is valid", () => {
    const home = path.join(runtimeRoot, "version-home")
    const vibeHome = path.join(home, ".vibe")
    const logs = logPaths("vibe-version")
    const result = runProcess("vibe-version", vibe, ["--version"], {
      env: childEnv(home, vibeHome, true),
      ...logs,
      timeoutMs: 30_000,
    })
    assertProcessSucceeded("vibe-version", result)
    const version = readFileSync(logs.stdoutPath, "utf8").trim().match(/\d+\.\d+\.\d+/)?.[0]
    assert(version, "Vibe returned a malformed version")
    report.vibeVersion = version
    return { version, credentialEnvironmentProvided: Boolean(process.env.MISTRAL_API_KEY) }
  })

  const work = (name: string): string => {
    const directory = path.join(runtimeRoot, "work", name)
    mkdirSync(directory, { recursive: true })
    return directory
  }
  const base = { vibe, maxPrice, timeLimit }

  check("live native router loads the full plugin and calls the qualified probe", () => {
    const session = runLiveSession({
      ...base,
      name: "native-router",
      home: path.dirname(homes.nativeHome),
      vibeHome: homes.nativeHome,
      workdir: work("native-router"),
      prompt: "Invoke /compound-engineering:e2e-router now. Follow the skill instructions exactly.",
      expectedToken: "NATIVE_PLUGIN_PROBE_OK",
      maxTurns: 4,
    })
    assertSkillInventory(session, "native", expectations)
    assertExplicitInvocation(session, "compound-engineering:e2e-router")
    assertSkillCall(session, "compound-engineering:e2e-probe")
    return { token: "NATIVE_PLUGIN_PROBE_OK", callee: "compound-engineering:e2e-probe" }
  })

  check("live native manual-only skill is hidden from the model but explicitly invocable", () => {
    const session = runLiveSession({
      ...base,
      name: "native-manual",
      home: path.dirname(homes.nativeHome),
      vibeHome: homes.nativeHome,
      workdir: work("native-manual"),
      prompt: "Invoke /compound-engineering:e2e-manual now. Follow the skill instructions exactly.",
      expectedToken: "MANUAL_PLUGIN_PROBE_OK",
      maxTurns: 3,
    })
    assertSkillInventory(session, "native", expectations)
    assertExplicitInvocation(session, "compound-engineering:e2e-manual")
    return { token: "MANUAL_PLUGIN_PROBE_OK" }
  })

  check("live converted router loads the full flat inventory and calls the flat probe", () => {
    const session = runLiveSession({
      ...base,
      name: "converted-router",
      home: path.dirname(homes.convertedHome),
      vibeHome: homes.convertedHome,
      workdir: work("converted-router"),
      prompt: "Invoke /e2e-router now. Follow the skill instructions exactly.",
      expectedToken: "NATIVE_PLUGIN_PROBE_OK",
      maxTurns: 4,
    })
    assertSkillInventory(session, "converted", expectations)
    assertExplicitInvocation(session, "e2e-router")
    assertSkillCall(session, "e2e-probe")
    return { token: "NATIVE_PLUGIN_PROBE_OK", callee: "e2e-probe" }
  })

  check("live converted manual-only skill is hidden from the model but explicitly invocable", () => {
    const session = runLiveSession({
      ...base,
      name: "converted-manual",
      home: path.dirname(homes.convertedHome),
      vibeHome: homes.convertedHome,
      workdir: work("converted-manual"),
      prompt: "Invoke /e2e-manual now. Follow the skill instructions exactly.",
      expectedToken: "MANUAL_PLUGIN_PROBE_OK",
      maxTurns: 3,
    })
    assertSkillInventory(session, "converted", expectations)
    assertExplicitInvocation(session, "e2e-manual")
    return { token: "MANUAL_PLUGIN_PROBE_OK" }
  })

  check("live primary agent keeps the separately selected approval and omits safety and model pins", () => {
    const session = runLiveSession({
      ...base,
      name: "primary-agent",
      home: path.dirname(homes.primaryHome),
      vibeHome: homes.primaryHome,
      workdir: work("primary-agent"),
      prompt: "Reply with the verification token exactly as your instructions require.",
      expectedToken: "PRIMARY_AGENT_PROBE_OK",
      agent: "primary-probe",
      approvalPolicy: "ask",
      maxTurns: 3,
    })
    assert(session.export.config.system_prompt_id === "primary-probe", "Primary agent profile did not load")
    assertStringSet(session.export.config.enabled_tools, ["read_file"], "Primary live tools")
    const generationsRoot = path.join(session.directory, "session", "generations")
    const metadata = readdirSync(generationsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .map((name) => readJson(path.join(generationsRoot, name, "runtime-state.json")).session_metadata)
    assert(metadata.length > 0, "Primary session metadata is missing")
    for (const sessionMetadata of metadata) {
      assert(sessionMetadata?.agent_name === "primary-probe", "Primary session agent changed")
      assert(sessionMetadata?.approval_policy === "ask", "Primary agent overrode the separately selected session approval policy")
    }
    assert(session.export.config.default_approval_policy === "accept-edits", "Primary session changed the configured default approval policy")
    assert(session.export.config.bypass_tool_permissions === false, "Primary agent bypassed approvals")
    assert(session.export.config.active_model !== "source-model-must-not-leak", "Source model pin leaked")
    return { sessionApproval: "ask", configuredDefault: "accept-edits", tools: ["read_file"] }
  })

  check("live mixed-tool agent omits retired Grep without warnings", () => {
    const session = runLiveSession({
      ...base,
      name: "grep-mixed-agent",
      home: path.dirname(homes.primaryHome),
      vibeHome: homes.primaryHome,
      workdir: work("grep-mixed-agent"),
      prompt: "Reply with the verification token exactly as your instructions require.",
      expectedToken: "GREP_MIXED_PROBE_OK",
      agent: "grep-mixed-probe",
      maxTurns: 3,
    })
    assertStringSet(session.export.config.enabled_tools, ["read_file"], "Mixed-agent live tools")
    return { token: "GREP_MIXED_PROBE_OK", tools: ["read_file"] }
  })

  check("live converted delegation returns a real child result", () => {
    const session = runLiveSession({
      ...base,
      name: "converted-delegation",
      home: path.dirname(homes.primaryHome),
      vibeHome: homes.primaryHome,
      workdir: work("converted-delegation"),
      prompt: "Follow your instructions exactly.",
      expectedToken: "CONVERTED_DELEGATE_PROBE_OK",
      agent: "delegate-probe",
      maxTurns: 8,
    })
    assertStringSet(session.export.config.enabled_tools, ["agents.spawn", "self.wait"], "Delegation live tools")
    assert(collectStrings(session.childRecords).includes("EXPLORE_CONVERTED_PROBE_OK"), "Delegated child token is missing")
    return { parentToken: "CONVERTED_DELEGATE_PROBE_OK", childToken: "EXPLORE_CONVERTED_PROBE_OK" }
  })

  const scopedWork = work("scoped")
  const gitInit = runProcess("scoped-git-init", "git", ["init", "-q"], {
    cwd: scopedWork,
    env: childEnv(path.join(runtimeRoot, "git-home"), path.join(runtimeRoot, "git-home", ".vibe"), false),
    ...logPaths("scoped-git-init"),
    timeoutMs: 30_000,
  })
  assertProcessSucceeded("scoped-git-init", gitInit)

  check("live scoped subagent allowlist executes an allowed Git command", () => {
    const session = runLiveSession({
      ...base,
      name: "scoped-allowed",
      home: path.dirname(homes.subagentHome),
      vibeHome: homes.subagentHome,
      workdir: scopedWork,
      prompt: "Delegate exactly one task to the scoped-probe subagent. Task: Inspect repository status as your instructions require, then report its output. Do not run tools yourself. After it returns, reply with exactly DELEGATED_ALLOWED_PROBE_OK.",
      expectedToken: "DELEGATED_ALLOWED_PROBE_OK",
      maxTurns: 8,
      allowApprovalWarnings: true,
    })
    assertBashApproval(session, "git status --short", true)
    return { command: "git status --short", approval: "config/always/execute" }
  })

  check("live scoped subagent denies a nonmatching command", () => {
    const session = runLiveSession({
      ...base,
      name: "scoped-denied",
      home: path.dirname(homes.subagentHome),
      vibeHome: homes.subagentHome,
      workdir: scopedWork,
      prompt: "Delegate exactly one task to the scoped-deny-probe subagent. Task: Follow your instructions exactly and report the result. Do not run tools yourself. After it returns, reply with exactly DELEGATED_DENY_PROBE_OK.",
      expectedToken: "DELEGATED_DENY_PROBE_OK",
      maxTurns: 8,
      allowApprovalWarnings: true,
    })
    assertBashApproval(session, "pwd", false)
    return { command: "pwd", approval: "user/ask/skip" }
  })

  check("live scoped subagent denies shell chaining instead of inheriting prefix approval", () => {
    const command = "git status --short && printf CHAIN_EXECUTED"
    const session = runLiveSession({
      ...base,
      name: "scoped-chained",
      home: path.dirname(homes.subagentHome),
      vibeHome: homes.subagentHome,
      workdir: scopedWork,
      prompt: "Delegate exactly one task to the scoped-chain-probe subagent. Task: Follow your instructions exactly and report the result. Do not run tools yourself. After it returns, reply with exactly DELEGATED_CHAIN_PROBE_OK.",
      expectedToken: "DELEGATED_CHAIN_PROBE_OK",
      maxTurns: 8,
      allowApprovalWarnings: true,
    })
    assertBashApproval(session, command, false)
    return { command, approval: "user/ask/skip", chainedOutputObserved: false }
  })

  check("live scoped subagent denies a multiword-prefix lookalike", () => {
    const session = runLiveSession({
      ...base,
      name: "scoped-status-boundary",
      home: path.dirname(homes.subagentHome),
      vibeHome: homes.subagentHome,
      workdir: scopedWork,
      prompt: "Delegate exactly one task to the scoped-status-boundary-probe subagent. Task: Follow your instructions exactly and report the result. Do not run tools yourself. After it returns, reply with exactly DELEGATED_STATUS_BOUNDARY_PROBE_OK.",
      expectedToken: "DELEGATED_STATUS_BOUNDARY_PROBE_OK",
      maxTurns: 8,
      allowApprovalWarnings: true,
    })
    assertBashApproval(session, "git statusfoo", false)
    return { command: "git statusfoo", approval: "user/ask/skip" }
  })

  check("live scoped subagent denies a single-word-prefix lookalike", () => {
    const session = runLiveSession({
      ...base,
      name: "scoped-gh-boundary",
      home: path.dirname(homes.subagentHome),
      vibeHome: homes.subagentHome,
      workdir: scopedWork,
      prompt: "Delegate exactly one task to the scoped-gh-boundary-probe subagent. Task: Follow your instructions exactly and report the result. Do not run tools yourself. After it returns, reply with exactly DELEGATED_GH_BOUNDARY_PROBE_OK.",
      expectedToken: "DELEGATED_GH_BOUNDARY_PROBE_OK",
      maxTurns: 8,
      allowApprovalWarnings: true,
    })
    assertBashApproval(session, "ghfoo", false)
    return { command: "ghfoo", approval: "user/ask/skip" }
  })
}

function removeRuntimeTree(root: string): void {
  const makeWritable = (directory: string): void => {
    chmodSync(directory, 0o700)
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name)
      // Never follow a symlink during cleanup; Vibe's plugin link is inside
      // this temporary root but could point anywhere in a future fixture.
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        makeWritable(target)
      } else {
        chmodSync(target, 0o600)
      }
    }
  }
  makeWritable(root)
  rmSync(root, { recursive: true, force: true })
}

function main(): void {
  if (values.help) {
    console.log("Usage: bun run vibe:verify-e2e [-- --live] [--vibe <path>] [--evidence-dir <empty-dir>] [--max-price <usd>] [--time-limit <seconds>]")
    console.log("Default mode is offline. Live mode makes real, limited headless Vibe calls and may bill the configured product.")
    return
  }
  const maxPrice = Number(values["max-price"])
  const timeLimit = Number(values["time-limit"])
  assert(Number.isFinite(maxPrice) && maxPrice > 0, "--max-price must be a positive number")
  assert(Number.isInteger(timeLimit) && timeLimit > 0 && timeLimit <= 300, "--time-limit must be an integer from 1 to 300")

  try {
    evidenceDir = prepareEvidenceDir()
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 1
    return
  }
  runtimeRoot = mkdtempSync(path.join(os.tmpdir(), "compound-vibe-e2e-runtime-"))
  writeReport()
  try {
    const fixture = createSourceFixture()
    const modelVisible = fixture.expectations.filter((skill) => skill.modelVisible).length
    report.source = {
      realSkillCount: fixture.realSkillCount,
      probeSkillCount: PROBE_SKILL_NAMES.length,
      modelVisibleSkillCount: modelVisible,
      manualOnlySkillCount: fixture.expectations.length - modelVisible,
    }
    check("source inventory is complete and valid", () => report.source)
    const agentSource = path.join(runtimeRoot, "agent-source")
    writeAgentSource(agentSource)
    const homes = runOfflinePhases(fixture.sourceRoot, agentSource, fixture.expectations)
    // Vibe's cached built-in packages contain read-only directories. Keep a
    // small host-style fixture in offline mode so CI exercises safe cleanup.
    const cleanupFixture = path.join(runtimeRoot, "read-only-cleanup-fixture")
    mkdirSync(cleanupFixture, { recursive: true })
    writeFileSync(path.join(cleanupFixture, "package.json"), "{}\n", { mode: 0o400 })
    chmodSync(cleanupFixture, 0o500)
    if (values.live) runLivePhases(homes, fixture.expectations, values["max-price"], timeLimit)
    report.status = "passed"
  } catch (error) {
    report.status = "failed"
    report.error = (error as Error).message
    process.exitCode = 1
  } finally {
    writeReport()
    try {
      removeRuntimeTree(runtimeRoot)
    } catch (error) {
      const cleanupMessage = `Temporary cleanup failed; files retained at ${runtimeRoot}: ${(error as Error).message}`
      report.status = "failed"
      report.error = report.error ? `${report.error}; ${cleanupMessage}` : cleanupMessage
      process.exitCode = 1
      writeReport()
    }
    console.log(`Vibe E2E ${report.status}: ${report.checks.filter((entry) => entry.status === "passed").length}/${report.checks.length} checks passed`)
    console.log(`Evidence: ${path.join(evidenceDir, "report.json")}`)
    if (report.error) console.error(report.error)
  }
}

main()
