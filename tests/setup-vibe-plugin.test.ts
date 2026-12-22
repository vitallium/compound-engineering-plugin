import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { promises as fs } from "fs"
import os from "os"
import path from "path"
import { parseFrontmatter } from "../src/utils/frontmatter"

setDefaultTimeout(60_000)

const script = path.join(import.meta.dir, "..", "scripts", "setup-vibe-plugin.ts")

async function makeTmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

async function makeFakeRepo(root: string, skillNames: string[] = ["alpha", "beta"]): Promise<string> {
  const repo = path.join(root, "repo")
  for (const name of skillNames) {
    await fs.mkdir(path.join(repo, "skills", name), { recursive: true })
    await fs.writeFile(path.join(repo, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n---\n\n${name}\n`)
  }
  // A stray non-skill file at the skills/ root must not ship inside the plugin.
  await fs.writeFile(path.join(repo, "skills", "CODING_STANDARDS.md"), "not a skill\n")
  await fs.mkdir(path.join(repo, ".vibe-plugin"), { recursive: true })
  await fs.writeFile(path.join(repo, ".vibe-plugin", "plugin.json"), "{}\n")
  return repo
}

// Child processes get an allowlisted environment; the script is pointed at
// throwaway --repo-root/--vibe-home directories, never this checkout.
function runSetup(args: string[], home: string, envOverrides: Record<string, string> = {}) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TMPDIR: os.tmpdir(),
    ...envOverrides,
  }
  const proc = Bun.spawnSync([process.execPath, script, ...args], { stdout: "pipe", stderr: "pipe", env })
  return {
    code: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  }
}

async function lstatOrNull(target: string) {
  try {
    return await fs.lstat(target)
  } catch {
    return null
  }
}

describe("setup-vibe-plugin", () => {
  test("generates skills and links the plugin user-globally by default", async () => {
    const root = await makeTmpDir("vibe-setup-default-")
    const repo = await makeFakeRepo(root)
    const home = path.join(root, "home")

    const result = runSetup(["--repo-root", repo, "--vibe-home", home], home)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain("2 skills")
    expect(result.stdout).toContain("Linked plugin (user scope)")

    const skillsDest = path.join(repo, ".vibe-plugin", "skills")
    expect((await fs.readdir(skillsDest, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()).toEqual(["alpha", "beta"])
    expect(await fs.readFile(path.join(skillsDest, "alpha", "SKILL.md"), "utf8")).toContain("name: alpha")

    const linkPath = path.join(home, "plugins", "compound-engineering")
    const stat = await lstatOrNull(linkPath)
    expect(stat?.isSymbolicLink()).toBe(true)
    expect(await fs.readlink(linkPath)).toBe(path.join(repo, ".vibe-plugin"))
  })

  test("is idempotent: a second run reports the existing link", async () => {
    const root = await makeTmpDir("vibe-setup-idem-")
    const repo = await makeFakeRepo(root)
    const home = path.join(root, "home")
    const args = ["--repo-root", repo, "--vibe-home", home]

    expect(runSetup(args, home).code).toBe(0)
    const second = runSetup(args, home)

    expect(second.code).toBe(0)
    expect(second.stdout).toContain("Already linked (user scope)")
    expect(await fs.readlink(path.join(home, "plugins", "compound-engineering"))).toBe(path.join(repo, ".vibe-plugin"))
  })

  test("never overwrites an existing non-symlink entry at the link path", async () => {
    const root = await makeTmpDir("vibe-setup-keep-")
    const repo = await makeFakeRepo(root)
    const home = path.join(root, "home")
    const existing = path.join(home, "plugins", "compound-engineering")
    await fs.mkdir(existing, { recursive: true })
    await fs.writeFile(path.join(existing, "keep.txt"), "user data\n")

    const result = runSetup(["--repo-root", repo, "--vibe-home", home], home)

    expect(result.code).toBe(0)
    expect(result.stderr + result.stdout).toContain("leaving it untouched")
    const stat = await lstatOrNull(existing)
    expect(stat?.isSymbolicLink()).toBe(false)
    expect(await fs.readFile(path.join(existing, "keep.txt"), "utf8")).toBe("user data\n")
  })

  test("does not re-point a symlink that targets a different checkout", async () => {
    const root = await makeTmpDir("vibe-setup-foreign-")
    const repo = await makeFakeRepo(root)
    const home = path.join(root, "home")
    const elsewhere = path.join(root, "elsewhere")
    await fs.mkdir(elsewhere, { recursive: true })
    const linkPath = path.join(home, "plugins", "compound-engineering")
    await fs.mkdir(path.dirname(linkPath), { recursive: true })
    await fs.symlink(elsewhere, linkPath, "dir")

    const result = runSetup(["--repo-root", repo, "--vibe-home", home], home)

    expect(result.code).toBe(0)
    expect(result.stderr + result.stdout).toContain("leaving it untouched")
    expect(await fs.readlink(linkPath)).toBe(elsewhere)
  })

  test("--scope project links into the repo's .vibe/plugins instead of the Vibe home", async () => {
    const root = await makeTmpDir("vibe-setup-project-")
    const repo = await makeFakeRepo(root)
    const home = path.join(root, "home")

    const result = runSetup(["--repo-root", repo, "--vibe-home", home, "--scope", "project"], home)

    expect(result.code).toBe(0)
    expect(result.stdout).toContain("Linked plugin (project scope)")
    expect(result.stdout).toContain("trusted")
    const linkPath = path.join(repo, ".vibe", "plugins", "compound-engineering")
    expect((await lstatOrNull(linkPath))?.isSymbolicLink()).toBe(true)
    expect(await lstatOrNull(path.join(home, "plugins"))).toBeNull()
  })

  test("--no-link only regenerates the skills tree", async () => {
    const root = await makeTmpDir("vibe-setup-nolink-")
    const repo = await makeFakeRepo(root)
    const home = path.join(root, "home")

    const result = runSetup(["--repo-root", repo, "--vibe-home", home, "--no-link"], home)

    expect(result.code).toBe(0)
    expect((await fs.readdir(path.join(repo, ".vibe-plugin", "skills"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()).toEqual(["alpha", "beta"])
    expect(await lstatOrNull(path.join(home, "plugins", "compound-engineering"))).toBeNull()
  })

  test("copies a top-level symlinked skill directory into the self-contained plugin", async () => {
    const root = await makeTmpDir("vibe-setup-symlink-skill-")
    const repo = await makeFakeRepo(root, ["regular"])
    const home = path.join(root, "home")
    const external = path.join(root, "external-skill")
    await fs.mkdir(external, { recursive: true })
    await fs.writeFile(
      path.join(external, "SKILL.md"),
      "---\nname: linked\ndescription: Linked skill\n---\n\nLinked body.\n",
    )
    await fs.symlink(external, path.join(repo, "skills", "linked"), "dir")

    const result = runSetup(["--repo-root", repo, "--vibe-home", home, "--no-link"], home)

    expect(result.code).toBe(0)
    const linkedDest = path.join(repo, ".vibe-plugin", "skills", "linked")
    expect((await lstatOrNull(linkedDest))?.isDirectory()).toBe(true)
    expect((await lstatOrNull(linkedDest))?.isSymbolicLink()).toBe(false)
    expect(await fs.readFile(path.join(linkedDest, "SKILL.md"), "utf8")).toContain("Linked body.")
  })

  test("preserves an unrecognized existing skills tree", async () => {
    const root = await makeTmpDir("vibe-setup-preserve-")
    const repo = await makeFakeRepo(root)
    const home = path.join(root, "home")
    const skillsDest = path.join(repo, ".vibe-plugin", "skills")
    await fs.mkdir(skillsDest, { recursive: true })
    await fs.writeFile(path.join(skillsDest, "keep.txt"), "user data\n")

    const result = runSetup(["--repo-root", repo, "--vibe-home", home, "--no-link"], home)

    expect(result.code).toBe(1)
    expect(result.stderr + result.stdout).toContain("not owned by this setup")
    expect(await fs.readFile(path.join(skillsDest, "keep.txt"), "utf8")).toBe("user data\n")
    expect(await lstatOrNull(path.join(skillsDest, "alpha"))).toBeNull()
  })

  test.each(["file", "symlink"] as const)("preserves an unrecognized existing skills %s", async (kind) => {
    const root = await makeTmpDir(`vibe-setup-preserve-${kind}-`)
    const repo = await makeFakeRepo(root)
    const home = path.join(root, "home")
    const skillsDest = path.join(repo, ".vibe-plugin", "skills")
    if (kind === "file") {
      await fs.writeFile(skillsDest, "user data\n")
    } else {
      const elsewhere = path.join(root, "elsewhere")
      await fs.mkdir(elsewhere, { recursive: true })
      await fs.writeFile(path.join(elsewhere, "keep.txt"), "user data\n")
      await fs.symlink(elsewhere, skillsDest, "dir")
    }

    const result = runSetup(["--repo-root", repo, "--vibe-home", home, "--no-link"], home)

    expect(result.code).toBe(1)
    expect(result.stderr + result.stdout).toContain("not owned by this setup")
    if (kind === "file") {
      expect(await fs.readFile(skillsDest, "utf8")).toBe("user data\n")
    } else {
      expect((await lstatOrNull(skillsDest))?.isSymbolicLink()).toBe(true)
      expect(await fs.readFile(path.join(skillsDest, "keep.txt"), "utf8")).toBe("user data\n")
    }
  })

  test("preserves an unrecognized tree when no external cp executable is available", async () => {
    const root = await makeTmpDir("vibe-setup-no-cp-preserve-")
    const repo = await makeFakeRepo(root)
    const home = path.join(root, "home")
    const skillsDest = path.join(repo, ".vibe-plugin", "skills")
    await fs.mkdir(skillsDest, { recursive: true })
    await fs.writeFile(path.join(skillsDest, "keep.txt"), "user data\n")

    const result = runSetup(
      ["--repo-root", repo, "--vibe-home", home, "--no-link"],
      home,
      { PATH: path.join(root, "empty-bin") },
    )

    expect(result.code).toBe(1)
    expect(await fs.readFile(path.join(skillsDest, "keep.txt"), "utf8")).toBe("user data\n")
  })

  test("regenerates without any external cp executable", async () => {
    const root = await makeTmpDir("vibe-setup-no-cp-generate-")
    const repo = await makeFakeRepo(root)
    const home = path.join(root, "home")
    const skillsDest = path.join(repo, ".vibe-plugin", "skills")

    const result = runSetup(
      ["--repo-root", repo, "--vibe-home", home, "--no-link"],
      home,
      { PATH: path.join(root, "empty-bin") },
    )

    expect(result.code).toBe(0)
    expect(await fs.readFile(path.join(skillsDest, "alpha", "SKILL.md"), "utf8")).toContain("name: alpha")
  })

  test.each([
    {
      form: "scalar",
      declaration: "allowed-tools: Bash(gh *), Read, Write",
      expected: ["read_file", "write_file"],
      omitted: "Bash(gh *)",
    },
    {
      form: "array",
      declaration: "allowed-tools:\n  - Read\n  - Bash\n  - AskUserQuestion\n  - Glob",
      expected: ["ask_user_question", "bash", "read_file"],
      omitted: "Glob",
    },
  ])("converts native $form allowed-tools to supported Vibe names", async ({ declaration, expected, omitted }) => {
    const root = await makeTmpDir("vibe-setup-tools-")
    const repo = await makeFakeRepo(root, ["alpha"])
    const home = path.join(root, "home")
    await fs.writeFile(
      path.join(repo, "skills", "alpha", "SKILL.md"),
      `---\nname: alpha\ndescription: Alpha skill\n${declaration}\n---\n\nAlpha body.\n`,
    )

    const result = runSetup(["--repo-root", repo, "--vibe-home", home, "--no-link"], home)

    expect(result.code).toBe(0)
    const installed = await fs.readFile(path.join(repo, ".vibe-plugin", "skills", "alpha", "SKILL.md"), "utf8")
    expect(parseFrontmatter(installed).data["allowed-tools"]).toEqual(expected)
    expect(result.stderr + result.stdout).toContain(omitted)
  })

  test("qualifies packaged cross-skill invocations without rewriting paths", async () => {
    const root = await makeTmpDir("vibe-setup-references-")
    const repo = await makeFakeRepo(root)
    const home = path.join(root, "home")
    await fs.writeFile(
      path.join(repo, "skills", "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Alpha skill for beta\n---\n\nInvoke beta, `beta`, and `/beta`. Keep `skills/beta/SKILL.md`, `beta.md`, and `$SCRATCH_ROOT/beta`.\n\n`<footer>by beta</footer>`\n```sh\ncd /beta\n/beta\n```\n",
    )

    const result = runSetup(["--repo-root", repo, "--vibe-home", home, "--no-link"], home)

    expect(result.code).toBe(0)
    const installed = await fs.readFile(
      path.join(repo, ".vibe-plugin", "skills", "alpha", "SKILL.md"),
      "utf8",
    )
    expect(installed).toContain("name: alpha")
    expect(installed).toContain("description: Alpha skill for compound-engineering:beta")
    expect(installed).toContain("Invoke compound-engineering:beta, `compound-engineering:beta`, and `/compound-engineering:beta`")
    expect(installed).toContain("`skills/beta/SKILL.md`")
    expect(installed).toContain("`beta.md`")
    expect(installed).toContain("`$SCRATCH_ROOT/beta`")
    expect(installed).toContain("`<footer>by beta</footer>`")
    expect(installed).toContain("```sh\ncd /beta\n/compound-engineering:beta\n```")
  })

  test("keeps the previous owned tree when staged validation fails", async () => {
    const root = await makeTmpDir("vibe-setup-rollback-")
    const repo = await makeFakeRepo(root)
    const home = path.join(root, "home")
    const args = ["--repo-root", repo, "--vibe-home", home, "--no-link"]
    expect(runSetup(args, home).code).toBe(0)

    const skillsDest = path.join(repo, ".vibe-plugin", "skills")
    const installedSkill = path.join(skillsDest, "alpha", "SKILL.md")
    const original = await fs.readFile(installedSkill, "utf8")
    const outside = path.join(root, "outside.txt")
    await fs.writeFile(outside, "outside\n")
    await fs.symlink(outside, path.join(repo, "skills", "alpha", "escape"))

    const result = runSetup(args, home)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain("outside the plugin skills tree")
    expect(await fs.readFile(installedSkill, "utf8")).toBe(original)
    expect(await lstatOrNull(path.join(skillsDest, "alpha", "escape"))).toBeNull()
  })

  test("rejects an unknown --scope", async () => {
    const root = await makeTmpDir("vibe-setup-badscope-")
    const repo = await makeFakeRepo(root)
    const home = path.join(root, "home")

    const result = runSetup(["--repo-root", repo, "--vibe-home", home, "--scope", "bogus"], home)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Unknown --scope "bogus"')
  })

  test("fails when a skill directory is missing SKILL.md", async () => {
    const root = await makeTmpDir("vibe-setup-badskill-")
    const repo = await makeFakeRepo(root, ["alpha"])
    await fs.mkdir(path.join(repo, "skills", "broken"), { recursive: true })
    const home = path.join(root, "home")

    const result = runSetup(["--repo-root", repo, "--vibe-home", home], home)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain("skills/broken is missing SKILL.md")
  })
})
