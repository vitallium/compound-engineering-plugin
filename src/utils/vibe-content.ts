/**
 * Transform Claude Code content to Vibe CLI-compatible content.
 *
 * Handles platform-specific differences:
 * 1. Task-tracking calls: Task(Create|Update|List|Get|Stop|Output) -> neutral guidance
 * 2. Claude paths: .claude/ paths are preserved (no verified Vibe equivalent)
 * 3. Tool names: AskUserQuestion -> ask_user_question
 * 4. Agent tool references: Agent tool -> agents.spawn and self.wait
 * 5. Worktree isolation references
 * 6. Skill invocation patterns
 *
 * Fenced (``` or ~~~) and indented code blocks are passed through verbatim:
 * the replacements target prose, and rewriting code samples (e.g. collapsing
 * a trailing comma) can change their meaning.
 */

export type BodySegment = { text: string; isFence: boolean }

/**
 * Split a markdown body into prose and fenced-code-block segments.
 * An unclosed fence extends to the end of the body (CommonMark behavior).
 */
export function splitFencedBlocks(body: string): BodySegment[] {
  const lines = body.split("\n")
  const segments: BodySegment[] = []
  let prose: string[] = []
  let fence: string[] = []
  let fenceChar = ""
  let fenceLength = 0

  const flushProse = () => {
    if (prose.length > 0) {
      segments.push({ text: prose.join("\n"), isFence: false })
      prose = []
    }
  }
  const flushFence = () => {
    if (fence.length > 0) {
      segments.push({ text: fence.join("\n"), isFence: true })
      fence = []
    }
  }

  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fenceChar === "") {
      if (fenceMatch) {
        flushProse()
        fenceChar = fenceMatch[1][0]
        fenceLength = fenceMatch[1].length
        fence.push(line)
      } else {
        prose.push(line)
      }
    } else {
      fence.push(line)
      const closing = new RegExp(`^ {0,3}${fenceChar}{${fenceLength},}\\s*$`).test(line)
      if (closing) {
        flushFence()
        fenceChar = ""
        fenceLength = 0
      }
    }
  }
  flushProse()
  flushFence()
  return segments
}

