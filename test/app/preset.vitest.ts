import assert from 'node:assert/strict'
import { test } from 'vitest'
import { presetDisplayText } from '../../src/commands.ts'
import { builtInGuide } from '../../src/tui/tsp/preset-guide-content.ts'

test('presetDisplayText maps the five shipped presets to fixed English copy', () => {
  // A shipped declaration publishes no name (the official built-in
  // classification); the canonical id mapping keeps the TUI's built-in
  // picker copy stable regardless of the declaration's description.
  assert.deepEqual(presetDisplayText({ id: 'standard', description: '中文描述' }), {
    name: 'Standard mode',
    description: 'Work with code, files, and information. Suitable for most tasks, with search, editing, terminal commands, and other tools available as needed.',
  })
  assert.deepEqual(presetDisplayText({ id: 'chat' }), {
    name: 'Chat mode',
    description: 'A conversation close to DeepSeek Chat on the web. It searches the web and reads links as needed, and does not read or change files or run commands.',
  })
  assert.equal(presetDisplayText({ id: 'ptc' }).name, 'PTC mode')
  assert.equal(presetDisplayText({ id: 'minimal' }).name, 'Minimal mode')
  assert.equal(presetDisplayText({ id: 'cordis' }).name, 'Creator mode')
})

test('presetDisplayText renders declaration metadata for everything else', () => {
  assert.deepEqual(
    presetDisplayText({ id: 'custom', name: 'My Preset', description: 'mine' }),
    { name: 'My Preset', description: 'mine' },
  )
  // A declaration that names itself owns its copy, even on a shipped id
  // (official rule: named metadata is never translated).
  assert.deepEqual(presetDisplayText({ id: 'standard', name: 'User Standard' }), { name: 'User Standard' })
  // An unknown id without a name falls back to the id itself.
  assert.deepEqual(presetDisplayText({ id: 'custom' }), { name: 'custom' })
})

