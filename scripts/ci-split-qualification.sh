#!/usr/bin/env bash
# Execute the applicable Release roles with the existing native Vitest CLI.
set -euo pipefail
: "${SPLIT_ROOT:?}" "${SPLIT_LANE:?}" "${SPLIT_VITEST_CANDIDATE_TGZ:?}"
NEW="$SPLIT_VITEST_CANDIDATE_TGZ"
COMPATIBLE="$SPLIT_ROOT/inputs/compatible.tgz"
MIXED="$SPLIT_ROOT/inputs/mixed.tgz"
ACTIVE="$SPLIT_ROOT/inputs/active.tgz"
C=test/integration/split-process/core
B=test/integration/split-process/business
O=test/integration/split-process/optional
W=test/integration/split-process/browser
U=test/integration/split-upgrade
unset SPLIT_VITEST_PROCESS_PROBE_POINT SPLIT_VITEST_PUBLIC_AUTHORITY_CONTROL
unset SPLIT_PROCESS_MANAGED_HOST_ISOLATED SPLIT_VITEST_LAUNCHD_ISOLATED
unset SPLIT_VITEST_UPGRADE_POLICY SPLIT_VITEST_UPGRADE_OLD_TGZ SPLIT_VITEST_UPGRADE_NEW_TGZ

run_native() {
  local label="$1" project="$2"; shift 2
  local scene="$SPLIT_ROOT/scenes/$label"
  mkdir -m 700 "$scene"
  SPLIT_VITEST_TMP_BASE="$scene" pnpm exec vitest run \
    --config vitest.split.config.ts --project "$project" --retry=0 \
    --passWithNoTests=false --reporter=default --reporter=json \
    --outputFile="$SPLIT_ROOT/reports/$label.json" "$@"
}

run_full() {
  local label="$1" project="$2"; shift 2
  run_native "$label" "$project" "$@"
  node scripts/ci-split-results.mjs "$SPLIT_ROOT/reports/$label.json" "$project" ''
}

run_selected() {
  local label="$1" project="$2" file="$3"; shift 3
  local pattern
  pattern="$(node -e 'console.log("^(" + process.argv.slice(1).map(RegExp.escape).join("|") + ")$")' "$@")"
  run_native "$label" "$project" "$file" --testNamePattern "$pattern"
  node scripts/ci-split-results.mjs "$SPLIT_ROOT/reports/$label.json" "$project" "$file" "$@"
}

run_parallel() {
  local status=0 pid
  for pid in "$@"; do
    wait "$pid" || status=1
  done
  return "$status"
}

pair() {
  export SPLIT_VITEST_UPGRADE_OLD_TGZ="$1"
  export SPLIT_VITEST_UPGRADE_NEW_TGZ="$2"
  export SPLIT_VITEST_UPGRADE_POLICY="$3"
}

reload_title='the production /reload-client command keeps the peer Session and held Turn while replacing only the requested Client'

