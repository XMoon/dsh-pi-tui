import { defineConfig } from 'vitest/config'

/**
 * Split-process Vitest discovery and isolation.
 *
 * The config is the ONE project-selection authority for the split-process
 * core/business/optional suites and the split-upgrade suite. Every project carries
 * its own explicit include, worker count and isolation settings; the root has no
 * wildcard include. The package.json entry scripts always pass an explicit
 * `--project`; invoking Vitest without `--project` is not a repository entry
 * point and runs every configured project, including opt-in native projects
 * once their files exist.
 *
 * This config owns the packed Split and Upgrade projects; ordinary projects
 * are defined in vitest.config.ts. The CI `split-process` job
 * selects its Release cases from these projects.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'split-process-core',
          include: ['test/integration/split-process/core/**/*.vitest.ts'],
          environment: 'node',
          pool: 'forks',
          maxWorkers: 2,
          fileParallelism: true,
          retry: 0,
          testTimeout: 600_000,
          hookTimeout: 120_000,
          teardownTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'split-process-business',
          include: ['test/integration/split-process/business/**/*.vitest.ts'],
          environment: 'node',
          pool: 'forks',
          maxWorkers: 2,
          fileParallelism: true,
          retry: 0,
          testTimeout: 600_000,
          hookTimeout: 120_000,
          teardownTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'split-process-optional',
          include: ['test/integration/split-process/optional/**/*.vitest.ts'],
          environment: 'node',
          pool: 'forks',
          maxWorkers: 2,
          fileParallelism: true,
          retry: 0,
          testTimeout: 600_000,
          hookTimeout: 120_000,
          teardownTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'split-process-cua',
          include: ['test/integration/split-process/cua/**/*.vitest.ts'],
          environment: 'node',
          pool: 'forks',
          maxWorkers: 1,
          fileParallelism: false,
          retry: 0,
          testTimeout: 1_800_000,
          hookTimeout: 120_000,
          teardownTimeout: 120_000,
        },
      },
      {
        test: {
          name: 'split-process-browser',
          include: ['test/integration/split-process/browser/**/*.vitest.ts'],
          environment: 'node',
          pool: 'forks',
          maxWorkers: 1,
          fileParallelism: false,
          retry: 0,
          testTimeout: 600_000,
          hookTimeout: 120_000,
          teardownTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'split-process-systemd',
          include: ['test/integration/split-process/systemd/**/*.vitest.ts'],
          environment: 'node',
          pool: 'forks',
          maxWorkers: 1,
          fileParallelism: false,
          retry: 0,
          testTimeout: 900_000,
          hookTimeout: 120_000,
          teardownTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'split-process-launchd',
          include: ['test/integration/split-process/launchd/**/*.vitest.ts'],
          environment: 'node',
          pool: 'forks',
          maxWorkers: 1,
          fileParallelism: false,
          retry: 0,
          testTimeout: 900_000,
          hookTimeout: 120_000,
          teardownTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'split-upgrade',
          include: [
            'test/integration/split-upgrade/client-reload.vitest.ts',
            'test/integration/split-upgrade/cross-build-compatibility.vitest.ts',
            'test/integration/split-upgrade/active-profile-host-upgrade.vitest.ts',
          ],
          environment: 'node',
          pool: 'forks',
          maxWorkers: 2,
          fileParallelism: true,
          retry: 0,
          testTimeout: 600_000,
          hookTimeout: 120_000,
          teardownTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'split-upgrade-compatibility',
          include: [
            'test/integration/split-upgrade/native-compatibility-old-client.vitest.ts',
          ],
          environment: 'node',
          pool: 'forks',
          maxWorkers: 1,
          fileParallelism: false,
          retry: 0,
          testTimeout: 900_000,
          hookTimeout: 120_000,
          teardownTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'split-upgrade-remote-identity',
          include: [
            'test/integration/split-upgrade/native-remote-identity-compatibility.vitest.ts',
          ],
          environment: 'node',
          pool: 'forks',
          maxWorkers: 1,
          fileParallelism: false,
          retry: 0,
          testTimeout: 900_000,
          hookTimeout: 120_000,
          teardownTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'split-upgrade-systemd',
          include: ['test/integration/split-upgrade/managed-daemon-systemd.vitest.ts'],
          environment: 'node',
          pool: 'forks',
          maxWorkers: 1,
          fileParallelism: false,
          retry: 0,
          testTimeout: 600_000,
          hookTimeout: 120_000,
          teardownTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'split-upgrade-launchd',
          include: ['test/integration/split-upgrade/managed-daemon-launchd.vitest.ts'],
          environment: 'node',
          pool: 'forks',
          maxWorkers: 1,
          fileParallelism: false,
          retry: 0,
          testTimeout: 600_000,
          hookTimeout: 120_000,
          teardownTimeout: 60_000,
        },
      },
    ],
    reporters: ['default'],
    globals: false,
    watch: false,
    snapshotOptions: { updateSnapshot: 'none' },
  },
})