function transformProse(prose: string): string {
  let result = prose

  // ========================================================================
  // Phase 1: Task tracking primitives (TaskCreate, TaskUpdate, TaskList, etc.)
  // ========================================================================
  // Vibe's delegation routes do not manage task lists.
  // Keep task tracking tool-neutral rather than inventing a Vibe tool name.
  result = result.replace(
    /the platform's task tracking tool \(`TaskCreate\/`TaskUpdate\/`TaskList` in Claude Code[^)]*\)/g,
    'task tracking',
  )

  // Backticked combined task-tracking primitives. Do this before individual names.
  result = result.replace(
    /`TaskCreate`\/`TaskUpdate`\/`TaskList`/g,
    'task tracking',
  )

  // Legacy generated wording from earlier conversions.
  result = result.replace(
    /\(`todo` in Claude Code, `update_plan` in Codex, or the equivalent on other harnesses\)/g,
    '(task tracking or the equivalent)',
  )

  // Plain combined task-tracking primitives.
  result = result.replace(
    /\bTaskCreate\/TaskUpdate\/TaskList\b/g,
    'task tracking',
  )

  // Individual task-tracking primitives, including backticked forms.
  result = result.replace(
    /`?\bTask(Create|Update|List|Get|Stop|Output)\b`?/g,
    'task tracking',
  )

  // ========================================================================
  // Phase 3: Tool name transformations
  // ========================================================================
  // Pattern: platform's blocking question tool: `AskUserQuestion` in Claude Code
  // Must be done FIRST before individual AskUserQuestion replacement
  result = result.replace(
    /the platform's (blocking )?question tool: `AskUserQuestion` in Claude Code/g,
    'the `ask_user_question` tool',
  )

  // Pattern: platform's skill-invocation primitive (`Skill` in Claude Code)
  result = result.replace(
    /the platform's skill-invocation primitive\s+\(`Skill` in Claude Code[^)]*\)/g,
    'skill invocation',
  )

  // AskUserQuestion -> ask_user_question
  result = result.replace(/AskUserQuestion/g, 'ask_user_question')

  // ToolSearch -> tool-neutral guidance; Vibe has no grep tool.
  result = result.replace(/`?ToolSearch`?/g, 'tool search')

  // ========================================================================
  // Phase 4: Agent/subagent tool references
  // ========================================================================
  // Spawn returns immediately, so converted delegation names both routes.
  result = result.replace(
    /`Agent` tool with `isolation: "worktree"` for isolation/g,
    '`agents.spawn` and `self.wait` with the explore agent',
  )

  result = result.replace(
    /Claude Code \(`Agent` tool[^)]*\)/g,
    'Vibe (`agents.spawn` and `self.wait`)',
  )

  result = result.replace(/`Agent` tool/g, '`agents.spawn` and `self.wait`')

  // Only replace the tool reference, not generic "agent" prose.
  result = result.replace(/\bAgent tool\b/g, '`agents.spawn` and `self.wait`')

  // Pattern: isolation: "worktree" -> remove (not applicable to Vibe)
  result = result.replace(/`isolation: "worktree"`/g, '')
  result = result.replace(/isolation: "worktree"/g, '')

  // Clean up double commas from removed isolation
  result = result.replace(/,[ \t]*,/g, ',')
  result = result.replace(/,[ \t]*\)/g, ')')
  result = result.replace(/[ \t]+and[ \t]+/g, ' and ')

  // ========================================================================
  // Phase 5: Skill invocation patterns
  // ========================================================================
  // "Skill in Claude Code" -> "skill"
  result = result.replace(/`Skill` in Claude Code/g, 'direct skill invocation')

  // ========================================================================
  // Phase 6: Worktree-specific references
  // ========================================================================
  // worktree isolation references
  result = result.replace(/worktree isolation/g, 'subagent isolation')

  // ========================================================================
  // Phase 7: Claude Code mentions (contextual)
  // ========================================================================
  // "In Claude Code" when followed by specific patterns -> "In Vibe CLI"
  // Added \b to ensure "In Claude Code" is matched as a complete phrase
  result = result.replace(
    /\bIn Claude Code, (use|run|call|invoke)/g,
    'In Vibe CLI, $1',
  )

  // "Claude Code only" -> "Vibe CLI"
  // Added \b to match complete phrase only
  result = result.replace(/\bClaude Code only\b/g, 'Vibe CLI')

  // ========================================================================
  // Phase 8: Subagent dispatch references
  // ========================================================================
  // Serial subagents -> sequential task execution
  // Added \b word boundaries to avoid partial matches
  result = result.replace(/\bserial subagents\b/g, 'sequential task execution')

  // Parallel subagents -> concurrent task execution
  // Added \b word boundaries to avoid partial matches
  result = result.replace(/\bparallel subagents\b/g, 'concurrent task execution')

  // Subagent dispatch -> task delegation
  // Added \b word boundaries to avoid partial matches
  result = result.replace(/\bsubagent dispatch\b/g, 'task delegation')

  // "each subagent" -> "each task"
  // Added \b word boundaries to avoid partial matches
  result = result.replace(/\beach subagent\b/g, 'each task')

  // "the subagent" -> "the task"
  result = result.replace(/\bthe subagent\b/g, 'the task')

  // "a subagent" -> "a task"
  result = result.replace(/\ba subagent\b/g, 'a task')

  // "every subagent" -> "every task"
  // Added \b word boundaries to avoid partial matches
  result = result.replace(/\bevery subagent\b/g, 'every task')

  // "subagents" -> "tasks" (plural)
  result = result.replace(/\bsubagents\b/g, 'tasks')

  // "Subagent" (capitalized) -> "Task"
  result = result.replace(/\bSubagent\b/g, 'Task')

  // "subagent isolation" -> "task isolation"
  // Added \b word boundaries to avoid partial matches
  result = result.replace(/\bsubagent isolation\b/g, 'task isolation')

  // "per-subagent" -> "per-task"
  result = result.replace(/per-subagent/g, 'per-task')

  // "subagent or task" -> "task"
  // Added \b word boundaries to avoid partial matches
  result = result.replace(/\bsubagent or task\b/g, 'task')

  // "completed subagent" -> "completed task"
  // Added \b word boundaries to avoid partial matches
  result = result.replace(/\bcompleted subagent\b/g, 'completed task')

  // "Each subagent gets" -> "Each task gets"
  // Added \b word boundaries to avoid partial matches
  result = result.replace(/\bEach subagent gets\b/g, 'Each task gets')

  // "each parallel subagent" -> "each parallel task"
  // Added \b word boundaries to avoid partial matches
  result = result.replace(/\beach parallel subagent\b/g, 'each parallel task')

  // "Subagents may" -> "Tasks may"
  // Added \b word boundaries to avoid partial matches
  result = result.replace(/\bSubagents may\b/g, 'Tasks may')

  // "Parallel subagent mode" -> "Parallel task mode"
  // Added \b word boundaries to avoid partial matches
  result = result.replace(/\bParallel subagent mode\b/g, 'Parallel task mode')

  // "generic subagent" -> "generic task"
  // Added \b word boundaries to avoid partial matches
  result = result.replace(/\bgeneric subagent\b/g, 'generic task')

  // ========================================================================
  // Phase 9: Platform-specific tool references
  // ========================================================================
  // Glob (Claude Code) -> bash
  result = result.replace(/\bGlob in Claude Code\b/g, 'bash')

  // The unified harness has no standalone grep tool; keep search tool-neutral.
  result = result.replace(/\bGrep in Claude Code\b/g, 'the available search tools')

  // ========================================================================
  // Phase 10: Cleanup
  // ========================================================================
  // Fix spaces after punctuation (for sentences) - but only for sentence-ending punctuation
  // Don't touch spaces before dots in paths like ".vibe/"
  result = result.replace(/([.!?]) +([A-Z])/g, '$1 $2')

  return result
}

function splitIndentedCodeBlocks(prose: string): BodySegment[] {
  const segments: BodySegment[] = []
  let text: string[] = []
  let code: string[] = []
  const flushText = () => {
    if (text.length > 0) {
      segments.push({ text: text.join("\n"), isFence: false })
      text = []
    }
  }
  const flushCode = () => {
    if (code.length > 0) {
      segments.push({ text: code.join("\n"), isFence: true })
      code = []
    }
  }

  for (const line of prose.split("\n")) {
    if (/^(?: {4}|\t)/.test(line) || (code.length > 0 && line.trim() === "")) {
      flushText()
      code.push(line)
    } else {
      flushCode()
      text.push(line)
    }
  }
  flushText()
  flushCode()
  return segments
}

/**
 * Transform Claude Code skill/content body to Vibe CLI format.
 * Only transforms the body content, not frontmatter. Fenced and indented code
 * blocks are passed through verbatim.
 */
export function transformContentForVibe(body: string): string {
  return splitFencedBlocks(body)
    .flatMap((segment) => segment.isFence ? [segment] : splitIndentedCodeBlocks(segment.text))
    .map((segment) => (segment.isFence ? segment.text : transformProse(segment.text)))
    .join("\n")
}
