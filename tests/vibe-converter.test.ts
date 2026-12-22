import { describe, expect, spyOn, test } from "bun:test"
import { convertClaudeToVibe, transformSkillContentForVibe } from "../src/converters/claude-to-vibe"
import type { ClaudePlugin } from "../src/types/claude"
import { parseFrontmatter } from "../src/utils/frontmatter"

const fixturePlugin: ClaudePlugin = {
  root: "/tmp/plugin",
  manifest: { name: "fixture", version: "1.0.0" },
  agents: [
    {
      name: "Security Reviewer",
      description: "Security-focused agent",
      capabilities: ["Read"],
      body: "Focus on vulnerabilities.",
      sourcePath: "/tmp/plugin/agents/security-reviewer.md",
    },
  ],
  commands: [
    {
      name: "workflows:plan",
      description: "Planning command",
      argumentHint: "[FOCUS]",
      allowedTools: ["Read", "Bash"],
      body: "Plan the work.",
      sourcePath: "/tmp/plugin/commands/workflows/plan.md",
    },
  ],
  skills: [
    {
      name: "existing-skill",
      description: "Existing skill",
      sourceDir: "/tmp/plugin/skills/existing-skill",
      skillPath: "/tmp/plugin/skills/existing-skill/SKILL.md",
    },
  ],
  hooks: undefined,
  mcpServers: {
    local: { type: "stdio", command: "echo", args: ["hello"], env: { TOKEN: "secret" } },
    remote: { type: "streamable-http", url: "https://example.com/mcp", headers: { Authorization: "Bearer x" } },
  },
}

