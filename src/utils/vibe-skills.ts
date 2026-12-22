import { existsSync, readdirSync, statSync } from "node:fs"
import path from "node:path"

export function listVibeSkillDirectories(
  skillsRoot: string,
  options: { requireSkillFile?: boolean } = {},
): string[] {
  if (!existsSync(skillsRoot)) return []
  const requireSkillFile = options.requireSkillFile ?? true
  return readdirSync(skillsRoot, { withFileTypes: true })
    .flatMap((entry) => {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) return []
      const directory = path.join(skillsRoot, entry.name)
      try {
        if (!statSync(directory).isDirectory()) return []
        if (requireSkillFile && !existsSync(path.join(directory, "SKILL.md"))) return []
        return [entry.name]
      } catch {
        return []
      }
    })
    .sort()
}
