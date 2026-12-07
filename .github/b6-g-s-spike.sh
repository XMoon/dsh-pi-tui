#!/usr/bin/env bash
# Temporary G-S v1.3 experiment only. Native Vitest and Supervisor remain owners.
set -eo pipefail
: "${ROOT:?}" "${ROW:?}"
NEW="$ROOT/inputs/new/xmoon76-dsh-pi-tui-0.5.9.tgz"
L3OLD="$ROOT/inputs/old/xmoon76-dsh-pi-tui-0.5.9.tgz"
MIXOLD="$ROOT/inputs/MIXOLD.tgz"
UOLD="$ROOT/inputs/U-OLD.tgz"
PIN=0.2.2-rc.5
B=test/integration/split-process/business
O=test/integration/split-process/optional
W=test/integration/split-process/browser
U=test/integration/split-upgrade
hash() { shasum -a 256 "$1" | cut -d' ' -f1; }
case "$1" in
  inputs)
    test "$(hash "$NEW")" = f00439f04b9235204a07a4bb08aeddf8f6852458ab0bea390bee6e18aec68d34
    chmod 0444 "$NEW"
    echo "NEW $(hash "$NEW")"
    if [[ -d "$ROOT/inputs/old" ]]; then
      test "$(hash "$L3OLD")" = ce518ca761c8429dc66222897bd94e6792cccb5ea1dbcb37770cf9df450a0de6
      chmod 0444 "$L3OLD"
      echo "L3OLD $(hash "$L3OLD")"
    fi
    ;;
  tools)
    node --version
    pnpm --version
    pnpm exec vitest --version
    git --version
    command -v lsof
    if ! command -v tmux; then
      if [[ "$(uname)" == Darwin ]]; then brew install tmux
      else sudo apt-get update && sudo apt-get install -y tmux; fi
    fi
    tmux -V
    if [[ "$(uname)" == Darwin ]]; then
      npm install --prefix "$ROOT/tools/dsh" --no-audit --no-fund --loglevel=error "@deepseek-ai/dsh@$PIN"
      anchor="$(node -p "require('node:fs').realpathSync(process.argv[1])" "$ROOT/tools/dsh/node_modules/@deepseek-ai/dsh/package.json")"
      export SPLIT_PROCESS_DSH_ANCHOR="$anchor"
      node --input-type=module -e '
        import { resolveDshKoffi } from "./src/runtime/native-process/installed-dsh.ts";
        import { readKernelProcess } from "./src/runtime/native-process/identity.ts";
        import { readFileSync } from "node:fs";
        const anchor = process.env.SPLIT_PROCESS_DSH_ANCHOR;
        const manifest = JSON.parse(readFileSync(anchor, "utf8"));
        if (manifest.version !== "0.2.2-rc.5") throw Error("Darwin DSH pin");
        resolveDshKoffi(anchor);
        const identity = readKernelProcess(process.pid);
        console.log("Darwin kernel self-observation:", identity.kind);
        if (identity.kind !== "alive") throw Error("NOT_VERIFIED_DARWIN_KERNEL");
      '
      echo "SPLIT_PROCESS_DSH_ANCHOR=$anchor" >> "$GITHUB_ENV"
    fi
    case "$ROW" in
      W|DW)
        tools="$ROOT/tools/browser"
        npm install --prefix "$tools" --no-save --no-audit --no-fund --ignore-scripts "playwright@$PLAYWRIGHT_VERSION"
        export PLAYWRIGHT_BROWSERS_PATH="$tools/browsers"
        if [[ "$(uname)" == Darwin ]]; then "$tools/node_modules/.bin/playwright" install chromium
        else "$tools/node_modules/.bin/playwright" install --with-deps chromium; fi
        echo "SPLIT_PROCESS_PLAYWRIGHT_ROOT=$tools" >> "$GITHUB_ENV"
        echo "SPLIT_PROCESS_PLAYWRIGHT_BROWSERS=$tools/browsers" >> "$GITHUB_ENV"
        ;;
      manager|systemd-path)
        systemctl --user show-environment >/dev/null || { echo "NOT_VERIFIED_HOSTED_SYSTEMD"; exit 1; }
        ;;
      darwin-manager)
        launchctl print "gui/$(id -u)" >/dev/null || { echo "NOT_VERIFIED_HOSTED_LAUNCHD"; exit 1; }
        ;;
    esac
    ;;
  mixed)
    git -C mixed-source worktree add --detach "$ROOT/worktrees/mixed" 03affb36b25f82a9c81f1b2c7ad9a7cb36528373
    (
      cd "$ROOT/worktrees/mixed"
      pnpm install --frozen-lockfile
      pnpm build
      pnpm pack:artifact
      cp xmoon76-dsh-pi-tui-0.5.8.tgz "$MIXOLD"
      chmod 0444 "$MIXOLD"
      echo "MIXOLD $(hash "$MIXOLD")"
    )
    git -C mixed-source worktree remove --force "$ROOT/worktrees/mixed"
    ;;
  active-input)
    # Same frozen production tree as the actual NEW; only the two loaded entry
    # modules receive the temporary, semantically inert build stimulus.
    owner=src/app/host/pi-tui-host-runtime-owner.ts
    prefs=src/app/config/preferences.ts
    git diff --exit-code 2e9729685b5ea6c2a7def87198a3f6dd475d4ca5 -- . ':!.github'
    test -z "$(git status --porcelain --untracked-files=no)"
    trap 'git restore -- "$owner" "$prefs"; rm -f xmoon76-dsh-pi-tui-0.5.9.tgz' EXIT
    for file in "$owner" "$prefs"; do
      printf '\nexport const qualificationBuildMarker = "b6-g-u-old"\n' >> "$file"
    done
    git diff --check
    git diff -- "$owner" "$prefs"
    pnpm build
    pnpm pack:artifact
    cp xmoon76-dsh-pi-tui-0.5.9.tgz "$UOLD"
    chmod 0444 "$UOLD"
    git restore -- "$owner" "$prefs"
    python3 - "$UOLD" "$NEW" <<'PY'
