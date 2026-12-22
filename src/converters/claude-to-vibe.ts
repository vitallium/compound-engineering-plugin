/**
 * Converter from Claude Code plugin format to Vibe CLI format
 *
 * Vibe CLI documentation:
 * - Skills: https://docs.mistral.ai/vibe/code/cli/skills
 * - Agents: https://docs.mistral.ai/vibe/code/cli/agents
 * - Agent Skills spec: https://agentskills.io/specification
 */

import { formatFrontmatter, parseFrontmatter } from "../utils/frontmatter"
import { transformContentForVibe } from "../utils/vibe-content"
import { filterSkillsByPlatform } from "../types/claude"
import type {
  ClaudeAgent,
  ClaudeCommand,
  ClaudeMcpServer,
  ClaudePlugin,
  ClaudeSkill,
} from "../types/claude"
import type { VibeAgent, VibeAgentConfig, VibeBundle, VibeMcpServer, VibeSkill, VibeSkillDir } from "../types/vibe"

// ============================================================================
// Conversion Options
// ============================================================================

export type ClaudeToVibeOptions = {
  /**
   * Agent type for converted agents: "agent" or "subagent"
   * Default: "agent"
   */
  agentType?: "agent" | "subagent"

  /**
   * Explicit model alias for agents. The caller must ensure this alias exists
   * in the user's Vibe configuration.
   * Default: undefined (uses Vibe CLI default)
   */
  defaultModel?: string

  /**
   * Default safety level for subagents. Primary agents use the approval policy
   * selected separately in Vibe, so this setting is omitted for them.
   * Default: "safe"
   */
  defaultSafety?: "safe" | "neutral" | "destructive" | "yolo"
}

type ResolvedVibeOptions = {
  agentType: "agent" | "subagent"
  defaultModel: string | undefined
  defaultSafety: "safe" | "neutral" | "destructive" | "yolo"
}

const DEFAULT_OPTIONS: ResolvedVibeOptions = {
  agentType: "agent",
  defaultModel: undefined,
  defaultSafety: "safe",
}

// ============================================================================
// Tool Name Mapping
// Maps CE/Claude tool names to Vibe CLI tool names
// ============================================================================

const TOOL_MAP: Record<string, string | readonly string[]> = {
  // File operations. Vibe's edit tool is named "edit", not search_replace.
  Read: "read_file",
  Write: "write_file",
  Edit: "edit",

  // Shell
  Bash: "bash",

  // Web
  WebFetch: "web_fetch",
  WebSearch: "web_search",
  "claude:web_search": "web_search",

  // Code-specific (Claude Code)
  "codex:edit": "edit",

  // Patching
  Patch: "edit",
  search_replace: "edit",
  patch: "edit",

  // Spawn returns immediately, so delegation also needs the wait route.
  Agent: ["agents.spawn", "self.wait"],
  Task: ["agents.spawn", "self.wait"],
  AskUserQuestion: "ask_user_question",
  ask_user_question: "ask_user_question",
}

// Tools that are not available in Vibe CLI
const DISABLED_TOOLS = new Set([
  "claude:list_resources",
  "claude:read_resource",
])

// The unified harness retires the legacy "grep" and "task" filter names.
// Grep has no read-only shell equivalent, so it is omitted rather than
// broadened to Bash. Delegation uses the explicit routes mapped above.
const VIBE_TOOLS = new Set([
  "agents.spawn", "ask_user_question", "bash", "edit", "read_file", "self.wait",
  "skill", "todo", "web_fetch", "web_search", "write_file",
])

/**
 * Convert a CE tool name to the Vibe routes needed to preserve its capability.
 */
function convertToolNames(ceTool: string): string[] {
  if (DISABLED_TOOLS.has(ceTool)) {
    return []
  }

  const mapped = TOOL_MAP[ceTool]
  if (mapped) return typeof mapped === "string" ? [mapped] : [...mapped]

  const nativeName = ceTool.toLowerCase()
  return VIBE_TOOLS.has(nativeName) ? [nativeName] : []
}

