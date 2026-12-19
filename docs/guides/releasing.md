# Release checklist

This is the canonical checklist for releasing `@xmoon76/dsh-pi-tui`. The
repository root is the published bundle; `packages/pi-tui` is a private
vendored build dependency and must never be published separately.

## Release invariants

- The version is changed in the root `package.json`. A version-only bump does
  not require a `pnpm-lock.yaml` change; investigate any lockfile diff.
- `CHANGELOG.md` and `CHANGELOG.en.md` are released together. Their version
  headings, dates, categories, and entries must stay synchronized.
- `README.md` and `README.en.md` are released together when user-facing
  behavior, commands, keybindings, or installation instructions change.
- The only published package is `@xmoon76/dsh-pi-tui`. Do not run `npm publish`
  from a development machine; GitHub CI publishes the tested tarball through
  npm Trusted Publishing.
- Never create or push a release tag until the local verification below is
  green. Never push without the user's explicit confirmation.

## Version reservation and consumption

A version present in Git is a **reserved candidate identity**, not proof of a
published release. The release tag is the boundary that commits the identity
to the publication workflow:

```text
package.version present in Git     ≠ published release
release tag (v... or next-v...)     = identity committed to publication
```

When a release is produced through a promotion branch, the intended
package version MAY be reserved very early whenever that identity is
consumed by compatibility metadata (`src/dsh-compat-matrix.json`
`current.since` and the current row's `tui`), candidate packaging, startup
guidance, or release gates — the eventual qualification then validates the
exact artifact intended for publication. Version-coupled metadata must move
atomically (one partial move, e.g. a bumped version with a stale
`current.since`, is a release bug; the peer-window tooling test rejects it).

Reservation establishes IDENTITY ONLY — it is not a feature freeze. A
promotion follows the staged model:

```text
1. Reserve release identity
2. Qualify the target DSH baseline
3. Complete the planned release-scoped development
4. Enter RC freeze
5. Run the final qualification
6. Finalize the release metadata
7. Merge to main
8. Verify main
9. Tag / publish
```

Steps 2 and 5 are DIFFERENT evidence. Baseline qualification proves the new
DSH release does not regress the existing TUI; the final qualification —
run after all release-scoped capability work and after RC freeze — proves
the new DSH release × existing functionality × new release functionality ×
the final package identity. Baseline evidence is not release authority once
feature work has landed (see the [local development guide](./development.md) for the RC-freeze and peer-floor decision rules).

Moving the candidate from the promotion branch to `main` does not require a
second version bump. Before the tag, pre-freeze development and
qualification fixes alike keep the already-reserved version;
consume a NEW version number only when (a) the previous version was already
tagged/published, or (b) the maintainers deliberately reclassify the release
scope — and then the whole version-coupled identity is updated atomically in
one change.

## main / next synchronization

- Shared fixes, installation guidance, and branch-neutral documentation land on
  `main` first, then merge `main` into `next`.
- Unreleased features and unpublished DSH compatibility work land on `next`.
- Release promotion merges `next` into `main`.
- After promotion, merge `main` back into `next`.
- README files are branch-neutral. Do not rewrite `@latest` to `@next` or vice
  versa during branch merges; both channels remain documented simultaneously.

## 1. Inspect the release range

Start from a clean working tree and confirm the previous tag and the intended
scope:

```sh
git status --short --branch
git fetch --tags origin
git tag --sort=-version:refname | head
git log v<previous>..HEAD --oneline
git diff --stat v<previous>..HEAD
```

Remove or move generated files and review probes out of the repository. Do not
silently discard untracked user work.

Read the `[Unreleased]` entries and the user-visible commits since the previous
tag. Merge repeated review fixes into the final user-facing outcome instead of
copying commit subjects into the changelog. Keep genuinely user-visible
limitations explicit; do not restate an internal, unshipped capability as if it
were a promised feature.

## 2. Update release metadata and documentation

Release metadata may be finalized in one of two places:

- **Promotion path (preferred):** when a release is promoted from a
  mature `next` snapshot, the promotion branch reserves the version early
  and finalizes the release metadata (changelogs, guidance, release-specific
  docs) at the end of the branch, AFTER RC freeze and the final
  qualification — preferably in a dedicated final commit. The merged
  `main` candidate is then byte-for-byte the state intended to be tagged,
  except for changes strictly required by the merge itself. See
  [the local development guide](./development.md) for the staged
  promotion flow.
- **Direct path:** a release not using a promotion branch finalizes its
  metadata directly on `main`.

In both cases the release tag is created only on the verified commit
intended for publication; an untagged version is a reserved candidate
identity (see "Version reservation and consumption" above).

Choose exactly one publication channel before editing metadata. The channel
is determined by the release tag prefix alone:

- **Latest channel:** tag `v<semver>`; npm dist-tag `latest`.
- **Next channel:** tag `next-v<semver>`; npm dist-tag `next`.

SemVer maturity is independent of the publication channel. Either channel
accepts a stable or a prerelease SemVer:

```text
vX.Y.Z              -> npm latest, GitHub prerelease=false
vX.Y.Z-rc.N         -> npm latest, GitHub prerelease=true
next-vX.Y.Z         -> npm next,   GitHub prerelease=false
next-vX.Y.Z-alpha.N -> npm next,   GitHub prerelease=true
```

The formerly forbidden combinations (`vX.Y.Z-rc.N` on latest, `next-vX.Y.Z`
on next) are valid: `v0.6.0-rc.1` publishes to `latest` as a GitHub
prerelease, and `next-v0.6.0` publishes a stable SemVer to `next`.

The release workflow derives the publication channel from the tag prefix
only. Branch roles remain development/maintenance conventions, not
npm-channel inputs or CI publication gates. Release metadata may be
prepared and finalized on the promotion branch; the release tag itself must
land on the verified commit intended for publication.

A package version must be published only once: npm versions are immutable.
If release work changes the publication channel, use a new package version
before publishing, unless maintainers deliberately perform an out-of-band
npm dist-tag reassignment.

For the selected package version `X.Y.Z` (including any prerelease suffix) on
release date `YYYY-MM-DD`:

1. Ensure the root `package.json` version is reserved as `X.Y.Z` — on the
   promotion path it is usually already reserved in Phase A, so this step is
   a consistency confirmation, not a fresh edit.
2. Update `src/dsh-compat-matrix.json`, the single source for the DSH/TUI
   pairing shared by `src/startup.ts` and the release tooling. When the shipped DSH target changes, update `current`
   (`since`, `requires`, `upgradeDsh`, `upgradeCommand`, `guidance`) and append
   or adjust the `matrix` row for the new DSH line (`dshFrom`, `tui`, and the
   covered `versions`); a row without `tui` means no released TUI supports that
   DSH range. Do not edit `floor` unless the oldest supported row moves. The
   install guidance the release body must carry (the shipped DSH floor, the
   exact TUI version, and the two most recent compatible rows) is derived from
   this file, so a stale matrix fails the release-notes gate loudly instead of
   publishing a mixed install.
3. In both changelogs, add `## [X.Y.Z] - YYYY-MM-DD` immediately below the
   empty `## [Unreleased]` heading, then move the accumulated entries under
   that version. Leave a fresh empty `[Unreleased]` section at the top.
4. Update both changelog reference blocks. `[Unreleased]` names the tag being
   created, so it carries this release's own tag prefix. The version link's
   compare base is the previous release tag on the actual timeline and may
   carry either prefix — the publication channel decides where a release is
   published, never which tag came before it. A next-channel release cut after
   a latest-channel one therefore compares from the `v…` tag:

   ```text
   # latest channel (v tags)
   [Unreleased]: https://github.com/XMoon/dsh-pi-tui/compare/vX.Y.Z...HEAD
   [X.Y.Z]: https://github.com/XMoon/dsh-pi-tui/compare/v<previous>...vX.Y.Z

   # next channel (next-v tags)
   [Unreleased]: https://github.com/XMoon/dsh-pi-tui/compare/next-vX.Y.Z...HEAD
   [X.Y.Z]: https://github.com/XMoon/dsh-pi-tui/compare/<previous>...next-vX.Y.Z

   # a next-channel release cut after a latest-channel one
   [X.Y.Z]: https://github.com/XMoon/dsh-pi-tui/compare/v<previous>...next-vX.Y.Z
   ```

5. Keep the Chinese and English changelog sections in the same order and make
   sure behavior changes, migration notes, and security fixes are represented
   in both languages.
6. Mirror every README change in the other language. In particular, check
   command names, save/submit keys, default-versus-effective keybinding
   wording, and package installation commands.
7. Check the resulting diff:

   ```sh
   git diff --check
   git diff -- package.json pnpm-lock.yaml src/dsh-compat-matrix.json \
     README.md README.en.md CHANGELOG.md CHANGELOG.en.md
   ```

## 3. Validate the release notes before tagging

The release metadata script must pass before the release metadata is
finalized and before the candidate is tagged. It
checks the tag format, package version, both changelog sections, matching
version/date headings, and non-empty release content:

Latest channel:

```sh
node scripts/release-notes.mjs vX.Y.Z /tmp/dsh-pi-tui-release-notes-X.Y.Z.md
node scripts/release-notes.mjs vX.Y.Z-rc.N /tmp/dsh-pi-tui-release-notes-X.Y.Z-rc.N.md
```

Next channel:

```sh
node scripts/release-notes.mjs next-vX.Y.Z-alpha.N /tmp/dsh-pi-tui-release-notes-X.Y.Z-alpha.N.md
node scripts/release-notes.mjs next-vX.Y.Z /tmp/dsh-pi-tui-release-notes-X.Y.Z.md
```

The script requires an explicit release tag: a bare version such as `X.Y.Z`
or `X.Y.Z-rc.N` is intentionally rejected, because a version string does not
encode a publication channel. The script compares the parsed tag version
(without the `next-` channel marker) with `package.json` and verifies both
dated bilingual sections. Review
the generated file if the release body matters. Release notes may include the
DSH/TUI pairing and copy-paste installation commands: the TUI command is pinned
to the parsed release version rather than `@latest` or `@next`. README channel
guidance may keep those moving
tags for ordinary installs. The extracted file is the GitHub Release body, not
an optional summary. A failure here means the release channel, section, date,
package version, or installation guidance is incomplete; do not bypass it.

## 4. Run the appropriate verification gate

The repository has ONE local release gate:

```sh
mise run verify:release
```

The executable release pipeline is owned by [package.json](../../package.json).
It runs the required checks, product tests, production audit and explicit
`pack:release` orchestration. Packing alone (`pack:artifact`) never builds or
qualifies the package. The release smokes and fresh-profile install must use
the exact packed candidate; source tests alone are insufficient. The shared
[quality-gate registry](../../scripts/run-quality-gates.mjs) owns the gate
inventory and the duplicate Product-test exclusion for callers that require
the full Product suite.

For everyday pre-push work use [`mise run check`](./development.md#local-pre-push-checks).
A green preflight does not replace release verification. There is no automatic
local push hook: run `verify:release` before tagging.

The [CI workflow](../../.github/workflows/ci.yml) and
[verdict](../../scripts/ci-verdict.mjs) own the live job graph and required
statuses. CI qualifies the exact candidate bytes (SHA-256, never a rebuilt
substitute); all required jobs must succeed and mode-dependent skips must match
the declared mode. Fresh Profile is required for every npm-mode candidate,
including ordinary PRs, and is skipped only in Source Mode. Its single-package
install in a fresh isolated Profile must prove the public Daemon surface.
The `pi2dsh` ecosystem check is nonblocking, not a release-qualification
substitute. Ordinary npm-mode runs (including pull requests and branch pushes)
run the 3-shard `split-process-core` gate on Ubuntu against the exact candidate
without building upgrade pairs. The full packed Split qualification (`split-process`
for candidate-only runtime lanes plus `split-process-upgrade` for upgrade-pair
lanes, spanning parallel Linux systemd/upgrade shards and the streamlined macOS
`launchd` + `darwin-native` lanes) is required for tag publication and is mutually
exclusive with `split-process-core`. To exercise that exact Release gate against a branch's
current candidate before tagging, use GitHub Actions **Run workflow** on an
npm-mode remote branch and enable **Run packed Host/Client Split qualification
on this npm-mode branch**, leaving `split_process_test_file` empty. Setting
`split_process_test_file` to `core` runs the 3-shard `split-process-core`
project; a specific tracked Split Vitest file path runs that one file; neither
proves the full Release gate. Source Mode skips all three Split jobs; a manual
request on a Source Mode or non-branch ref fails explicitly. See the
[test guide](./testing.md#split-process-vitest-e2e) for the selection rules. A
manual run qualifies only its actual candidate; it cannot replace a
release-tag gate or authorize publication. When the Split job fails, Vitest's
own reporter output and error stacks are in the Actions log, and the job
uploads the native Vitest JSON results as `split-process-failure-<lane>`
artifacts. Download them before rerunning:

```sh
gh run download <RUN_ID> --pattern 'split-process-failure-*' --dir <destination>
```

Do not upload the candidate, a Profile or a Session directory alongside them.

To recover a failed phase on the same candidate, use GitHub's **Re-run failed
jobs** (`gh run rerun <RUN_ID> --failed`). Successful jobs and their artifacts
are reused within that run only. Native Vitest partitions the Product project;
each shard must succeed with the accepted skip policy and verify the shared
build digest. Qualification checks the actual matrix result and candidate
identity, and must pass before publication.

Before the verification gate, ensure the pinned toolchain and frozen workspace
resolution are current using the [development preparation procedure](./development.md#daily-entry-point).
Reuse a prepared worktree; repair only missing or stale inputs. For a retry,
reuse the same candidate bytes and still-applicable evidence where the gate
allows it, rather than repacking or repeating successful setup. This does not
waive the required full release gate or fresh-install proof.

After the gate, verify that the package and lockfile are correct:

```sh
node -e "const p=require('./package.json'); console.log(p.name, p.version)"
git diff --quiet -- pnpm-lock.yaml
git status --short --branch
```

## 5. Commit and create the tag locally

Only after all metadata and verification checks pass:

```sh
git add package.json pnpm-lock.yaml src/dsh-compat-matrix.json \
  README.md README.en.md CHANGELOG.md CHANGELOG.en.md
# Stage only necessary owning-document changes, if any, separately.
git diff --cached --check
git commit -m "chore: release <channel>-<version>"
```

Create the release tag that matches the selected publication channel,
without pushing it:

```sh
# latest channel
git tag vX.Y.Z

# next channel
git tag next-vX.Y.Z-alpha.N
```

The project uses commit-pointing tags. If an unpushed tag needs correction,
delete and recreate it locally rather than force-moving a published tag:

```sh
git tag -d vX.Y.Z                 # or next-vX.Y.Z-alpha.N
```

## 6. Push only after explicit confirmation

Do not push automatically. Once the user confirms the commit and tag, push
the tag (branch pushes are a separate normal-development step, not a
publication requirement):

```sh
# latest channel
git push origin vX.Y.Z

# next channel
git push origin next-vX.Y.Z-alpha.N
```

The push starts the [CI release workflow](../../.github/workflows/ci.yml).
The tag prefix determines the npm channel and SemVer determines GitHub
prerelease state. After the required qualification above and release-metadata
validation, CI publishes only the exact qualified tarball (embedded version
must match the tag) through npm Trusted Publishing / OIDC. The GitHub Release
is created only after npm publication succeeds and includes that same tarball,
its SHA-256 file and the validated bilingual release body.

No `NPM_TOKEN` or local npm credential is used. If a tag workflow fails, fix
the cause and rerun the workflow when appropriate; do not force-move a tag
that has already reached the remote.

## 7. Verify the published release

After CI completes, verify the remote tag, package version, npm channel, GitHub
Release, and artifact. If a release is not meant to be published yet, stop after
the local commit and tag and leave the tag unpushed.

```sh
# latest channel (an RC release published to latest)
git ls-remote --tags origin vX.Y.Z-rc.N
npm view @xmoon76/dsh-pi-tui@latest version
gh release view vX.Y.Z-rc.N --repo XMoon/dsh-pi-tui

# next channel
git ls-remote --tags origin next-vX.Y.Z-alpha.N
npm view @xmoon76/dsh-pi-tui@next version
gh release view next-vX.Y.Z-alpha.N --repo XMoon/dsh-pi-tui
```

Inspect the visible Release body as well. It must show the
shipped DSH floor, the exact TUI version, and the two most recent compatible
matrix rows (rows without a TUI are skipped and at most one alpha row is
listed); these are derived from `src/dsh-compat-matrix.json`, enforced by the
release-notes gate, and must not be replaced by a manually edited summary.

For the next cycle, `[Unreleased]` is intentionally empty. Its comparison link
names the tag just published (`v...` or `next-v...`, whichever this release
used).