import sys, tarfile, hashlib
with tarfile.open(sys.argv[1]) as old, tarfile.open(sys.argv[2]) as new:
    assert old.extractfile('package/package.json').read() == new.extractfile('package/package.json').read(), 'INPUT_UNQUALIFIED: manifest bytes differ'
    for name in ('host-runtime-owner.mjs', 'preferences.mjs'):
        a = old.extractfile('package/dist/' + name).read()
        b = new.extractfile('package/dist/' + name).read()
        assert a != b and b'b6-g-u-old' in a and b'b6-g-u-old' not in b, 'INPUT_UNQUALIFIED: loaded entry stimulus ' + name
        print(name, hashlib.sha256(a).hexdigest(), hashlib.sha256(b).hexdigest())
PY
    echo "U-OLD $(hash "$UOLD")"
    ;;
  run) ;;
  *) exit 2 ;;
esac
[[ "$1" == run ]] || exit 0

export SPLIT_VITEST_PNPM_CACHE_ROOT="$ROOT/cache"
export SPLIT_VITEST_CANDIDATE_TGZ="$NEW"
unset SPLIT_VITEST_PROCESS_PROBE_POINT SPLIT_VITEST_PUBLIC_AUTHORITY_CONTROL
unset SPLIT_PROCESS_MANAGED_HOST_ISOLATED SPLIT_VITEST_LAUNCHD_ISOLATED
unset SPLIT_VITEST_UPGRADE_POLICY SPLIT_VITEST_UPGRADE_OLD_TGZ SPLIT_VITEST_UPGRADE_NEW_TGZ
unset NAF1_NATIVE_EVIDENCE_DIR
status=0
unsafe=0
# Separate scene roots per native invocation. Cache is the existing content-only cache.
run_lane() {
  local label="$1" project="$2"; shift 2
  if [[ "$unsafe" != 0 ]]; then echo "BLOCKED_UNPROVEN_TERMINAL $label"; return 0; fi
  local scene="$ROOT/scenes/$label"
  mkdir -m 700 "$scene"
  export SPLIT_VITEST_TMP_BASE="$scene"
  local rc=0
  local args=() skip=0 arg
  for arg in "$@"; do
    if [[ "$skip" == 1 ]]; then skip=0; continue; fi
    if [[ "$arg" == --testNamePattern ]]; then skip=1; continue; fi
    if [[ "$arg" == --maxWorkers=* ]]; then continue; fi
    args+=("$arg")
  done
  echo "START $label $(date -u +%FT%TZ)"
  if pnpm exec vitest list --config vitest.split.config.ts --project "$project" --filesOnly --json="$ROOT/reports/$label-files.json" "${args[@]}"; then
    pnpm exec vitest run --config vitest.split.config.ts --project "$project" --retry=0 --passWithNoTests=false --reporter=default --reporter=json --outputFile="$ROOT/reports/$label.json" "$@" || rc=$?
  else
    rc=$?
  fi
  echo "END $label exit=$rc $(date -u +%FT%TZ)"
  if [[ "$rc" != 0 ]]; then status=1; fi
  # Project the actual Supervisor receipts without copying private paths,
  # identity material, logs or profiles. Unknown terminal stops this job's next lane.
  node --input-type=module - "$scene" "$ROOT/reports/$label-terminal.json" "$ROOT/reports/$label.json" <<'JS' || { unsafe=1; status=1; }
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [base, output, report] = process.argv.slice(2)
const dir = join(base, 'split-resources')
const receipts = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(dir,f),'utf8'))) : []
const facts = receipts.map(r => ({
  phase:r.phase, rootExists:typeof r.sceneRoot === 'string' && existsSync(r.sceneRoot),
  hostsExited:r.cleanup?.hostsExited, hostSeatFree:r.cleanup?.hostSeatFree,
  qualificationSeatFree:r.cleanup?.qualificationSeatFree, completedAt:r.cleanup?.completedAt
}))
const remaining = readdirSync(base).filter(n=>n!=='split-resources').length
const passed = existsSync(report) ? JSON.parse(readFileSync(report,'utf8')).numPassedTests : null
writeFileSync(output, JSON.stringify({passed,remaining,receipts:facts},null,2))
console.log(JSON.stringify({passed,remaining,receipts:facts.length,phases:facts.map(r=>r.phase)}))
if (!facts.length || remaining || facts.some(r=>!['FINALIZED','ABORTED_CLEAN'].includes(r.phase)||r.rootExists||r.hostsExited===false||r.hostSeatFree===false||r.qualificationSeatFree===false)) process.exit(1)
JS
  if [[ "$rc" == 0 ]]; then
    node -e 'const r=require(process.argv[1]);if(!(r.numPassedTests>0))process.exit(1)' "$ROOT/reports/$label.json" || status=1
  fi
  return 0
}
pair() {
  export SPLIT_VITEST_UPGRADE_OLD_TGZ="$1"
  export SPLIT_VITEST_UPGRADE_NEW_TGZ="$NEW"
}
cross() {
  local label="$1" file="${2:-$U/cross-build-compatibility.vitest.ts}"
  # Precisely the accepted temporary call, no shared guard change.
  node - "$file" <<'JS'
const fs=require('node:fs'), file=process.argv[2], src=fs.readFileSync(file,'utf8')
const from='await createUpgradeScene()'
if(src.split(from).length!==2)throw Error('unexpected call site')
fs.writeFileSync(file,src.replace(from,"await createUpgradeScene({ policy: 'compatibility' })"))
JS
  git diff -- "$file"
  run_lane "$label" split-upgrade "$file"
  git restore -- "$file"
}
case "$ROW" in
  B-*)
    if [[ "$ROW" == B-1 ]]; then
      pnpm exec vitest list --config vitest.split.config.ts --project split-process-business --filesOnly --json="$ROOT/reports/B-unsharded-files.json"
    fi
    run_lane "$ROW" split-process-business --maxWorkers=4 --shard="$SHARD"
    ;;
  O) run_lane O split-process-optional --maxWorkers=2 ;;
  W) run_lane W split-process-browser ;;
  manager)
    export SPLIT_PROCESS_MANAGED_HOST_ISOLATED=1
    run_lane S split-process-systemd
    pair "$L3OLD"
    run_lane US split-upgrade-systemd
    ;;
  mixed-restore)
    pair "$MIXOLD"
    run_lane U-M split-upgrade "$U/client-reload.vitest.ts"
    pair "$L3OLD"
    export SPLIT_VITEST_UPGRADE_POLICY=compatibility
    run_lane U-C split-upgrade "$U/client-reload.vitest.ts" --testNamePattern '^the production /reload-client command keeps the peer Session and held Turn while replacing only the requested Client$'
    ;;
  distinct-native-old)
    pair "$L3OLD"
    cross U-P-cross
    run_lane K1 split-upgrade-compatibility "$U/native-compatibility-old-client.vitest.ts"
    ;;
  active)
    pair "$UOLD"
    cross U-P-active "$U/active-profile-host-upgrade.vitest.ts"
    ;;
  systemd-path)
    # The test owns a synthetic HOME/default pnpm path, while the hosted
    # package-manager setup injects a different explicit PNPM_HOME.
    # Keep PATH (including the real pnpm executable) and all test assertions.
    printf 'Hosted tool PNPM_HOME was %s\n' "${PNPM_HOME-unset}"
    unset PNPM_HOME
    command -v pnpm
    pnpm --version
    export SPLIT_PROCESS_MANAGED_HOST_ISOLATED=1
    run_lane S-path split-process-systemd test/integration/split-process/systemd/host-default-environment.vitest.ts
    ;;
  target-invalid)
    # This negative installs only pair.old, then removes the active profile
    # target; pair.new is never installed. Exercise current candidate behavior.
    export SPLIT_VITEST_UPGRADE_OLD_TGZ="$NEW"
    export SPLIT_VITEST_UPGRADE_NEW_TGZ="$L3OLD"
    export SPLIT_VITEST_UPGRADE_POLICY=compatibility
    run_lane U-target-invalid split-upgrade "$U/client-reload.vitest.ts" --testNamePattern '^the destructive target-invalid refusal keeps the live old Host, Session and held Turn$'
    ;;
  chooser-fix)
    run_lane chooser-fix split-process-business "$B/workspace-directory-chooser.vitest.ts"
    ;;
  pin-fix)
    run_lane pin-fix split-process-business "$B/session-workspace.vitest.ts" --testNamePattern '^pins a sibling through the real Actions page, reads it back across Clients and a Host restart, and archive removes it$'
    ;;
  unread-diagnostic)
    # One-off observation of the anomalous synthetic draft, not a new test
    # protocol or permission to accept an incorrect draft.
    export GS_UNREAD_DIAGNOSTIC="$ROOT/reports/unread-cells.json"
    supervisor=test/support/split-host-supervisor.mjs
    workspace="$B/session-workspace.vitest.ts"
    python3 - "$supervisor" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1])
