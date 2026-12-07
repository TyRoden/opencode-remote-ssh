#!/usr/bin/env bash

ACTION="${1:-start}"

# Resolve the stub relative to this script's location — no hardcoded developer paths (see AGENTS.md).
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
STUB_BINARY="${STUB_BINARY:-$PROJECT_ROOT/stub/bin/opencode-remote-stub}"

# Private per-user test dir (0700) so the token/state/log are not predictable world-readable /tmp paths.
TEST_DIR="${TEST_DIR:-${TMPDIR:-/tmp}/opencode-remote-local-test-$(id -u)}"
mkdir -p "$TEST_DIR"
chmod 700 "$TEST_DIR"

TOKEN_FILE="${TOKEN_FILE:-$TEST_DIR/stub.token}"
STATE_DIR="${STATE_DIR:-$TEST_DIR/state}"
LOG_FILE="${LOG_FILE:-$TEST_DIR/stub.log}"
PORT="${PORT:-39217}"

mkdir -p "$STATE_DIR"/{workspaces,sessions,approvals}

# The stub records its pid in stub.pid next to the token file. We only trust that pid when it still
# points at a live stub process (pids get reused), so we never signal or report on an unrelated
# process — and we never fall back to a blanket `pkill -f`, which kills ANY process whose command
# line happens to mention the stub (including the shell that invoked this script).
PID_FILE="$(dirname "$TOKEN_FILE")/stub.pid"

stub_pid() {
    local pid
    pid=$(cat "$PID_FILE" 2>/dev/null) || return 1
    case "$pid" in
        '' | *[!0-9]*) return 1 ;;
    esac
    if [ -r "/proc/$pid/cmdline" ] && tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q 'opencode-remote-stub'; then
        printf '%s' "$pid"
        return 0
    fi
    return 1
}

case "$ACTION" in
    start)
        if [ ! -f "$TOKEN_FILE" ]; then
            # openssl preferred; fall back to od. Fail loudly instead of starting the stub with an
            # empty secret. The token file is created owner-only (0600).
            TOKEN=$(openssl rand -hex 24 2>/dev/null || head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n')
            if [ -z "$TOKEN" ]; then
                echo "ERROR: Failed to generate an auth token (need openssl or od on this machine)."
                exit 1
            fi
            printf '%s' "$TOKEN" > "$TOKEN_FILE"
            chmod 600 "$TOKEN_FILE"
        fi

        if RUNNING_PID=$(stub_pid); then
            echo "Stub already running (pid $RUNNING_PID)"
            exit 0
        fi

        if [ ! -x "$STUB_BINARY" ]; then
            echo "ERROR: Stub binary not found or not executable at $STUB_BINARY (build it first: cd stub && CGO_ENABLED=0 go build -o bin/opencode-remote-stub ./cmd)."
            exit 1
        fi

        echo "Starting stub on port $PORT..."
        nohup "$STUB_BINARY" \
            --listen "127.0.0.1:$PORT" \
            --token-file "$TOKEN_FILE" \
            --state-dir "$STATE_DIR" \
            --log-file "$LOG_FILE" \
            >/dev/null 2>&1 &

        sleep 1

        # The stub writes stub.pid only after it has bound the port, so this also proves the port
        # was actually acquired (a failed bind exits before writing the pid file).
        if RUNNING_PID=$(stub_pid); then
            echo "Stub started (pid $RUNNING_PID)"
        else
            echo "ERROR: Stub failed to start (see $LOG_FILE)"
            exit 1
        fi
        ;;

    stop)
        if RUNNING_PID=$(stub_pid); then
            echo "Stopping stub (pid $RUNNING_PID)..."
            kill "$RUNNING_PID" 2>/dev/null || true
            # The stub also removes its own pid file on clean shutdown; clear it here too so a
            # stub that was SIGKILLed (and left a stale file) does not confuse a later start.
            rm -f "$PID_FILE" 2>/dev/null || true
        else
            echo "Stub not running"
        fi
        ;;

    status)
        if RUNNING_PID=$(stub_pid); then
            echo "Running (pid $RUNNING_PID)"
        else
            echo "Not running"
        fi
        ;;

    test)
        TOKEN=$(cat "$TOKEN_FILE" 2>/dev/null || echo "")
        if [ -z "$TOKEN" ]; then
            echo "ERROR: No token found"
            exit 1
        fi
        echo "Testing health endpoint..."
        curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/global/health"
        echo ""
        echo ""
        echo "Testing workspace adaptor..."
        curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/experimental/workspace/adaptor"
        echo ""
        ;;

    *)
        echo "Usage: $0 [start|stop|status|test]"
        ;;
esac