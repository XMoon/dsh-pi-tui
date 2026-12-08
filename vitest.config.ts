import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'tmux',
          include: ['test/tmux/**/*.vitest.mjs'],
          exclude: ['**/{support,fixtures,compat}/**'],
          environment: 'node',
          pool: 'forks',
          isolate: true,
          retry: 0,
        },
      },
    ],
    globals: false,
    watch: false,
  },
})
