# Vibe CLI Target Specification

This document describes how the Compound Engineering plugin is converted to Mistral Vibe CLI format.

## Overview

Vibe CLI is Mistral AI's command-line interface for coding agents. It uses a directory-based structure for skills and agents, with TOML configuration for MCP servers.

## Installation

```bash
# Install Compound Engineering to Vibe CLI
bunx @every-env/compound-plugin install compound-engineering --to vibe

# Or from a local checkout
bun run src/index.ts install compound-engineering --to vibe
```

## Native Plugin Setup

`bun run vibe:setup` creates a self-contained `.vibe-plugin/skills/` copy and links `.vibe-plugin/` into Vibe's plugin directory. Native registration qualifies skills as `compound-engineering:<name>`, so the packager rewrites invocation-shaped cross-skill references while leaving frontmatter names and paths unchanged. Scalar and array `allowed-tools` declarations are converted to supported Vibe tool names; unsupported or unrepresentable restrictions are omitted with a warning, and setup fails rather than emitting a skill with no safe whole-tool mapping. Top-level symlinked skill directories are dereferenced into the copy, while nested symlinks must resolve inside the staged plugin. Setup stages and validates the copy before replacement, rolls back on a failed swap, and refuses to recursively remove an unrecognized existing tree. It uses Node filesystem operations and does not require an external `cp` executable.

## Output Structure

The converter writes artifacts to the Vibe home directory (default `~/.vibe/`):

```
.vibe/
├── config.toml          # MCP server configuration (merged)
├── agents/
│   └── <name>.toml      # Agent configuration
├── prompts/
│   └── <name>.md        # Agent system prompts
└── skills/
    └── <name>/
        └── SKILL.md     # Skill definition
```

## Conversion Details

### Skills

Claude Code commands are converted to Vibe skills. Each skill is a single `SKILL.md` file with YAML frontmatter.

**Frontmatter fields:**

| Field | Source | Notes |
|-------|--------|-------|
| `name` | Command name (normalized) | Lowercase, hyphen-separated, max 64 chars |
| `description` | Command description | Required; falls back to the normalized name and truncates to 1024 chars |
| `user-invocable` | `userInvocable` / `user-invocable` | Preserved independently; defaults to `true` |
| `disable-model-invocation` | `disableModelInvocation` / `disable-model-invocation` | Preserved as `true` when set; does not change `user-invocable` |
| `argument-hint` | Command argument hint | Preserved as-is |
| `allowed-tools` | Command allowed-tools | Mapped to available Vibe tool names |

**Name Normalization:**

1. Convert to lowercase
2. Replace non-alphanumeric characters (except hyphens) with hyphens
3. Trim leading/trailing hyphens
4. Collapse multiple hyphens to single
5. Prefix with `ce-` if doesn't start with a letter
6. Truncate to 64 characters (with warning)

**Example:**
- `workflows:plan` → `workflows-plan`
- `CE-Review` → `ce-review`
- `My_Skill` → `my-skill`

### Skill Directories

Claude Code skills (directory-based) are copied to the normalized Vibe skills directory. The root `SKILL.md` receives the same normalized `name`, required `description`, independent invocation flags, and tool mapping as generated skills; content transformation is applied to all `.md` files. Structured `metadata` values retain their YAML types, including nested mappings; `license` and `compatibility` are preserved. Source `model` fields are omitted because Vibe skill metadata does not support them.

### Agents

Claude Code agents are split into two files:

1. **Agent configuration** (`agents/<name>.toml`):
   - `agent_type`: `agent` or `subagent` (from `--agentMode` option)
   - `display_name`: Original agent name
   - `description`: Agent description, with the normalized name as fallback
   - `safety`: Safety level for `subagent` profiles only (default: `safe`); primary agents use Vibe's separately selected approval policy
   - `active_model`: Only the explicit `--defaultModel` value; source model identifiers are omitted
   - `enabled_tools`: Array of allowed tool names
   - `system_prompt_id`: Agent name (references prompt file)

2. **Agent prompt** (`prompts/<name>.md`):
   - The full agent body content with platform-specific transformations applied

### MCP Servers

MCP servers are added to `config.toml` in a managed block:

```toml
# BEGIN Compound Engineering plugin MCP (compound-engineering) -- do not edit this block
[[mcp_servers]]
name = "server-name"
transport = "stdio"
command = "server-command"

[[mcp_servers]]
name = "another-server"
transport = "http"
url = "https://example.com/mcp"
# END Compound Engineering plugin MCP (compound-engineering)
```

**Supported transports:**
- `stdio`: Command-based servers
- `http`: HTTP-based servers
- `streamable-http`: Streamable HTTP servers