s = p.read_text()
old = """  const text = await withProcessNativeOperation('client-text', handle.clientId, () => handle.terminal.text({ full: false }))
  return { text }
}"""
new = """  const text = await withProcessNativeOperation('client-text', handle.clientId, async () => {
    const text = await handle.terminal.text({ full: false })
    const out = process.env.GS_UNREAD_DIAGNOSTIC
    if (out && handle.label === 'completion-unread-b' && !existsSync(out)) {
      const seed = 'B sibling seed-c1-nonblank-seed'
      const rows = text.split('\\n')
      const row = rows.findIndex(line => line.includes(seed + '……'))
      if (row !== -1) {
        const start = rows[row].indexOf(seed)
        const cells = await handle.terminal.cells(start, row, seed.length + 4, 1)
        const cursor = await handle.terminal.getCursor()
        const after = await handle.terminal.text({ full: false })
        writeFileSync(out, JSON.stringify({ row, start, cells, cursor, sameObservedRow: after.split('\\n')[row] === rows[row] }, null, 2), { mode: 0o600 })
      }
    }
    return text
  })
  return { text }
}"""
assert s.count(old) == 1
p.write_text(s.replace(old, new))
PY
    python3 - "$workspace" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1])
s = p.read_text()
old = """  const started = Date.now()
  for (;;) {
    const draft = composerDraft(await client.text())
    if (matchesKnownDraft(draft, expected)) return"""