/**
 * Parse CE allowed-tools format and convert to Vibe CLI format.
 * Equivalent trailing-prefix Bash scopes become allowlists only for subagents,
 * whose agent files Vibe allows to carry them. Skill frontmatter and primary
 * agent files cannot enforce those scopes, so they remain fail-closed there.
 */
type ConvertedToolRestriction = {
  explicit: boolean
  tools: string[]
  scoped: Record<string, string[]>
  allowAll: string[]
  unsupported: string[]
}

/**
 * Vibe Bash allowlists are command prefixes. Preserve only Claude trailing-
 * prefix wildcards with equivalent semantics; exact-only, embedded-wildcard,
 * and empty-prefix rules cannot be represented without broadening the rule.
 */
function convertScopedBashPattern(scope: string): { pattern?: string; all: boolean } | null {
  const trimmed = scope.trim()
  if (trimmed === "*") return { all: true }

  const prefix = trimmed.endsWith(" *") || trimmed.endsWith(":*")
    ? trimmed.slice(0, -2).trimEnd()
    : null
  if (!prefix || prefix.includes("*")) return null
  return { pattern: prefix, all: false }
}

function splitToolDeclarations(value: string): string[] {
  const declarations: string[] = []
  let start = 0
  let depth = 0

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]
    if (character === "(") depth += 1
    if (character === ")" && depth > 0) depth -= 1
    if (character === "," && depth === 0) {
      declarations.push(value.slice(start, index).trim())
      start = index + 1
    }
  }
  declarations.push(value.slice(start).trim())
  return declarations.filter(Boolean)
}

function convertAllowedTools(
  ceAllowedTools: string | string[] | undefined,
  preserveScopedBash = false,
): ConvertedToolRestriction {
  if (ceAllowedTools === undefined) {
    return { explicit: false, tools: [], scoped: {}, allowAll: [], unsupported: [] }
  }

  const declarations = Array.isArray(ceAllowedTools)
    ? ceAllowedTools.flatMap(splitToolDeclarations)
    : splitToolDeclarations(ceAllowedTools)
  const tools: string[] = []
  const scoped: Record<string, string[]> = {}
  const allowAll: string[] = []
  const unsupported: string[] = []

  for (const declaration of declarations) {
    const scopedMatch = /^([^()]+)\(([\s\S]*)\)$/.exec(declaration)
    if (scopedMatch || declaration.includes("(")) {
      const toolName = scopedMatch?.[1].trim()
      const scope = scopedMatch?.[2].trim()
      const converted = toolName ? convertToolNames(toolName) : []
      const scopedPattern = preserveScopedBash && converted.length === 1 && converted[0] === "bash" && scope
        ? convertScopedBashPattern(scope)
        : null
      if (converted.length > 0 && scopedPattern) {
        tools.push(...converted)
        if (scopedPattern.all) {
          allowAll.push(...converted)
        } else if (scopedPattern.pattern) {
          scoped.bash = [...(scoped.bash ?? []), scopedPattern.pattern]
        }
      } else {
        unsupported.push(declaration)
      }
      continue
    }
    const converted = convertToolNames(declaration)
    if (converted.length > 0) {
      tools.push(...converted)
    } else {
      unsupported.push(declaration)
    }
  }

  return {
    explicit: true,
    tools: [...new Set(tools)].sort(),
    scoped: Object.fromEntries(
      Object.entries(scoped).map(([tool, patterns]) => [tool, [...new Set(patterns)]]),
    ),
    allowAll: [...new Set(allowAll)],
    unsupported,
  }
}