case "$SPLIT_LANE" in
  core-*)
    run_full "$SPLIT_LANE" split-process-core --maxWorkers=2 --shard="${SPLIT_SHARD:?}"
    ;;
  business-*)
    run_full "$SPLIT_LANE" split-process-business --maxWorkers=4 --shard="${SPLIT_SHARD:?}"
    ;;
  optional) run_full optional split-process-optional --maxWorkers=2 ;;
  browser) run_full browser split-process-browser ;;
  systemd-*)
    # The default-PATH case owns a synthetic HOME, not setup's explicit PNPM_HOME.
    unset PNPM_HOME
    systemctl --user show-environment >/dev/null
    export SPLIT_PROCESS_MANAGED_HOST_ISOLATED=1
    run_full "$SPLIT_LANE" split-process-systemd --shard="${SPLIT_SHARD:?}"
    ;;
  upgrade-systemd)
    unset PNPM_HOME
    systemctl --user show-environment >/dev/null
    export SPLIT_PROCESS_MANAGED_HOST_ISOLATED=1
    pair "$COMPATIBLE" "$NEW" default
    run_full upgrade-systemd split-upgrade-systemd
    ;;
  upgrade-reload)
    pair "$MIXED" "$NEW" default
    run_selected mixed-reload split-upgrade "$U/client-reload.vitest.ts" \
      "$reload_title" 'an old local/2 Client refuses a live local/3 Host without authenticating or mutating its Turn'
    pair "$COMPATIBLE" "$NEW" default
    run_selected compatible-reload split-upgrade "$U/client-reload.vitest.ts" "$reload_title"
    # This case removes the installed target of the running current build.
    # The second artifact admits a distinct pair; it is not a downgrade proof.
    pair "$NEW" "$COMPATIBLE" default
    run_selected target-invalid split-upgrade "$U/client-reload.vitest.ts" \
      'the destructive target-invalid refusal keeps the live old Host, Session and held Turn'
    ;;
  upgrade-compat)
    pair "$COMPATIBLE" "$NEW" default
    run_full cross-build split-upgrade "$U/cross-build-compatibility.vitest.ts"
    run_full native-old-client split-upgrade-compatibility "$U/native-compatibility-old-client.vitest.ts"
    ;;
  active-upgrade)
    pair "$ACTIVE" "$NEW" compatibility
    run_full active-upgrade split-upgrade "$U/active-profile-host-upgrade.vitest.ts"
    ;;
  darwin-native)
    run_full darwin-seat-acp split-process-core --maxWorkers=2 \
      "$C/host-seat.vitest.ts" "$C/acp-listener-lifecycle.vitest.ts" "$C/acp-profile-isolation.vitest.ts" &
    pid_seat=$!
    (
      run_selected darwin-auth split-process-core "$C/transport-authentication.vitest.ts" \
        'refuses unsafe or forged Host discovery facts without killing or replacing the live owner'
      run_selected darwin-native split-process-core "$C/native-client.vitest.ts" \
        'qualifies the installed Native Client attachment and realm lifecycle'
      run_full darwin-concurrency split-process-optional "$O/independent-daemon-concurrency.vitest.ts"
    ) &
    pid_aux=$!
    run_parallel "$pid_seat" "$pid_aux"
    ;;
  launchd)
    launchctl print "gui/$(id -u)" >/dev/null
    export SPLIT_VITEST_LAUNCHD_ISOLATED=1
    run_full launchd split-process-launchd --maxWorkers=2 --fileParallelism=true &
    pid_launchd=$!
    (
      pair "$COMPATIBLE" "$NEW" default
      run_full upgrade-launchd split-upgrade-launchd
    ) &
    pid_upgrade=$!
    run_parallel "$pid_launchd" "$pid_upgrade"
    ;;
  selected)
    file="${SPLIT_PROCESS_TEST_FILE:?}"
    case "$file" in
      "$C"/*.vitest.ts) project=split-process-core ;;
      "$B"/*.vitest.ts) project=split-process-business ;;
      "$O"/*.vitest.ts) project=split-process-optional ;;
      "$W"/*.vitest.ts) project=split-process-browser ;;
      *) echo "Select a core, business, browser or optional Vitest file" >&2; exit 1 ;;
    esac
    pnpm exec vitest list --config vitest.split.config.ts --project "$project" \
      --filesOnly --json="$SPLIT_ROOT/reports/selected-files.json" "$file"
    node --input-type=module - "$SPLIT_ROOT/reports/selected-files.json" "$project" "$file" <<'JS'
import { readFileSync } from 'node:fs'
import { relative } from 'node:path'
const [report, project, file] = process.argv.slice(2)
const files = JSON.parse(readFileSync(report, 'utf8'))
if (files.length !== 1 || files[0].projectName !== project ||
    relative(process.cwd(), files[0].file) !== file) {
  throw new Error(`Expected exactly one discovered file in ${project}: ${file}`)
}
JS
    run_native selected "$project" "$file"
    node scripts/ci-split-results.mjs "$SPLIT_ROOT/reports/selected.json" "$project" "$file"
    ;;
  *) echo "Unknown Split qualification lane: $SPLIT_LANE" >&2; exit 1 ;;
esac
