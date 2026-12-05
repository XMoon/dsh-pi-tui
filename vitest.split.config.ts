import { defineConfig } from 'vitest/config'

/**
 * Split-process Vitest discovery and isolation.
 *
 * The config is the ONE project-selection authority for the split-process
 * business/optional/browser/native suites and the split-upgrade suite. Every
 * project carries its own explicit include, worker count and isolation settings;
 * the root has no wildcard include. The package.json entry scripts always pass
 * an explicit `--project`; invoking Vitest without `--project` is not a
 * repository entry point and runs every configured project, including opt-in
 * native projects once their files exist.
 *
 * This config is not part of the default `check` lane: the opt-in package
 * scripts run a whole project, and the CI `split-process` job selects the two
 * Release cases (or one manual file) from these projects through the native
 * `vitest list`/`vitest run` CLI against the packed candidate.
 */
export default defineConfig({
  test: {
    projects: [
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
            'test/integration/split-upgrade/native-contributions-compatibility.vitest.ts',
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