function warnForToolRestriction(
  artifact: string,
  restriction: ConvertedToolRestriction,
): boolean {
  if (!restriction.explicit) return false
  if (restriction.tools.length === 0) {
    const detail = restriction.unsupported.length > 0
      ? `no supported Vibe tool mapping exists for: ${restriction.unsupported.join(", ")}`
      : "the source allow-list is empty"
    console.warn(
      `Warning: skipping Vibe ${artifact}; ${detail}.`,
    )
    return true
  }
  if (restriction.unsupported.length === 0) return false
  console.warn(
    `Warning: Vibe ${artifact} omits unsupported or unrepresentable tool restrictions: ${restriction.unsupported.join(", ")}.`,
  )
  return false
}

// ============================================================================
// Name Normalization
// ============================================================================

const VIBE_SKILL_NAME_MAX_LENGTH = 64

/**
 * Normalize skill/agent name for Vibe CLI
 */
export function normalizeName(name: string): string {
  let normalized = name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .replace(/-+/g, "-")

  if (!/^[a-z]/.test(normalized)) {
    normalized = "ce-" + normalized
  }

  const originalLength = normalized.length
  if (normalized.length > VIBE_SKILL_NAME_MAX_LENGTH) {
    // Truncation can land on a hyphen; the Agent Skills name rule forbids a
    // trailing hyphen, so trim after cutting.
    normalized = normalized.slice(0, VIBE_SKILL_NAME_MAX_LENGTH).replace(/-+$/, "")
    console.warn(`Warning: skill/agent name "${name}" truncated from ${originalLength} to ${normalized.length} characters to fit Vibe CLI limits.`)
  }

  normalized = normalized.replace(/-+$/, "")
  if (!normalized) normalized = "ce"
  return normalized.replace(/-+/g, "-")
}

/**
 * Vibe requires a non-empty description of at most 1024 characters.
 */
function requireDescription(description: string | undefined, name: string): string {
  const value = description?.trim() || name
  const maxLength = 1024
  if (value.length > maxLength) {
    return value.slice(0, maxLength - 3) + "..."
  }
  return value
}

// ============================================================================
// Skill Conversion
// ============================================================================

function convertSkillToSkillDir(
  skill: ClaudeSkill,
  usedNames: Set<string>,
): VibeSkillDir | null {
  const name = normalizeName(skill.name)
  if (usedNames.has(name)) {
    console.warn(`Duplicate skill name: ${name} (from ${skill.name})`)
    return null
  }
  usedNames.add(name)

  return {
    name,
    sourceDir: skill.sourceDir,
  }
}

function convertCommandToSkill(
  command: ClaudeCommand,
  usedNames: Set<string>,
): VibeSkill | null {
  const name = normalizeName(command.name)
  if (usedNames.has(name)) {
    console.warn(`Duplicate command/skill name: ${name} (from ${command.name})`)
    return null
  }
  usedNames.add(name)

  const { data, body } = parseFrontmatter(command.body, command.sourcePath)

  // Transform the body content from Claude-specific to Vibe-compatible
  const transformedBody = transformContentForVibe(body)

  const frontmatter: Record<string, unknown> = {
    name,
    description: requireDescription(command.description || data.description as string | undefined, name),
    "user-invocable": command.userInvocable === false || data["user-invocable"] === false ? false : true,
  }
  if (command.disableModelInvocation === true || data["disable-model-invocation"] === true) {
    frontmatter["disable-model-invocation"] = true
  }

  // Vibe skill metadata has no model field. Model selection belongs to the
  // user's Vibe configuration, not converted skill frontmatter.
  const model = command.model || (data.model as string | undefined)
  if (model && model !== "inherit" && model !== "default") {
    console.warn(`Warning: omitting source model "${model}" from Vibe skill "${name}"; Vibe skills do not support model pins.`)
  }

  const allowedTools = convertAllowedTools(
    command.allowedTools ?? data["allowed-tools"] as string[] | string | undefined,
  )
  if (warnForToolRestriction(`skill "${name}"`, allowedTools)) {
    return null
  }
  if (allowedTools.tools.length > 0) {
    frontmatter["allowed-tools"] = allowedTools.tools
  }

  if (command.argumentHint || data["argument-hint"]) {
    frontmatter["argument-hint"] = command.argumentHint || data["argument-hint"]
  }

  return {
    name,
    content: formatFrontmatter(frontmatter, transformedBody),
  }
}

