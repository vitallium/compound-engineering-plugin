import { splitFencedBlocks } from "./vibe-content"

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function splitFrontmatter(content: string): { frontmatter: string; body: string } {
  const lines = content.split(/(?<=\n)/)
  if (lines[0]?.trim() !== "---") return { frontmatter: "", body: content }

  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === "---") {
      return {
        frontmatter: lines.slice(0, index + 1).join(""),
        body: lines.slice(index + 1).join(""),
      }
    }
  }
  return { frontmatter: "", body: content }
}

function mapOutsideInlineCode(text: string, transform: (segment: string) => string): string {
  return text
    .split(/(`[^`\n]+`)/g)
    .map((segment, index) => index % 2 === 1 ? segment : transform(segment))
    .join("")
}

/**
 * Qualify skill references for a native Vibe plugin. Frontmatter names, paths,
 * and literal code examples stay unchanged; prose and actual invocation forms
 * use the registered <plugin>:<skill> name.
 */
export function qualifyVibeNativeSkillReferences(
  content: string,
  skillNames: string[],
  pluginName = "compound-engineering",
): string {
  const names = [...new Set(skillNames)]
    .filter(Boolean)
    .sort((left, right) => right.length - left.length)
    .map(escapeRegExp)
  if (names.length === 0) return content

  const namePattern = names.join("|")
  const qualified = (name: string) => `${pluginName}:${name}`
  const plainReference = new RegExp(
    `(?<![\\w$./:-])(${namePattern})(?![\\w/-]|\\.[A-Za-z0-9]+)`,
    "g",
  )
  const inlineInvocation = new RegExp(
    `^(\\s*(?:skill\\s*[=:(]\\s*)?)(${namePattern})(?=\\s|$)`,
  )
  const structuredSkill = new RegExp(`\\b(skill\\s*[=:]\\s*)(${namePattern})\\b`, "g")
  const structuredCall = new RegExp(`\\b(Skill\\s*\\(\\s*)(${namePattern})(?=\\s*\\))`, "g")
  const inlineSlash = new RegExp(
    `^(\\s*)(/skill:|/)(${namePattern})(?=[\\s\`.,;!?)\\]]|$)`,
  )
  const lineStartSlash = new RegExp(
    `^(\\s*(?:[-*+]\\s+|\\d+[.)]\\s+|>\\s*)*)(/skill:|/)(${namePattern})(?=[\\s\`.,;!?)\\]]|$)`,
  )
  const frontmatterSlash = new RegExp(
    `(?<![\\w./:-])(/skill:|/)(${namePattern})(?=[\\s\`.,;!?)\\]]|$)`,
    "g",
  )

  const qualifyPlain = (text: string) => text.replace(
    plainReference,
    (_match, name: string) => qualified(name),
  )
  const qualifyInlineCode = (text: string) => text.replace(/`([^`\n]+)`/g, (match, inner: string) => {
    let updated = inner.replace(
      inlineSlash,
      (_call, space: string, prefix: string, name: string) => `${space}${prefix}${qualified(name)}`,
    )
    updated = updated.replace(
      inlineInvocation,
      (_call, prefix: string, name: string) => `${prefix}${qualified(name)}`,
    )
    updated = updated.replace(
      structuredCall,
      (_call, prefix: string, name: string) => `${prefix}${qualified(name)}`,
    )
    return updated === inner ? match : `\`${updated}\``
  })
  const qualifyLineStartSlashes = (text: string) => text
    .split(/(?<=\n)/)
    .map((line) => line.replace(
      lineStartSlash,
      (_call, prefix: string, slash: string, name: string) => `${prefix}${slash}${qualified(name)}`,
    ))
    .join("")
  const qualifyProse = (text: string) => {
    const withInvocations = qualifyInlineCode(qualifyLineStartSlashes(text))
    return mapOutsideInlineCode(withInvocations, (segment) => {
      const structured = segment
        .replace(structuredSkill, (_match, prefix: string, name: string) => `${prefix}${qualified(name)}`)
        .replace(structuredCall, (_match, prefix: string, name: string) => `${prefix}${qualified(name)}`)
      return qualifyPlain(structured)
    })
  }
  const qualifyFence = (text: string) => qualifyInlineCode(qualifyLineStartSlashes(text))

  const { frontmatter, body } = splitFrontmatter(content)
  const transformedFrontmatter = frontmatter
    .split(/(?<=\n)/)
    .map((line) => {
      if (/^name\s*:/.test(line)) return line
      const withSlashes = line.replace(
        frontmatterSlash,
        (_match, prefix: string, name: string) => `${prefix}${qualified(name)}`,
      )
      return qualifyProse(withSlashes)
    })
    .join("")
  const transformedBody = splitFencedBlocks(body)
    .map((segment) => segment.isFence ? qualifyFence(segment.text) : qualifyProse(segment.text))
    .join("\n")

  return transformedFrontmatter + transformedBody
}