new = """  const started = Date.now()
  let cursorControl = false
  for (;;) {
    const draft = composerDraft(await client.text())
    if (!cursorControl && client.label === 'completion-unread-b'
      && expected === 'B sibling seed-c1-nonblank-seed' && draft === expected + '……') {
      cursorControl = true
      console.info('UNREAD_DIAGNOSTIC: observed two suffix glyphs; move cursor once, do not edit draft')
      await client.press('Left')
      continue
    }
    if (matchesKnownDraft(draft, expected)) {
      if (cursorControl) console.info('UNREAD_DIAGNOSTIC: exact draft after cursor-only movement')
      return
    }"""
assert s.count(old) == 1
p.write_text(s.replace(old, new))
PY
    run_lane unread-diagnostic split-process-business "$B/session-workspace.vitest.ts" --testNamePattern '^shows a real non-current completion unread and clears it after committed navigation$'
    git restore -- "$supervisor" "$workspace"
    ;;
  DB)
    run_lane DB-seat-acp split-process-business "$B/host-seat.vitest.ts" "$B/acp-listener-lifecycle.vitest.ts" "$B/acp-profile-isolation.vitest.ts"
    run_lane DB-auth split-process-business "$B/transport-authentication.vitest.ts" --testNamePattern '^(refuses unsafe or forged Host discovery facts without killing or replacing the live owner|cancels an installed Client during an in-flight authentication without disturbing the Host or peer)$'
    export SPLIT_VITEST_PUBLIC_AUTHORITY_CONTROL=1
    run_lane DB-public split-process-business "$B/public-daemon-entry.vitest.ts" --testNamePattern '^(starts one real public daemon Client and Host from the installed CLI|two cold public daemon launches converge on one authenticated Host|rejects unproven native public process observations)$'
    unset SPLIT_VITEST_PUBLIC_AUTHORITY_CONTROL
    run_lane DB-acp-start split-process-business "$B/acp-startup-preference.vitest.ts" --testNamePattern '^a cold On preference fails soft on an owned foreign occupant and the same Host repairs$'
    run_lane DB-native split-process-business "$B/native-client.vitest.ts" --testNamePattern '^qualifies the installed Native Client attachment and realm lifecycle$'
    run_lane DB-signals split-process-business "$B/client-lifecycle.vitest.ts" --testNamePattern '^(delivers a real SIGINT to the business PID with code 130 and keeps Host history|treats a Host SIGHUP as carrier loss and discovers a new Host for the next Client)$'
    ;;
  DO)
    run_lane DO-concurrency split-process-optional "$O/independent-daemon-concurrency.vitest.ts"
    run_lane DO-control split-process-optional "$O/independent-daemon-control.vitest.ts" --testNamePattern '^controls an independent Host through the installed daemon CLI without a service definition$'
    run_lane DO-stdio split-process-optional "$O/acp-view-carriers.vitest.ts" --testNamePattern '^the public stdio bridge serves shared Views, cancellation and an orderly real EOF$'
    ;;
  DW)
    run_lane DW split-process-browser "$W/web-session-cooperation.vitest.ts" --testNamePattern '^tui business process kill keeps the browser page and the durable session$'
    ;;
  darwin-manager)
    export SPLIT_VITEST_LAUNCHD_ISOLATED=1
    run_lane L split-process-launchd
    pair "$L3OLD"
    run_lane UL split-upgrade-launchd
    ;;
  DC)
    pair "$L3OLD"
    cross DC
    ;;
  *) exit 2 ;;
esac
exit "$status"
