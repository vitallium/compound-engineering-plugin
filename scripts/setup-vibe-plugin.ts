#!/usr/bin/env bun
/**
 * Set up and install the native Vibe plugin (.vibe-plugin/).
 *
 * 1. Generates .vibe-plugin/skills/ as a self-contained copy of the shared
 *    skills/ tree. Native Vibe plugin skills are namespaced, so invocation-
 *    shaped cross-skill references are qualified during the copy. The copy is
 *    staged and validated before it replaces the previous generated tree.
 * 2. Links the plugin into Vibe's plugin directory as a symlink:
 *      user scope (default): <vibe-home>/plugins/compound-engineering
 *      project scope:        <repo>/.vibe/plugins/compound-engineering
 *    where <vibe-home> is --vibe-home, else $VIBE_HOME, else ~/.vibe.
 *
 * Existing entries at the link path are never overwritten: an identical
 * symlink is reported as already linked, anything else is left untouched
 * with a warning. An existing skills tree is replaced only when its ownership
 * marker identifies this checkout, or when it is a byte-identical legacy copy.
 *
 * Usage: bun run vibe:setup [-- --scope user|project] [--vibe-home <path>]
 *                           [--no-link] [--repo-root <path>]
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { expandHome, resolveVibeHome } from "../src/utils/resolve-home"
import { formatFrontmatter, parseFrontmatter } from "../src/utils/frontmatter"
import { qualifyVibeNativeSkillReferences } from "../src/utils/vibe-native"
import { listVibeSkillDirectories } from "../src/utils/vibe-skills"
import { convertAllowedTools } from "../src/converters/claude-to-vibe"

const PLUGIN_NAME = "compound-engineering"
const OWNER = "compound-engineering-vibe-setup"
const OWNERSHIP_MARKER = ".compound-engineering-vibe-setup.json"

const { values } = parseArgs({
  options: {
    scope: { type: "string", default: "user" },
    "vibe-home": { type: "string" },
    "no-link": { type: "boolean", default: false },
    "repo-root": { type: "string" },
    help: { type: "boolean", default: false },
  },
})

function lstatOrNull(target: string) {
  try {
    return lstatSync(target)
  } catch {
    return null
  }
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
}

function sameDirectory(source: string, destination: string): boolean {
  const sourceEntries = readdirSync(source, { withFileTypes: true })
    .filter((entry) => entry.name !== ".DS_Store")
    .map((entry) => entry.name)
    .sort()
  const destinationEntries = readdirSync(destination, { withFileTypes: true })
    .filter((entry) => entry.name !== ".DS_Store")
    .map((entry) => entry.name)
    .sort()
  if (JSON.stringify(sourceEntries) !== JSON.stringify(destinationEntries)) return false

  return sourceEntries.every((name) => {
    const sourcePath = path.join(source, name)
    const destinationPath = path.join(destination, name)
    const sourceStat = lstatSync(sourcePath)
    const destinationStat = lstatSync(destinationPath)
    if (sourceStat.isSymbolicLink() || destinationStat.isSymbolicLink()) {
      return sourceStat.isSymbolicLink() && destinationStat.isSymbolicLink()
        && readlinkSync(sourcePath) === readlinkSync(destinationPath)
    }
    if (sourceStat.isDirectory() || destinationStat.isDirectory()) {
      return sourceStat.isDirectory() && destinationStat.isDirectory()
        && sameDirectory(sourcePath, destinationPath)
    }
    return sourceStat.isFile() && destinationStat.isFile()
      && readFileSync(sourcePath).equals(readFileSync(destinationPath))
  })
}

function isExactLegacyCopy(sourceSkills: string, destination: string, skillNames: string[]): boolean {
  const entries = readdirSync(destination, { withFileTypes: true })
  if (entries.some((entry) => !entry.isDirectory())) return false
  const names = entries.map((entry) => entry.name).sort()
  if (JSON.stringify(names) !== JSON.stringify([...skillNames].sort())) return false
  return skillNames.every((name) => sameDirectory(
    path.join(sourceSkills, name),
    path.join(destination, name),
  ))
}

function hasReplaceOwnership(
  sourceSkills: string,
  destination: string,
  skillNames: string[],
  repoRoot: string,
): boolean {
  const stat = lstatOrNull(destination)
  if (!stat) return true
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false

  try {
    const marker = JSON.parse(readFileSync(path.join(destination, OWNERSHIP_MARKER), "utf8")) as {
      owner?: string
      version?: number
      repoRoot?: string
    }
    if (marker.owner !== OWNER || marker.version !== 1 || typeof marker.repoRoot !== "string") {
      return false
    }
    return path.resolve(marker.repoRoot) === path.resolve(repoRoot)
  } catch {
    return isExactLegacyCopy(sourceSkills, destination, skillNames)
  }
}

function validateStagedTree(stage: string, skillNames: string[]): void {
  for (const name of skillNames) {
    const skillPath = path.join(stage, name, "SKILL.md")
    if (!existsSync(skillPath) || !lstatSync(skillPath).isFile()) {
      throw new Error(`Staged skill ${name} is missing SKILL.md`)
    }
  }

  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        const resolved = realpathSync(target)
        if (!isInside(realpathSync(stage), resolved)) {
          throw new Error(`Staged symlink resolves outside the plugin skills tree: ${target}`)
        }
      } else if (entry.isDirectory()) {
        walk(target)
      }
    }
  }
  walk(stage)
}

function transformNativeMarkdown(content: string, sourcePath: string, skillNames: string[]): string {
  const { data, body } = parseFrontmatter(content, sourcePath)
  const restriction = convertAllowedTools(data["allowed-tools"] as string | string[] | undefined)
  if (restriction.explicit && restriction.tools.length === 0) {
    throw new Error(`Cannot convert ${sourcePath}: no supported whole-tool mapping remains`)
  }
  if (restriction.unsupported.length > 0) {
    console.warn(`Warning: Vibe native skill ${sourcePath} omits unsupported or unrepresentable tool restrictions: ${restriction.unsupported.join(", ")}.`)
  }
  if (restriction.tools.length > 0) {
    data["allowed-tools"] = restriction.tools
  } else {
    delete data["allowed-tools"]
  }
  return qualifyVibeNativeSkillReferences(formatFrontmatter(data, body), skillNames, PLUGIN_NAME)
}

function stageSkillTree(
  sourceSkills: string,
  stage: string,
  skillNames: string[],
  repoRoot: string,
): void {
  const copyEntry = (source: string, destination: string, followTopLevelSymlink = false) => {
    const stat = followTopLevelSymlink ? statSync(source) : lstatSync(source)
    if (stat.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), destination)
      return
    }
    if (stat.isDirectory()) {
      mkdirSync(destination, { recursive: true })
      for (const entry of readdirSync(source, { withFileTypes: true })) {
        if (entry.name === ".DS_Store") continue
        copyEntry(path.join(source, entry.name), path.join(destination, entry.name))
      }
      return
    }
    if (!stat.isFile()) {
      throw new Error(`Unsupported file type in skills tree: ${source}`)
    }
    if (source.endsWith(".md")) {
      const content = readFileSync(source, "utf8")
      writeFileSync(destination, transformNativeMarkdown(content, source, skillNames))
    } else {
      copyFileSync(source, destination)
    }
  }

  mkdirSync(stage, { recursive: true })
  for (const name of skillNames) {
    copyEntry(path.join(sourceSkills, name), path.join(stage, name), true)
  }
  writeFileSync(path.join(stage, OWNERSHIP_MARKER), `${JSON.stringify({
    owner: OWNER,
    version: 1,
    repoRoot: path.resolve(repoRoot),
  }, null, 2)}\n`)
  validateStagedTree(stage, skillNames)
}

function replaceStagedTree(stage: string, destination: string): void {
  const backupRoot = lstatOrNull(destination)
    ? mkdtempSync(path.join(path.dirname(destination), ".skills-backup-"))
    : null
  const backupPath = backupRoot ? path.join(backupRoot, "previous") : null
  let movedExisting = false
  let completed = false

  try {
    if (backupPath) {
      renameSync(destination, backupPath)
      movedExisting = true
    }
    renameSync(stage, destination)
    completed = true
  } catch (error) {
    if (movedExisting && backupPath && !lstatOrNull(destination) && lstatOrNull(backupPath)) {
      try {
        renameSync(backupPath, destination)
        completed = true
      } catch (rollbackError) {
        throw new Error(
          `${(error as Error).message}; rollback also failed: ${(rollbackError as Error).message}. Previous tree retained at ${backupPath}`,
        )
      }
    }
    throw error
  } finally {
    if (lstatOrNull(stage)) rmSync(stage, { recursive: true, force: true })
    // Only a proven install or restored original makes the backup disposable.
    // Every uncertain outcome retains it rather than risking user data.
    if (backupRoot && completed) {
      rmSync(backupRoot, { recursive: true, force: true })
    }
  }
}

function main(): void {
  if (values.help) {
    console.log("Usage: bun run vibe:setup [-- --scope user|project] [--vibe-home <path>] [--no-link] [--repo-root <path>]")
    return
  }

  const scope = values.scope
  if (scope !== "user" && scope !== "project") {
    throw new Error(`Unknown --scope "${scope}". Use "user" (default) or "project".`)
  }

  const repoRoot = values["repo-root"]
    ? path.resolve(expandHome(values["repo-root"]))
    : path.join(import.meta.dir, "..")
  const vibeHome = resolveVibeHome(values["vibe-home"] ? expandHome(values["vibe-home"]) : undefined)
  const skillsSource = path.join(repoRoot, "skills")
  const vibePluginDir = path.join(repoRoot, ".vibe-plugin")
  const skillsDest = path.join(vibePluginDir, "skills")

  if (!existsSync(skillsSource)) {
    throw new Error(`Source skills directory not found: ${skillsSource}`)
  }

  const skillNames = listVibeSkillDirectories(skillsSource, { requireSkillFile: false })
  if (skillNames.length === 0) {
    throw new Error(`No skill directories found in ${skillsSource}`)
  }
  for (const name of skillNames) {
    if (!existsSync(path.join(skillsSource, name, "SKILL.md"))) {
      throw new Error(`skills/${name} is missing SKILL.md`)
    }
  }

  if (!hasReplaceOwnership(skillsSource, skillsDest, skillNames, repoRoot)) {
    throw new Error(`Existing ${skillsDest} is not owned by this setup; leaving it untouched. Move it aside manually to regenerate it.`)
  }

  mkdirSync(vibePluginDir, { recursive: true })
  const stage = mkdtempSync(path.join(vibePluginDir, ".skills-stage-"))
  try {
    stageSkillTree(skillsSource, stage, skillNames, repoRoot)
    replaceStagedTree(stage, skillsDest)
  } catch (error) {
    if (lstatOrNull(stage)) rmSync(stage, { recursive: true, force: true })
    throw error
  }

  console.log(`Vibe plugin skills copied: ${skillNames.length} skills -> ${path.relative(repoRoot, skillsDest)}`)
  console.log(`Plugin ready at: ${path.relative(repoRoot, vibePluginDir)}`)

  if (values["no-link"]) {
    console.log("Skipping plugin link (--no-link). Link manually with:")
    console.log(`  mkdir -p <plugins-dir> && ln -s "${vibePluginDir}" <plugins-dir>/${PLUGIN_NAME}`)
    return
  }

  const pluginsDir = scope === "project"
    ? path.join(repoRoot, ".vibe", "plugins")
    : path.join(vibeHome, "plugins")
  const linkPath = path.join(pluginsDir, PLUGIN_NAME)
  mkdirSync(pluginsDir, { recursive: true })

  const existing = lstatOrNull(linkPath)
  if (existing) {
    if (existing.isSymbolicLink()) {
      const current = path.resolve(path.dirname(linkPath), readlinkSync(linkPath))
      if (current === vibePluginDir) {
        console.log(`Already linked (${scope} scope): ${linkPath} -> ${vibePluginDir}`)
      } else {
        console.warn(`Warning: ${linkPath} is a symlink to ${current}, not this checkout; leaving it untouched.`)
        console.warn(`To point it here instead: ln -sfn "${vibePluginDir}" "${linkPath}"`)
      }
    } else {
      console.warn(`Warning: ${linkPath} exists and is not a symlink; leaving it untouched.`)
      console.warn(`To install alongside manually: ln -s "${vibePluginDir}" "${linkPath}" (after moving that entry)`)
    }
  } else {
    try {
      symlinkSync(vibePluginDir, linkPath, process.platform === "win32" ? "junction" : "dir")
      console.log(`Linked plugin (${scope} scope): ${linkPath} -> ${vibePluginDir}`)
    } catch (error) {
      throw new Error(`Failed to create symlink ${linkPath}: ${(error as Error).message}. Link manually: mkdir -p "${pluginsDir}" && ln -s "${vibePluginDir}" "${linkPath}"`)
    }
  }

  if (scope === "project") {
    console.log("Note: project-scope plugins load only in trusted folders (vibe --trust or /trusted-folders).")
  }
  console.log("Next: in a running Vibe session run /reload-plugins (or start a new session),")
  console.log("then check /plugins -- compound-engineering should list all skills under Components.")
  console.log(`Invoke a skill as /${PLUGIN_NAME}:<skill-name>, e.g. /${PLUGIN_NAME}:ce-plan`)
}

try {
  main()
} catch (error) {
  console.error((error as Error).message)
  process.exitCode = 1
}
