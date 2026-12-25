/**
 * The destructive-shell predicate the approval dialog uses (kimi-inspired).
 * Transport/UI-neutral: it answers exactly one question — whether one shell
 * command matches a known destructive pattern — and owns nothing else.
 * @module @xmoon76/dsh-pi-tui/domain/shell/danger
 */

/** Shell commands the approval dialog flags as dangerous (kimi-inspired). */
const DANGER_PATTERNS: readonly RegExp[] = [
  /\bmkfs(\.\w+)?\b/,
  /\bdd\s+if=.*of=\/dev\//,
  /^:\(\)\s*\{\s*:\|:&\s*\}\s*;\s*:/,
  /\bchmod\s+-R\s+777\s+\//,
  /\bgit\s+push\b[^\n|;]*(--force\b|\s-f\b)/,
  /\b(shutdown|reboot|poweroff|init\s+0)\b/,
  />+\s*\/dev\/sd/,
  /\bcurl\b[^\n|]*\|\s*(ba)?sh\b/,
]

/** Commands whose `-c` argument is another shell script. */
const SHELL_NAMES = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash', 'mksh'])

/** The bash tool stores its arguments as JSON; inspect only the command field. */
function commandFromArguments(input: string): string {
  try {
    const parsed: unknown = JSON.parse(input)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const command = (parsed as { command?: unknown }).command
      if (typeof command === 'string') return command
    }
  } catch {
    // Plain shell text is not JSON; use it unchanged.
  }
  return input
}

/** Split one shell script into command segments with quote-aware word tokens. */
function commandSegments(command: string): string[][] {
  const segments: string[][] = []
  let segment: string[] = []
  let word = ''
  let inWord = false
  let quote: "'" | '"' | undefined

  const finishWord = (): void => {
    if (!inWord) return
    segment.push(word)
    word = ''
    inWord = false
  }
  const finishSegment = (): void => {
    finishWord()
    if (segment.length === 0) return
    segments.push(segment)
    segment = []
  }

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!
    if (quote === "'") {
      if (char === "'") quote = undefined
      else word += char
      inWord = true
      continue
    }
    if (quote === '"') {
      if (char === '"') {
        quote = undefined
        continue
      }
      if (char === '\\') {
        const next = command[index + 1]
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          word += next
          inWord = true
          index += 1
          continue
        }
      }
      word += char
      inWord = true
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      inWord = true
      continue
    }
    if (char === '\\') {
      const next = command[index + 1]
      if (next !== undefined) {
        word += next
        inWord = true
        index += 1
      } else {
        word += char
        inWord = true
      }
      continue
    }
    if (char === '\n') {
      finishSegment()
      continue
    }
    if (char === ' ' || char === '\t' || char === '\r') {
      finishWord()
      continue
    }
    if (char === ';' || char === '&' || char === '|' || char === '(' || char === ')' || char === '`') {
      finishSegment()
      continue
    }
    word += char
    inWord = true
  }
  finishSegment()
  return segments
}

function isShellCommand(token: string): boolean {
  return SHELL_NAMES.has(token.slice(token.lastIndexOf('/') + 1).toLowerCase())
}

/** Shell `-c` arguments are nested command strings, not plain operands. */
function nestedShellScripts(tokens: readonly string[]): string[] {
  const scripts: string[] = []
  let sawShell = false
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (isShellCommand(token)) {
      sawShell = true
      continue
    }
    if (sawShell && /^-[A-Za-z]*c[A-Za-z]*$/.test(token)) {
      const script = tokens[index + 1]
      if (script !== undefined) scripts.push(script)
    }
  }
  return scripts
}

function isRmCommand(token: string): boolean {
  return token.slice(token.lastIndexOf('/') + 1).toLowerCase() === 'rm'
}

function hasDangerousRmFlags(tokens: readonly string[], start: number): boolean {
  let recursive = false
  let force = false
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token === '--') break
    if (token === '--recursive') recursive = true
    else if (token === '--force') force = true
    else if (token.startsWith('-') && !token.startsWith('--')) {
      const short = token.slice(1)
      if (/[rR]/.test(short)) recursive = true
      if (short.includes('f')) force = true
    }
    if (recursive && force) return true
  }
  return false
}

function hasDangerousRm(command: string): boolean {
  const pending = [command]
  const seen = new Set<string>()
  while (pending.length > 0) {
    const script = pending.pop()!
    if (seen.has(script)) continue
    seen.add(script)
    for (const tokens of commandSegments(script)) {
      for (let index = 0; index < tokens.length; index += 1) {
        if (isRmCommand(tokens[index]!) && hasDangerousRmFlags(tokens, index + 1)) return true
      }
      pending.push(...nestedShellScripts(tokens))
    }
  }
  return false
}

/**
 * Whether a shell command (or the bash tool's JSON arguments, whose string
 * `command` field is inspected) matches a destructive pattern. `rm` is
 * treated specially: any spelling of recursive + force flags (`rm -rf`,
 * `rm -r -f`, `rm -rf /`) is dangerous; the remaining patterns are verbatim
 * matches.
 */
export function dangerCommand(input: string): boolean {
  const command = commandFromArguments(input).replace(/\\\r?\n/g, '')
  if (hasDangerousRm(command)) return true
  return DANGER_PATTERNS.some(pattern => pattern.test(command))
}