// ============================================================================
// Agent Conversion
// ============================================================================

function convertAgentToVibeAgent(
  agent: ClaudeAgent,
  options: ResolvedVibeOptions,
  usedNames: Set<string>,
): VibeAgent | null {
  const name = normalizeName(agent.name)
  if (usedNames.has(name)) {
    console.warn(`Duplicate agent name: ${name} (from ${agent.name})`)
    return null
  }
  usedNames.add(name)

  const { data, body } = parseFrontmatter(agent.body, agent.sourcePath)

  // Transform the body content from Claude-specific to Vibe-compatible
  const transformedBody = transformContentForVibe(body)

  const config: VibeAgentConfig = {
    agent_type: options.agentType,
    display_name: agent.name,
    description: requireDescription(agent.description || data.description as string | undefined, name),
  }
  if (options.agentType === "subagent") {
    config.safety = options.defaultSafety
  } else if (options.defaultSafety !== "safe") {
    console.warn(`Warning: Vibe primary agent "${name}" uses the separately selected approval policy; omitting defaultSafety "${options.defaultSafety}".`)
  }

  // Model aliases are user-configured in Vibe. Source identifiers cannot be
  // resolved reliably during conversion, so only an explicit defaultModel is
  // emitted; skill frontmatter has no supported model field at all.
  const model = agent.model || (data.model as string | undefined)
  if (model && model !== "inherit" && model !== "default") {
    console.warn(`Warning: omitting source model "${model}" from Vibe agent "${name}"; configure a Vibe model explicitly.`)
  }
  if (options.defaultModel) {
    config.active_model = options.defaultModel
  }

  const ceTools = agent.capabilities ?? data.capabilities as string[] | string | undefined
  const allowedTools = convertAllowedTools(ceTools, options.agentType === "subagent")
  if (warnForToolRestriction(`agent "${name}"`, allowedTools)) {
    return null
  }
  if (allowedTools.tools.length > 0) {
    config.enabled_tools = allowedTools.tools
  }
  const toolsWithScopedPermissions = new Set([
    ...Object.keys(allowedTools.scoped),
    ...allowedTools.allowAll,
  ])
  if (toolsWithScopedPermissions.size > 0) {
    config.tools = Object.fromEntries(
      [...toolsWithScopedPermissions].map((tool) => {
        const permission: "always" | "ask" = allowedTools.allowAll.includes(tool) ? "always" : "ask"
        return [
          tool,
          permission === "always"
            ? { permission }
            : { permission, allowlist: allowedTools.scoped[tool] ?? [] },
        ]
      }),
    )
  }

  config.system_prompt_id = name

  return {
    name,
    config,
    promptContent: transformedBody,
  }
}

function convertMcpServers(
  servers?: Record<string, ClaudeMcpServer>,
): VibeMcpServer[] | undefined {
  if (!servers || Object.keys(servers).length === 0) return undefined

  const result: VibeMcpServer[] = []

  for (const [name, server] of Object.entries(servers)) {
    const explicitType = server.type?.trim().toLowerCase()

    if (server.command) {
      if (explicitType && explicitType !== "stdio") {
        console.warn(`Warning: MCP server "${name}" declares unsupported transport "${server.type}" for a command-based server. Skipping.`)
        continue
      }

      result.push({
        name,
        transport: "stdio",
        command: server.command,
        args: server.args?.length ? server.args : undefined,
        env: server.env && Object.keys(server.env).length > 0 ? server.env : undefined,
      })
      continue
    }

    if (server.url) {
      const transport = explicitType === "streamable-http" ? "streamable-http" : "http"
      if (explicitType && explicitType !== "http" && explicitType !== "streamable-http") {
        console.warn(`Warning: MCP server "${name}" declares unsupported transport "${server.type}" for a URL-based server. Skipping.`)
        continue
      }

      result.push({
        name,
        transport,
        url: server.url,
        headers: server.headers && Object.keys(server.headers).length > 0 ? server.headers : undefined,
      })
      continue
    }

    console.warn(`Warning: MCP server "${name}" has no command or url. Skipping.`)
  }

  return result.length > 0 ? result : undefined
}

