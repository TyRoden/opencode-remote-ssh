#!/usr/bin/env bash
#
# Single entry point that runs EVERY test suite in the repository and reports a
# per-suite summary. Exits non-zero if any suite fails, so it is safe to use as a
# pre-merge / pre-release gate.
#
#   Usage:  scripts/test-all.sh          (or: npm run test:all from the repo root)
#
# Suites:
#   - Go stub unit + integration tests        (stub/)
#   - Plugin unit tests: state / ssh / index  (plugin/, node assert harness)
#   - Plugin V2 tool tests                    (plugin/, bun)
#   - CLI golden-file tests                   (scripts/test/test-cli.sh)
#   - setup-host launcher tests               (scripts/test/test-setup-host.sh)
#
# The live remote lifecycle harness (scripts/verify-remote-lifecycle.mjs) is NOT run
# here: it requires a configured, reachable SSH host and is invoked explicitly via
# `npm run verify:remote` / `verify-remote-lifecycle.mjs --host <host>`.

set -u

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

PASS=0
FAIL=0
RESULTS=()

# run_suite <name> <function>
# Invokes the suite function in the current shell; records PASS/FAIL by exit code.
# Suites are responsible for their own working directory (they cd inside a subshell).
run_suite() {
    local name="$1"
    local fn="$2"
    echo ""
    echo "================================================================"
    echo ">> $name"
    echo "================================================================"
    if "$fn"; then
        RESULTS+=("PASS  $name")
        PASS=$((PASS + 1))
    else
        RESULTS+=("FAIL  $name")
        FAIL=$((FAIL + 1))
    fi
}

suite_go_stub() {
    ( cd "$REPO_ROOT/stub" && go test ./... )
}

suite_plugin_unit() {
    # npm test builds first, then runs state/ssh/index against dist/.
    ( cd "$REPO_ROOT/plugin" && npm test )
}

suite_plugin_v2() {
    ( cd "$REPO_ROOT/plugin" && npm run test:v2 )
}

suite_cli() {
    bash "$REPO_ROOT/scripts/test/test-cli.sh"
}

suite_setup_host() {
    bash "$REPO_ROOT/scripts/test/test-setup-host.sh"
}

run_suite "go stub tests" suite_go_stub
run_suite "plugin unit tests (state/ssh/index)" suite_plugin_unit
run_suite "plugin v2 tests (bun)" suite_plugin_v2
run_suite "cli golden-file tests" suite_cli
run_suite "setup-host launcher tests" suite_setup_host

echo ""
echo "================================================================"
echo "TEST SUMMARY"
echo "================================================================"
for r in "${RESULTS[@]}"; do
    echo "  $r"
done
echo "----------------------------------------------------------------"
echo "  $PASS passed, $FAIL failed"
echo "================================================================"

if [ "$FAIL" -ne 0 ]; then
    exit 1
fi
exit 0