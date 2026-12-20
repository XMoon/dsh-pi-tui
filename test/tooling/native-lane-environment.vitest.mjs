import assert from 'node:assert/strict'
import { test } from 'vitest'
import { sanitizeTestEnvironment } from '../../scripts/run-test-lane.mjs'

test('the lane child never inherits the developer terminal identity or ambient module paths', () => {
  const sanitized = sanitizeTestEnvironment({
    PATH: '/bin',
    HOME: '/home/dev',
    NODE_PATH: '/home/dev/.local/share/mise/installs/npm-deepseek-ai-dsh/0.2.1-rc.5/node_modules/.mise/node_modules',
    TERM_PROGRAM: 'tern',
    TERM_PROGRAM_VERSION: '0.9.5',
    KITTY_WINDOW_ID: '3',
    KITTY_PID: '556',
    ZELLIJ: '0',
    ZELLIJ_PANE_ID: '0',
    ZELLIJ_SESSION_NAME: 'main',
    _ZL_MATCH_MODE: '1',
    TMUX: '/tmp/tmux,1,0',
    TMUX_PANE: '%1',
    STY: '123.pts-0.host',
    TERN_ACP: '',
    TERN_BLOB_DIR: '/home/dev/.cache/tern/blobs',
    TERN_COMPLETE: '1',
    TERN_IDENTITY: '{}',
    TERN_LENSES: '1',
    TERN_PANE: '1',
    TERN_PANE_SOCKET: '/run/tern.sock',
    TERN_WINDOW_SOCKET: '/run/window.sock',
    TERN_WINDOW_KEY: '',
    WEZTERM_PANE: '1',
    WEZTERM_UNIX_SOCKET: '/run/wezterm.sock',
    REX_BLOCK: 'block:1',
    HC_TERMINAL_ID: 'terminal-1',
    PI_IMAGE_PROTOCOL: 'kitty',
    PI_TUI_TMUX_KITTY_IMAGES: '1',
    PI_TUI_TMUX_KITTY_PLACEHOLDERS: '1',
  })
  assert.deepEqual(sanitized, { PATH: '/bin', HOME: '/home/dev' },
    'only the developer terminal identity and ambient module paths are removed; ordinary environment stays')
  assert.deepEqual(sanitizeTestEnvironment({ PATH: '/bin' }), { PATH: '/bin' })
})
