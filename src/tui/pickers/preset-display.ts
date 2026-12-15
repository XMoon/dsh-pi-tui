/** The shipped-preset display copy, shared by every preset picker surface.
 *
 * Fixed in English — the web surface's `BUILT_IN_PRESET_KEYS` mapping
 * (`dsh-agent-preset-registry` display helpers), TUI-side. The shipped
 * declarations publish no `name` (the official built-in classification), and
 * their metadata language is not ours to control: mapping the known ids keeps
 * the pickers English regardless of what the declarations say; everything else
 * renders the declaration's own metadata. Names follow the upstream English
 * locale.
 * @module tui/pickers/preset-display
 */

const BUILT_IN_PRESET_COPY: Readonly<Record<string, { name: string; description: string }>> = {
  standard: {
    name: 'Standard mode',
    description: 'Work with code, files, and information. Suitable for most tasks, with search, editing, terminal commands, and other tools available as needed.',
  },
  chat: {
    name: 'Chat mode',
    description: 'A conversation close to DeepSeek Chat on the web. It searches the web and reads links as needed, and does not read or change files or run commands.',
  },
  ptc: {
    name: 'PTC mode',
    description: 'Includes all Standard mode capabilities. Better suited to tasks that call tools in batches and then filter, organize, deduplicate, count, or summarize the results.',
  },
  minimal: {
    name: 'Minimal mode',
    description: 'The agent uses a terminal and image reading, with context compaction. Useful for testing and comparing its basic performance.',
  },
  cordis: {
    name: 'Creator mode',
    description: 'Customize DSH through conversation. Let the agent write plugins that add features or UI, or combine tools and prompts to create your own mode.',
  },
}

/** Whether one roster row is a SHIPPED preset under the official 0.1.7
 * classification: a known shipped id that publishes no `name` of its own.
 * A declaration that names itself — even with a shipped id — owns its
 * copy (the same rule as `isBuiltInPreset` upstream; kept local so the
 * display layer carries no runtime import). */
export function isBuiltInPresetRow(preset: {
  id: string
  name?: string
  description?: string
}): boolean {
  return preset.name === undefined && BUILT_IN_PRESET_COPY[preset.id] !== undefined
}

/** Resolve one roster row's display copy: the TUI's fixed English copy for
 * a shipped preset (official classification above), otherwise the preset's
 * own published metadata — a user-authored copy is never translated. */
export function presetDisplayText(preset: {
  id: string
  name?: string
  description?: string
}): { name: string; description?: string } {
  const builtIn = isBuiltInPresetRow(preset) ? BUILT_IN_PRESET_COPY[preset.id] : undefined
  if (builtIn !== undefined) return { name: builtIn.name, description: builtIn.description }
  return {
    name: preset.name ?? preset.id,
    ...preset.description === undefined ? {} : { description: preset.description },
  }
}