**Unsupported transports** (skipped with warning):
- `sse`
- Any other custom transport

## Tool Mapping

Claude Code tool names are mapped to Vibe CLI tool names:

| Claude Tool | Vibe Tool |
|-------------|-----------|
| `Read` | `read_file` |
| `Write` | `write_file` |
| `Edit`, `codex:edit`, `Patch` | `edit` |
| `Grep` | Omitted; Vibe has no standalone `grep` tool |
| `Bash` | `bash` |
| `WebFetch` | `web_fetch` |
| `WebSearch` | `web_search` |
| `Agent`, `Task` | `agents.spawn` + `self.wait` |
| `AskUserQuestion` | `ask_user_question` |

**Notes:**
- Unknown tools and retired filter names such as `grep` and `task` are never emitted as Vibe tool names; supported legacy edit aliases map to `edit`. `Grep`, `Glob`, and `List` are omitted rather than broadened to whole-shell `bash` access
- Delegation emits both `agents.spawn` and `self.wait` because spawn returns immediately and the parent must wait for the child result
- Skill frontmatter cannot enforce scoped permissions. Scoped declarations are omitted with a warning, and a skill is skipped when no whole-tool mapping remains
- Subagent profiles preserve only equivalent trailing-prefix Bash scopes: `Bash(git *)` and `Bash(git:*)` become allowlist prefix `git`, and `Bash(git status *)` becomes `git status`, with `permission = "ask"` so nonmatching commands still require approval. `Bash(*)` maps to `permission = "always"`. A whole-tool `Bash` grant dominates narrower scoped Bash declarations instead of being narrowed by them. Exact-only, empty-prefix, and embedded-wildcard rules are omitted because Vibe's command-prefix allowlists cannot represent them without broadening or breaking them. Vibe ignores allowlists in primary-agent files, so primary agents retain only representable whole-tool restrictions and are skipped if none remain

## Model Selection

Vibe model aliases are defined by the user's Vibe configuration and cannot be resolved reliably during plugin conversion. Source model identifiers are therefore omitted with a warning instead of being mapped or passed through. Agents emit `active_model` only when `--defaultModel` is explicitly provided; that alias must exist in the user's Vibe configuration. Skills never emit a `model` field because Vibe `SkillMetadata` does not support one.

## Content Transformation

Skill and agent content is transformed to replace Claude-specific patterns with Vibe equivalents:

### Task Tracking Tools
- `TaskCreate` / `TaskUpdate` / `TaskList` → `task tracking`
- Platform-specific references are normalized to generic guidance
- Only complete tool-name tokens are replaced; longer identifiers such as `TaskCreated` and `MyTaskList` are unchanged

### Tool Names
- `AskUserQuestion` → `ask_user_question`
- `ToolSearch` → `tool search` (tool-neutral guidance)
- `Glob` → `bash` (in Claude Code context)
- `Grep` → `the available search tools` (Vibe has no standalone `grep` tool)

### Agent/Subagent References
- `Agent tool` → `` `agents.spawn` and `self.wait` ``
- `Agent` (backticked, in tool context) → `` `agents.spawn` and `self.wait` ``
- `isolation: "worktree"` → removed (not applicable to Vibe)
- `subagent` → `task` (in all contexts)
- `Subagent` → `Task` (capitalized)

### Skill Invocation
- `` `Skill` in Claude Code `` → `direct skill invocation`
- Platform skill-invocation primitive references are normalized

### Worktree References
- `worktree isolation` → `task isolation`
- `.claude/worktrees/` paths are preserved (no Vibe equivalent)

### Platform Mentions
- `In Claude Code, use` → `In Vibe CLI, use`
- `In Claude Code, run` → `In Vibe CLI, run`
- `Claude Code only` → `Vibe CLI`

### Paths and Markdown
- `.claude/` paths are **preserved** (no automatic transformation)
- Fenced and indented code blocks are passed through verbatim
- Prose cleanup preserves Markdown line breaks and does not rewrite code trailing commas

**Rationale:** Vibe CLI uses `~/.vibe/` while Claude uses `~/.claude/`, but these are user-configurable and the paths in skill content are examples, not hardcoded requirements. Automatic transformation could break valid examples.

## Scope Options

The `--scope` flag controls where artifacts are installed:

| Scope | Output Location | Use Case |
|-------|-----------------|----------|
| `global` (default) | `~/.vibe/` or `$VIBE_HOME/` | User-wide installation |
| `workspace` | `<output>/.vibe/` | Project-specific installation |

**Note:** `--vibe-home` cannot be used with `--scope workspace`.

## Options

### Convert Command Options