describe("convertClaudeToVibe", () => {
  test("converts agents, commands, skills, and MCP servers into a writer-ready bundle", () => {
    const bundle = convertClaudeToVibe(fixturePlugin, {
      agentType: "subagent",
      defaultSafety: "neutral",
    })

    expect(bundle.pluginName).toBe("fixture")
    expect(bundle.skillDirs).toHaveLength(1)
    expect(bundle.generatedSkills).toHaveLength(1)
    expect(bundle.agents).toHaveLength(1)
    expect(bundle.mcpServers).toEqual([
      {
        name: "local",
        transport: "stdio",
        command: "echo",
        args: ["hello"],
        env: { TOKEN: "secret" },
      },
      {
        name: "remote",
        transport: "streamable-http",
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer x" },
      },
    ])
  })

  test("generated skills preserve description, argument-hint, and converted allowed tools", () => {
    const bundle = convertClaudeToVibe(fixturePlugin)
    const skill = bundle.generatedSkills[0]

    expect(skill.name).toBe("workflows-plan")
    expect(skill.content).toContain("description: Planning command")
    expect(skill.content).toContain('argument-hint: "[FOCUS]"')
    expect(skill.content).toContain("- read_file")
    expect(skill.content).toContain("- bash")
  })

  test("filters skills for Vibe and fails closed on unrepresentable tool restrictions", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      commands: [{
        ...fixturePlugin.commands[0],
        allowedTools: ["Bash(git status)"],
      }],
      agents: [{
        ...fixturePlugin.agents[0],
        capabilities: ["Bash(git status)"],
        model: "claude-sonnet-4-20250514",
      }],
      skills: [
        ...fixturePlugin.skills,
        {
          name: "codex-only",
          sourceDir: "/tmp/plugin/skills/codex-only",
          skillPath: "/tmp/plugin/skills/codex-only/SKILL.md",
          ce_platforms: ["codex"],
        },
      ],
      hooks: { hooks: { PreToolUse: [] } },
    })

    expect(bundle.skillDirs.map((skill) => skill.name)).toEqual(["existing-skill"])
    expect(bundle.generatedSkills).toEqual([])
    expect(bundle.agents).toEqual([])
    expect(warn).toHaveBeenCalledTimes(4)
    warn.mockRestore()
  })

  test("keeps only exact tool mappings and omits source Claude models", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      commands: [{
        ...fixturePlugin.commands[0],
        allowedTools: ["Read", "Bash(git status)"],
      }],
      agents: [{
        ...fixturePlugin.agents[0],
        capabilities: ["Read", "Bash(git status)"],
        model: "claude-sonnet-4-20250514",
      }],
    })

    expect(bundle.generatedSkills[0]?.content).toContain("- read_file")
    expect(bundle.generatedSkills[0]?.content).not.toContain("- bash")
    expect(bundle.agents[0]?.config.enabled_tools).toEqual(["read_file"])
    expect(bundle.agents[0]?.config.active_model).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(3)
    warn.mockRestore()
  })

  test("skips empty explicit tool restrictions and uses only an explicit model default", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const emptyRestrictions = convertClaudeToVibe({
      ...fixturePlugin,
      commands: [{ ...fixturePlugin.commands[0], allowedTools: [] }],
      agents: [{ ...fixturePlugin.agents[0], capabilities: [] }],
    })
    const models = convertClaudeToVibe({
      ...fixturePlugin,
      agents: [
        { ...fixturePlugin.agents[0], model: "claude-sonnet-4-20250514" },
        { ...fixturePlugin.agents[0], name: "Vibe Reviewer", model: "codestral" },
      ],
    }, { defaultModel: "configured-model" })

    expect(emptyRestrictions.generatedSkills).toEqual([])
    expect(emptyRestrictions.agents).toEqual([])
    expect(models.agents[0]?.config.active_model).toBe("configured-model")
    expect(models.agents[1]?.config.active_model).toBe("configured-model")
    expect(warn).toHaveBeenCalledTimes(4)
    warn.mockRestore()
  })

  test("copied skill frontmatter preserves explicit user-invocable false", () => {
    const content = transformSkillContentForVibe(`---
name: agent-only-skill
description: Agent-only skill
user-invocable: false
---

Use AskUserQuestion.
`)

    expect(content).toContain("user-invocable: false")
    expect(content).toContain("ask_user_question")
  })

  test("preserves structured skill metadata as YAML mappings", () => {
    const content = transformSkillContentForVibe(`---
name: metadata-skill
description: Metadata skill
metadata:
  owner: ce
  nested:
    key: value
  tags:
    - one
    - two
---

Body.
`)

    const parsed = parseFrontmatter(content)
    expect(parsed.data.metadata).toEqual({
      owner: "ce",
      nested: { key: "value" },
      tags: ["one", "two"],
    })
    expect(parsed.body.trim()).toBe("Body.")
  })

  test("duplicate normalized names are skipped deterministically", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})

    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      commands: [
        fixturePlugin.commands[0],
        {
          ...fixturePlugin.commands[0],
          name: "workflows-plan",
          sourcePath: "/tmp/plugin/commands/workflows-plan.md",
        },
      ],
    })

    expect(bundle.generatedSkills).toHaveLength(1)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  test("unsupported MCP server shapes warn and skip instead of silently leaking through", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})

    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      mcpServers: {
        broken: { type: "sse", url: "https://example.com/mcp" },
        empty: {},
      },
    })

    expect(bundle.mcpServers).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  describe("parsed command fields", () => {
    test("serializes complex parsed fields and transforms the body", () => {
      const bundle = convertClaudeToVibe({
        ...fixturePlugin,
        commands: [
          {
            name: "complex-command",
            description: "Command with complex frontmatter",
            argumentHint: "[ARG]",
            allowedTools: ["Read", "Write"],
            body: "This is the body content.",
            sourcePath: "/tmp/plugin/commands/complex.md",
          },
        ],
      })

      const skill = bundle.generatedSkills[0]
      expect(skill.content).toContain("description: Command with complex frontmatter")
      expect(skill.content).toContain('argument-hint: "[ARG]"')
      expect(skill.content).toContain("- read_file")
      expect(skill.content).toContain("- write_file")
      expect(skill.content).toContain("This is the body content.")
    })

    test("quotes parsed descriptions containing colons", () => {
      const bundle = convertClaudeToVibe({
        ...fixturePlugin,
        commands: [
          {
            name: "colon-test",
            description: "Value: with multiple: colons",
            body: "Body here.",
            sourcePath: "/tmp/plugin/commands/colon.md",
          },
        ],
      })

      const skill = bundle.generatedSkills[0]
      expect(skill.content).toContain('description: "Value: with multiple: colons"')
      expect(skill.content).toContain("Body here.")
    })
  })

  test("omits unresolvable source model identifiers from agents and skills", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      agents: [
        {
          ...fixturePlugin.agents[0],
          model: "claude-3-sonnet-20240229",
        },
      ],
      commands: [
        {
          ...fixturePlugin.commands[0],
          model: "claude-3-haiku",
        },
      ],
    })

    expect(bundle.agents[0]?.config.active_model).toBeUndefined()
    expect(bundle.generatedSkills[0]?.content).not.toContain("model:")
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  test("does not pass through unverified non-Claude model identifiers", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      agents: [
        {
          ...fixturePlugin.agents[0],
          model: "codestral",
        },
      ],
      commands: [
        {
          ...fixturePlugin.commands[0],
          model: "configured-model",
        },
      ],
    })

    expect(bundle.agents[0]?.config.active_model).toBeUndefined()
    expect(bundle.generatedSkills[0]?.content).not.toContain("model:")
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  test("keeps disable-model-invocation independent from user-invocable", () => {
    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      commands: [
        {
          ...fixturePlugin.commands[0],
          disableModelInvocation: true,
        },
      ],
    })

    expect(bundle.generatedSkills[0]?.content).toContain("disable-model-invocation: true")
    expect(bundle.generatedSkills[0]?.content).toContain("user-invocable: true")
  })

  test("preserves user-invocable false without disabling model invocation", () => {
    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      commands: [{
        ...fixturePlugin.commands[0],
        userInvocable: false,
      }],
    })

    expect(bundle.generatedSkills[0]?.content).toContain("user-invocable: false")
    expect(bundle.generatedSkills[0]?.content).not.toContain("disable-model-invocation")
  })

  test("warns when skill name exceeds 64 characters", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const longName = "a".repeat(70)

    convertClaudeToVibe({
      ...fixturePlugin,
      commands: [
        {
          ...fixturePlugin.commands[0],
          name: longName,
          sourcePath: "/tmp/plugin/commands/long.md",
        },
      ],
    })

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("truncated from 70 to 64 characters")
    )
    warn.mockRestore()
  })

  test("emits only available Vibe tool names without broadening capabilities", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      commands: [
        {
          ...fixturePlugin.commands[0],
          allowedTools: ["Edit", "List", "Glob", "Patch", "WebSearch"],
          sourcePath: "/tmp/plugin/commands/test.md",
        },
      ],
    })

    const skill = bundle.generatedSkills[0]
    expect(skill?.content).toContain("- edit")
    expect(skill?.content).toContain("- web_search")
    expect(skill?.content).not.toContain("- bash")
    expect(skill?.content).not.toContain("search_replace")
    expect(skill?.content).not.toContain("- list")
    expect(skill?.content).not.toContain("- patch")
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("List, Glob"))
    warn.mockRestore()
  })

  test("skips a skill when only unsupported tool mappings remain", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      commands: [{
        ...fixturePlugin.commands[0],
        allowedTools: ["List", "Glob"],
      }],
    })

    expect(bundle.generatedSkills).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("skipping Vibe skill"))
    warn.mockRestore()
  })

  test("maps delegation to the live spawn and wait routes", () => {
    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      commands: [
        {
          ...fixturePlugin.commands[0],
          allowedTools: ["Agent", "AskUserQuestion"],
          sourcePath: "/tmp/plugin/commands/delegate.md",
        },
      ],
    })

    const skill = bundle.generatedSkills[0]
    expect(skill?.content).toContain("- agents.spawn")
    expect(skill?.content).toContain("- self.wait")
    expect(skill?.content).toContain("- ask_user_question")
    expect(skill?.content).not.toContain("- task")
  })

  test("omits retired grep and task filter names without broadening access", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      commands: [{
        ...fixturePlugin.commands[0],
        allowedTools: ["Read", "Grep", "grep", "task"],
      }],
      agents: [{
        ...fixturePlugin.agents[0],
        capabilities: ["Read", "Grep", "grep", "task"],
      }],
    })

    expect(bundle.generatedSkills[0]?.content).toContain("- read_file")
    expect(bundle.generatedSkills[0]?.content).not.toContain("- grep")
    expect(bundle.generatedSkills[0]?.content).not.toContain("- task")
    expect(bundle.generatedSkills[0]?.content).not.toContain("- bash")
    expect(bundle.agents[0]?.config.enabled_tools).toEqual(["read_file"])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Grep, grep, task"))
    warn.mockRestore()
  })

  test("skips artifacts whose only remaining tool is retired Grep", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      commands: [{ ...fixturePlugin.commands[0], allowedTools: ["Grep"] }],
      agents: [{ ...fixturePlugin.agents[0], capabilities: ["Grep"] }],
    })

    expect(bundle.generatedSkills).toEqual([])
    expect(bundle.agents).toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no supported Vibe tool mapping exists for: Grep"))
    warn.mockRestore()
  })

  test("truncating a long name never leaves a trailing hyphen", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const longName = "a".repeat(63) + "-zz"
    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      commands: [
        {
          ...fixturePlugin.commands[0],
          name: longName,
          sourcePath: "/tmp/plugin/commands/long.md",
        },
      ],
    })

    const skill = bundle.generatedSkills[0]
    expect(skill?.name).toBe("a".repeat(63))
    expect(skill?.name).not.toMatch(/-$/)
    expect(skill?.name.length).toBeLessThanOrEqual(64)
    expect(skill?.content).toContain(`name: ${"a".repeat(63)}`)
    warn.mockRestore()
  })

  test("adds a valid description when a command has none", () => {
    const bundle = convertClaudeToVibe({
      ...fixturePlugin,
      commands: [{
        ...fixturePlugin.commands[0],
        name: "No_Description",
        description: undefined,
        body: "Body without frontmatter.",
      }],
    })

    expect(bundle.generatedSkills[0]?.content).toContain("name: no-description")
    expect(bundle.generatedSkills[0]?.content).toContain("description: no-description")
  })

  test("normalizes copied skill names and preserves independent invocation flags", () => {
    const content = transformSkillContentForVibe(`---
name: Bad_Name
description: Bad name
user-invocable: false
disable-model-invocation: true
---

Use the skill.
`, "/tmp/plugin/skills/Bad_Name/SKILL.md", "bad-name")

    expect(content).toContain("name: bad-name")
    expect(content).not.toContain("name: Bad_Name")
    expect(content).toContain("user-invocable: false")
    expect(content).toContain("disable-model-invocation: true")
  })

  test("omits ignored primary-agent safety and retains subagent safety", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const primary = convertClaudeToVibe(fixturePlugin, {
      agentType: "agent",
      defaultSafety: "yolo",
    })
    const subagent = convertClaudeToVibe(fixturePlugin, {
      agentType: "subagent",
      defaultSafety: "safe",
    })

    expect(primary.agents[0]?.config.safety).toBeUndefined()
    expect(subagent.agents[0]?.config.safety).toBe("safe")
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("approval policy"))
    warn.mockRestore()
  })

  test("preserves only equivalent scoped Bash permissions where Vibe enforces them", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const agent = {
      ...fixturePlugin.agents[0],
      capabilities: ["Bash(git status *)", "Bash(git diff *)", "Bash(gh:*)"],
    }
    const subagent = convertClaudeToVibe({
      ...fixturePlugin,
      agents: [agent],
    }, { agentType: "subagent" })
    const primary = convertClaudeToVibe({
      ...fixturePlugin,
      agents: [agent],
    }, { agentType: "agent" })
    const exactOnly = convertClaudeToVibe({
      ...fixturePlugin,
      agents: [{ ...agent, capabilities: ["Bash(git status)"] }],
    }, { agentType: "subagent" })
    const allowAll = convertClaudeToVibe({
      ...fixturePlugin,
      agents: [{ ...agent, capabilities: ["Bash(*)"] }],
    }, { agentType: "subagent" })
    const emptyPrefix = convertClaudeToVibe({
      ...fixturePlugin,
      agents: [{ ...agent, capabilities: ["Bash(:*)"] }],
    }, { agentType: "subagent" })

    expect(subagent.agents[0]?.config.enabled_tools).toEqual(["bash"])
    expect(subagent.agents[0]?.config.tools).toEqual({
      bash: { permission: "ask", allowlist: ["git status", "git diff", "gh"] },
    })
    expect(primary.agents).toEqual([])
    expect(exactOnly.agents).toEqual([])
    expect(emptyPrefix.agents).toEqual([])
    expect(allowAll.agents[0]?.config.tools).toEqual({ bash: { permission: "always" } })
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  test("does not narrow a whole-Bash grant with a scoped Bash declaration", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const plugin = {
      ...fixturePlugin,
      agents: [{
        ...fixturePlugin.agents[0],
        capabilities: ["Bash", "Bash(git status *)"],
      }],
    }

    const subagent = convertClaudeToVibe(plugin, { agentType: "subagent" }).agents[0]
    const primary = convertClaudeToVibe(plugin, { agentType: "agent" }).agents[0]

    expect(subagent?.config.enabled_tools).toEqual(["bash"])
    expect(subagent?.config.tools).toBeUndefined()
    expect(primary?.config.enabled_tools).toEqual(["bash"])
    expect(primary?.config.tools).toBeUndefined()
    warn.mockRestore()
  })
})