// ============================================================================
// Main Converter
// ============================================================================

/**
 * Convert a Claude Code plugin to Vibe CLI format
 */
export function convertClaudeToVibe(
  plugin: ClaudePlugin,
  options: ClaudeToVibeOptions = {},
): VibeBundle {
  const opts: ResolvedVibeOptions = { ...DEFAULT_OPTIONS, ...options }
  const usedNames = new Set<string>()

  const skillDirs: VibeSkillDir[] = []
  const skills = filterSkillsByPlatform(plugin.skills, "vibe")

  for (const skill of skills) {
    const converted = convertSkillToSkillDir(skill, usedNames)
    if (converted) {
      skillDirs.push(converted)
    }
  }

  const generatedSkills: VibeSkill[] = []
  for (const command of plugin.commands) {
    const converted = convertCommandToSkill(command, usedNames)
    if (converted) {
      generatedSkills.push(converted)
    }
  }

  const agents: VibeAgent[] = []
  for (const agent of plugin.agents) {
    const converted = convertAgentToVibeAgent(agent, opts, usedNames)
    if (converted) {
      agents.push(converted)
    }
  }

  const mcpServers = convertMcpServers(plugin.mcpServers)

  if (plugin.hooks && Object.keys(plugin.hooks.hooks).length > 0) {
    console.warn("Warning: Vibe hook conversion is not implemented; Claude hooks were omitted.")
  }

  return {
    pluginName: plugin.manifest.name,
    agents,
    generatedSkills,
    skillDirs,
    mcpServers,
  }
}

// ============================================================================
// Content Transformation
// ============================================================================

/**
 * Transform CE skill content for Vibe CLI
 */
export function transformSkillContentForVibe(
  content: string,
  sourcePath?: string,
  normalizedName?: string,
): string {
  const { data, body } = parseFrontmatter(content, sourcePath)

  // Transform the body content from Claude-specific to Vibe-compatible
  const transformedBody = transformContentForVibe(body)
  const name = normalizedName ?? normalizeName(String(data.name ?? "skill"))

  const newFrontmatter: Record<string, unknown> = {
    name,
    description: requireDescription(data.description as string | undefined, name),
    "user-invocable": data["user-invocable"] === false ? false : true,
  }
  if (data["disable-model-invocation"] === true) {
    newFrontmatter["disable-model-invocation"] = true
  }

  for (const field of ["argument-hint", "license", "compatibility", "metadata"] as const) {
    if (data[field] !== undefined) {
      newFrontmatter[field] = data[field]
    }
  }

  const model = data.model as string | undefined
  if (model && model !== "inherit" && model !== "default") {
    console.warn(`Warning: omitting source model "${model}" from Vibe skill "${name}"; Vibe skills do not support model pins.`)
  }

  const allowedTools = convertAllowedTools(
    data["allowed-tools"] as string[] | string | undefined,
  )
  warnForToolRestriction(`skill content${sourcePath ? ` at ${sourcePath}` : ""}`, allowedTools)
  if (allowedTools.tools.length > 0) {
    newFrontmatter["allowed-tools"] = allowedTools.tools
  }

  return formatFrontmatter(newFrontmatter, transformedBody)
}

/**
 * A Vibe skill with an explicit tool allow-list is safe to emit only when at
 * least one whole-tool permission remains after conversion.
 */
export function canConvertSkillContentForVibe(content: string, sourcePath?: string): boolean {
  const { data } = parseFrontmatter(content, sourcePath)
  const restriction = convertAllowedTools(data["allowed-tools"] as string[] | string | undefined)
  return !restriction.explicit || restriction.tools.length > 0
}