| Option | Default | Description |
|--------|---------|-------------|
| `--to vibe` | - | Target format |
| `--vibe-home <path>` | `$VIBE_HOME` or `~/.vibe` | Custom Vibe home directory |
| `--scope <global\|workspace>` | `global` | Installation scope |
| `--agentMode <primary\|subagent>` | `subagent` | Default agent mode |
| `--defaultModel <model>` | - | Explicit agent model alias; must exist in the user's Vibe configuration |
| `--defaultSafety <level>` | `safe` | Default safety for subagents; primary agents use Vibe's separately selected approval policy |

### Install Command Options

Same as convert, plus:

| Option | Default | Description |
|--------|---------|-------------|
| `--plugin <name\|path>` | - | Plugin to install |
| `--branch <branch>` | - | Git branch to clone |
| `--also <targets>` | - | Comma-separated extra targets |

## Limitations

1. **Scoped Tool Permissions**: Subagents preserve equivalent trailing-prefix Bash allowlists with nonmatching commands still requiring approval. Exact-only rules, empty prefixes, embedded wildcards, skill frontmatter, and primary-agent files cannot represent the source scope safely, so they are omitted with a warning and the artifact is skipped when no whole-tool mapping remains.

2. **Model Identifiers**: Source model names are not resolved against the user's Vibe configuration. They are omitted with a warning; only an explicit `--defaultModel` is written to agents, and skills have no model field.

3. **Claude Hooks**: Claude Code's hook system is not implemented for Vibe CLI. Hooks are omitted with a warning.

4. **MCP Transport Limitations**: Only `stdio`, `http`, and `streamable-http` transports are supported. Other transports (e.g., `sse`) are skipped with a warning.

5. **Name Truncation**: Skill/agent names exceeding 64 characters are truncated with a warning. This is a Vibe CLI limitation.

6. **Retired Tool Filters**: The unified harness does not provide the legacy `grep` or `task` tools. `Grep` declarations are omitted with a warning and artifacts with no remaining capability are skipped; `Agent` and `Task` use the explicit `agents.spawn` and `self.wait` routes instead.

## Managed Install Manifest

The converter maintains an `install-manifest.json` in the plugin directory to track installed artifacts. This enables:

- Clean removal of stale artifacts when reinstalling
- Preservation of user-managed files
- Detection of drift between source and installed artifacts

**Manifest location:** `<vibe-dir>/<plugin-name>/install-manifest.json`

## Testing

Run the vibe-specific tests:

```bash
# All vibe and native setup tests
bun test tests/vibe-*.test.ts tests/setup-vibe-plugin.test.ts

# With parallel execution (as in CI)
bun run test -- tests/vibe-*.test.ts tests/setup-vibe-plugin.test.ts
```

### End-to-end verification

`bun run vibe:verify-e2e` runs the offline harness by default. It copies all real skills plus three synthetic probes into a temporary source tree, materializing top-level symlinked skill directories so native setup and conversion verify the same complete inventory. It runs native setup twice, checks preservation of an unrecognized tree, converts the full inventory and agent fixtures, and verifies names, invocation flags, structured metadata, supported tool routes, model-pin omission, and scoped Bash output. It needs only Bun and writes `report.json`, logs, and generated probe artifacts to a temporary evidence directory.

Live verification is opt-in because it makes real model calls and can bill the configured product:

```bash
bun run vibe:verify-e2e -- --live
bun run vibe:verify-e2e -- --live --vibe /path/to/vibe --evidence-dir /tmp/vibe-e2e-evidence
```

The evidence directory must be empty. `--max-price` defaults to `0.05` USD and `--time-limit` to 90 seconds per session; every session also has fixed turn and token limits. The harness uses temporary `HOME` and `VIBE_HOME` directories, an allowlisted environment, and strict config loading. `MISTRAL_API_KEY` is passed through only when already present and is never printed; otherwise Vibe can use the existing system keyring. Temporary homes are deleted afterward. Retained journals contain synthetic probe sessions and should still be treated as private session data.

Live mode runs twelve headless sessions covering native and converted routing, manual-only invocation, primary and mixed-tool agents, real delegated spawn/wait behavior, and allowed, nonmatching, shell-chained, and word-boundary scoped Bash calls. Assertions use exact final tokens plus structured journal evidence: model-visible inventories computed from source frontmatter, `skill.read` calls and results, child responses, and approval source/type/decision records. Any failed or malformed check exits nonzero; an empty or partial run is not success.

## References

- [Vibe CLI Documentation](https://docs.mistral.ai/vibe/code/cli)
- [Vibe Skills Specification](https://docs.mistral.ai/vibe/code/cli/skills)
- [Vibe Agents Specification](https://docs.mistral.ai/vibe/code/cli/agents)
- [Agent Skills Specification](https://agentskills.io/specification)