test('builtInGuide carries the five shipped presets\u2019 official copy verbatim, sectioned in the official order', () => {
  // The upstream seat values this module pins (the exact composition the official
  // Web dialog renders): `## Mode details` -> intro + explanation, `## How to use`
  // -> usage. Source: deepseek-ai/deepseek-harness@42235f1263a2e7bd2e07617d27f498dcbb77a261
  // (dsh-v0.3.0-rc.5) `packages/client/ui-agent-preset/src/client/guide-locales.ts` (`guideEn`).
  const shipped = {
    standard: {
      intro: 'Choose Standard mode when starting a new task. Describe what you want to accomplish, point to the relevant files, and explain how to check the result.',
      explanation: [
        '### How it works',
        'The agent calls tools directly to read and edit files, search, and run terminal commands. It includes Skills, planning, goals, subagents, workflows, plugin management, read-only runtime inspection, and context compaction.',
        'For questions about DSH and plugin or preset work you request, the dsh-doc skill guides the agent to the installed documentation and source. Its instructions load only when requested or relevant; loading it does not change files, tools, or the profile.',
        '### When to choose it',
        'Start here for everyday coding, file work, and research. Standard mode can also write scripts and process files in batches. PTC changes how tool calls are organized; it is not required for batch tasks.',
      ].join('\n\n'),
      usage: [
        '### Fix a bug',
        '> Find out why submitting the search form twice makes the results disappear. Fix it and run the relevant tests. Explain the cause and what changed.',
        'Expected output: a code change, the relevant test results, and an explanation of the cause.',
        '### Organize project notes',
        '> Read the Markdown notes in this project. Summarize the agreed decisions and open questions, with links to the source files.',
        'Expected output: a summary with references that you can check against the original notes.',
      ].join('\n\n'),
    },
    chat: {
      intro: 'Choose Chat mode when starting a new task that is a conversation: ask a question, talk through an idea, or have it look something up on the web.',
      explanation: [
        '### What is included',
        'A one-sentence system prompt, web search, and link reading. With each message the model is told the date, weekday, and language. Older history is compacted automatically under context pressure; use /compact while the agent is idle to compact it manually. The built-in preset does not load Skills, planning, file tools, or a terminal.',
        '### When to choose it',
        'Use it for conversation and for answers that need current information from the web. It cannot read or change files in the workspace or run commands; choose Standard mode for that work.',
      ].join('\n\n'),
      usage: [
        '### Ask about something current',
        '> What changed in the latest stable Node.js release? List the main changes and link to the sources.',
        'Expected output: a short answer with links to the pages it used.',
        '### Talk through an idea',
        '> I am preparing a ten-minute talk on prompt caching for an engineering team. Suggest an outline and one example worth showing.',
        'Expected output: an outline in the conversation. No files are created.',
      ].join('\n\n'),
    },
    ptc: {
      intro: 'Choose PTC mode when starting a new task. Specify the input files, processing rules, and output format. The agent writes the code.',
      explanation: [
        '### How tools are called',
        'PTC means Programmatic Tool Calling. In this built-in preset, the agent uses run_code to write a TypeScript program that calls tools through a generated SDK. The program can use loops, conditions, error handling, and concurrent calls where appropriate.',
        '### What reaches the model',
        'Tool results first reach the program, which can filter and combine them. The model receives what the program prints or returns; image results are attached separately. Nested tool calls are still recorded and remain subject to tool permissions.',
        '### Compared with Standard mode',
        'Both modes can handle coding and batch tasks. Standard mode exposes individual tools directly; PTC organizes tool calls in code. The current PTC preset leaves the workflow tool disabled. Speed and token use depend on the task and how the program handles its results.',
      ].join('\n\n'),
      usage: [
        '### Check a set of configuration files',
        '> Check all JSON files in configs/. List missing required fields and invalid values against schema.json. Save a CSV with one row per issue. Include unreadable files in the report and keep checking the rest. Leave the original files unchanged.',
        'Expected output: an issue summary and a CSV report. The program can repeat the same checks, handle individual failures, and collect the results.',
        '### Summarize error logs',
        '> Analyze the log files in logs/. Group errors by service and error type. Show the ten most frequent groups and one example from each. Save the full counts to a CSV.',
        'Expected output: the top error groups and a complete count table. Intermediate data can be aggregated in the program before the summary reaches the model.',
      ].join('\n\n'),
    },
    minimal: {
      intro: 'Choose Minimal mode for a new task. For a comparison, hold the model, permissions, input, and starting workspace state constant across runs.',
      explanation: [
        '### What is included',
        'One persistent shell tool, read_image, and a fixed system prompt. Image reading requires an image-capable model. Older history is compacted automatically under context pressure; use /compact while the agent is idle to compact it manually. The built-in preset does not load Skills, planning, or the standard runtime context.',
        '### When to choose it',
        'Use it as a baseline for experiments and comparisons. It can still read files and execute scripts through shell commands, but offers fewer built-in ways to manage a long task. Fewer tools does not necessarily make it easier for a beginner.',
      ].join('\n\n'),
      usage: [
        '### Compare performance on a small bug fix',
        '> Run the tests for this project, find the cause of the failure, and make the smallest fix. Run the relevant tests again and report the result.',
        'Run the same task separately in Standard and Minimal modes from the same starting state. Compare task completion, tool calls, and the resulting changes. Minimal mode performs the work through terminal commands.',
      ].join('\n\n'),
    },
    cordis: {
      intro: 'Choose Creator mode for a new task. Describe the capability you want, where it should appear, and how you will verify it.',
      explanation: [
        '### What you can create',
        'Creator mode focuses on customizing DSH. It shares read-only runtime inspection and dsh-doc guidance with Standard mode. The agent can create a plugin that adds a capability or UI, or a preset that combines tools and prompts for a particular job.',
        '### Plugins and modes',
        'A plugin adds capabilities to DSH, such as a tool, a service connection, or a UI entry. A mode is an agent preset that selects tools and defines how the agent works in a task. A plugin can be included in a custom preset.',
        '### How the result takes effect',
        'Ask the agent to install and verify the result, not just generate source code. A plugin may load immediately or require a restart, depending on what it changes. A newly created preset is selected when starting a new task.',
      ].join('\n\n'),
      usage: [
        '### Add a UI',
        '> Create a DSH plugin that adds a project notes entry to the sidebar. Let me browse the Markdown files in this workspace and preview a selected note. Install it and verify that the page opens.',
        'Expected output: an installed plugin with a working entry and preview page, plus any remaining activation steps.',
        '### Add a tool',
        '> Create a plugin with a tool that reads this project\u2019s test report and summarizes the failed tests. Register it and verify it with a sample report.',
        'Expected output: a plugin with a callable tool and a verified sample call.',
        '### Create my own mode',
        '> Create a \u201cCode review\u201d mode based on Standard mode. Have it prioritize potential bugs and test gaps, cite file paths and lines, and ask before modifying files. Save it as a selectable preset.',
        'Expected output: a custom preset for new tasks. These review instructions guide the agent; permission settings determine which actions it can execute.',
      ].join('\n\n'),
    },
  }
  for (const [id, copy] of Object.entries(shipped)) {
    const md = builtInGuide({ id, builtIn: true })
    const want = [
      '## Mode details',
      [copy.intro, copy.explanation].join('\n\n'),
      '## How to use',
      copy.usage,
    ].join('\n\n')
    assert.equal(md, want, `${id}: the guide is the pinned upstream copy in the official order`)
  }
})

test('builtInGuide never lends the official copy to a Custom declaration or an unknown shipped id', () => {
  // A declaration that reuses a shipped id but publishes its own name stays Custom
  // (the caller derives `builtIn` from the raw DTO); it must not inherit the guide.
  assert.equal(builtInGuide({ id: 'standard', builtIn: false }), undefined)
  assert.equal(builtInGuide({ id: 'ptc', builtIn: false }), undefined)
  assert.equal(builtInGuide({ id: 'chat', builtIn: false }), undefined)
  // A shipped-classified row whose id is not in the pinned table gets nothing
  // (never a fabricated or empty guide).
  assert.equal(builtInGuide({ id: 'not-a-shipped-id', builtIn: true }), undefined)
})
