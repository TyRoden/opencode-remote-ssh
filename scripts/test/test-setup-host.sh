#!/usr/bin/env bash
# Regression tests for setup-host.sh's remote stub launcher (start_stub_remote).
#
# The bug these guard: the launcher used to be
#     ssh_cmd "python2 - <<'PY' ... || python - <<'PY' ... PY"
# i.e. two heredocs on one line with a single terminator. Bash reads the first heredoc up to `PY`
# and the second hits end-of-file, so the fallback interpreter received an EMPTY program, exited 0,
# and the launcher reported success without ever starting the stub (silent false success).
#
# These tests run start_stub_remote against a fake ssh (which just executes the "remote" command
# locally) so they need no live host, no network, and no OpenCode. They are safe for CI.
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SETUP="$SCRIPT_DIR/../setup-host.sh"

PASS=0
FAIL=0
TMPROOT="$(mktemp -d)"
trap 'rm -rf "$TMPROOT"; [ -n "${STUB_PID:-}" ] && kill "$STUB_PID" 2>/dev/null' EXIT

ok()  { PASS=$((PASS+1)); echo "  ok   - $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL - $1"; }
check() { if [ "$2" -eq 0 ]; then ok "$1"; else bad "$1"; fi; }

# Extract start_stub_remote into a sourceable file (the script itself is not source-safe).
extract_launcher() { # $1 = setup-host.sh path, $2 = output file
  sed -n '/^start_stub_remote()/,/^}/p' "$1" > "$2"
}

# Run the extracted launcher with a fake ssh_cmd that executes the remote command locally.
# $1 = setup-host.sh path, $2 = REMOTE_BASE, $3 = PATH to use for the "remote" shell.
run_launcher() {
  local fn="$TMPROOT/fn.sh"
  extract_launcher "$1" "$fn"
  (
    # shellcheck disable=SC1090
    source "$fn"
    ssh_cmd() { bash -c "$1"; }
    REMOTE_BASE="$2"
    export REMOTE_BASE
    PATH="$3" start_stub_remote
  )
}

echo "== setup: controlled fake-bin (only a 'python' interpreter available) =="
FAKEBIN="$TMPROOT/bin"
mkdir -p "$FAKEBIN" "$TMPROOT/base"
ln -s /bin/bash "$FAKEBIN/bash"
ln -s /usr/bin/cat "$FAKEBIN/cat"
RECORDED="$TMPROOT/recorded.txt"
cat > "$FAKEBIN/python" <<EOF
#!/bin/bash
cat > "$RECORDED"
exit 0
EOF
chmod +x "$FAKEBIN/python"

echo "== test 1: only-python PATH delivers a NON-EMPTY script to the interpreter =="
rm -f "$RECORDED"
run_launcher "$SETUP" "$TMPROOT/base" "$FAKEBIN" >/dev/null 2>&1
bytes="$(wc -c < "$RECORDED" 2>/dev/null || echo 0)"
check "interpreter received a non-empty script (bytes>0)" "$([ "${bytes:-0}" -gt 0 ]; echo $?)"
check "delivered script references the stub binary" "$(grep -q 'opencode-remote-stub' "$RECORDED" 2>/dev/null; echo $?)"
check "delivered script is the Popen launcher (not empty/garbage)" "$(grep -q 'subprocess.Popen' "$RECORDED" 2>/dev/null; echo $?)"

echo "== test 2: launcher exits NON-ZERO when the stub binary cannot start (no false success) =="
# Use the real python3 and a REMOTE_BASE with no stub binary: Popen raises, launcher must fail loudly.
rm -f "$RECORDED"
run_launcher "$SETUP" "$TMPROOT/base" "$PATH" >"$TMPROOT/loud.out" 2>&1
rc=$?
check "launcher exit code is non-zero when stub is missing" "$([ "$rc" -ne 0 ]; echo $?)"

echo "== test 3: launcher resolves python3 first when it is available =="
# A fake python3 that records stdin must win over any later interpreter on PATH.
mkdir -p "$TMPROOT/prefbin"
ln -s /bin/bash "$TMPROOT/prefbin/bash"
ln -s /usr/bin/cat "$TMPROOT/prefbin/cat"
cat > "$TMPROOT/prefbin/python3" <<EOF
#!/bin/bash
cat > "$RECORDED"
exit 0
EOF
chmod +x "$TMPROOT/prefbin/python3"
rm -f "$RECORDED"
run_launcher "$SETUP" "$TMPROOT/base" "$TMPROOT/prefbin:$PATH" >/dev/null 2>&1
bytes="$(wc -c < "$RECORDED" 2>/dev/null || echo 0)"
check "python3-preferring PATH delivers a non-empty script" "$([ "${bytes:-0}" -gt 0 ]; echo $?)"

echo ""
echo "test-setup-host: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
