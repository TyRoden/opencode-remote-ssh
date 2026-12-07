#!/usr/bin/env bash
set -e

usage() {
    echo "Usage: $0 <host> <user> [port] [identity-file]"
    echo ""
    echo "Set up a remote host for opencode-remote-ssh by:"
    echo "  1. Verifying SSH connectivity"
    echo "  2. Creating remote install directories"
    echo "  3. Uploading the Go stub binary"
    echo "  4. Generating an auth token"
    echo "  5. Starting the stub"
    echo ""
    echo "This script installs and starts the remote stub."
    echo "OpenCode still needs to connect through the plugin at runtime."
    echo ""
    echo "Example: $0 10.0.0.10 ops 22 ~/.ssh/id_ed25519"
    exit 1
}

if [ $# -lt 2 ]; then
    usage
fi

HOST="$1"
USER="$2"
PORT="${3:-22}"
IDENTITY="${4:-}"
IDENTITY_EXPANDED=""
# Ensure ~/.ssh exists so accept-new can persist host keys to the real known_hosts.
mkdir -p "$HOME/.ssh" 2>/dev/null || true
CONTROL_SOCKET="/tmp/ssh-control-$HOST-$USER"
SSH_OPTS="-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=$HOME/.ssh/known_hosts -o ConnectTimeout=10 -o ControlMaster=auto -o ControlPath=$CONTROL_SOCKET -o ControlPersist=300 -p $PORT"
SCP_OPTS="-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=$HOME/.ssh/known_hosts -o ConnectTimeout=10 -o ControlMaster=auto -o ControlPath=$CONTROL_SOCKET -o ControlPersist=300 -P $PORT"

if [ -n "$IDENTITY" ]; then
    IDENTITY_EXPANDED="${IDENTITY/#\~/$HOME}"
    if [ -f "$IDENTITY_EXPANDED" ]; then
        SSH_OPTS="$SSH_OPTS -i $IDENTITY_EXPANDED"
        SCP_OPTS="$SCP_OPTS -i $IDENTITY_EXPANDED"
    else
        echo "Warning: identity file '$IDENTITY_EXPANDED' not found, ignoring"
        IDENTITY=""
        IDENTITY_EXPANDED=""
    fi
fi

if [ -z "$SSH_AUTH_SOCK" ] && [ -f "$HOME/.ssh-agent" ]; then
    # shellcheck disable=SC1090
    source "$HOME/.ssh-agent"
fi

if [ -z "$IDENTITY" ]; then
    IDENTITY="$HOME/.ssh/opencode-remote-$HOST"
    IDENTITY_EXPANDED="$IDENTITY"
    if [ ! -f "$IDENTITY_EXPANDED" ]; then
        echo "Generating dedicated SSH key for this host..."
        ssh-keygen -t ed25519 -f "$IDENTITY_EXPANDED" -N "" -C "opencode-remote-$HOST" >/dev/null 2>&1
        chmod 600 "$IDENTITY_EXPANDED"
    fi
    SSH_OPTS="$SSH_OPTS -i $IDENTITY_EXPANDED"
    SCP_OPTS="$SCP_OPTS -i $IDENTITY_EXPANDED"
fi

test_connection() {
    if [ -f "$IDENTITY_EXPANDED" ]; then
        ssh -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$HOME/.ssh/known_hosts" -o ConnectTimeout=10 -o BatchMode=yes -i "$IDENTITY_EXPANDED" -p "$PORT" "$USER@$HOST" "echo ok" 2>/dev/null && return 0
    fi
    ssh -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$HOME/.ssh/known_hosts" -o ConnectTimeout=10 -o BatchMode=yes $SSH_OPTS "$USER@$HOST" "echo ok" 2>/dev/null
}

add_key_via_password() {
    echo "No SSH key works. Trying password authentication to add the generated key..."

    if ! command -v sshpass >/dev/null 2>&1; then
        echo ""
        echo "sshpass is not installed on this machine."
        echo "Add this public key to ~/.ssh/authorized_keys on $USER@$HOST, then rerun the script:"
        echo ""
        cat "${IDENTITY_EXPANDED}.pub"
        echo ""
        return 1
    fi

    if [ -n "${SSHPASS:-}" ]; then
        echo "Using password from SSHPASS environment variable for $USER@$HOST"
    else
        echo -n "Enter password for $USER@$HOST: "
        read -r -s SSHPASS
        echo ""
        export SSHPASS
    fi

    if [ ! -f "${IDENTITY_EXPANDED}.pub" ]; then
        echo "ERROR: Public key not found at ${IDENTITY_EXPANDED}.pub"
        return 1
    fi

    PUBKEY=$(cat "${IDENTITY_EXPANDED}.pub")
    sshpass -e ssh -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$HOME/.ssh/known_hosts" -o ConnectTimeout=10 -p "$PORT" "$USER@$HOST" "mkdir -p ~/.ssh && chmod 700 ~/.ssh && printf '%s\n' '$PUBKEY' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys" 2>/dev/null || {
        echo "Failed to add key via password"
        return 1
    }

    echo "Key added successfully. Retrying SSH..."
}

print_manual_key_install_steps() {
    local public_key
    public_key=$(cat "${IDENTITY_EXPANDED}.pub")

    echo ""
    echo "Alternative automated option:"
    echo "1. Install sshpass on your local machine."
    echo "2. Re-run this same setup command."
    echo "3. The script can then prompt for the remote password once and install the key automatically."
    echo ""
    echo "Manual setup steps:"
    echo "1. SSH to $USER@$HOST using your normal password-based login:"
    echo "   ssh -p $PORT $USER@$HOST"
    echo "2. On the remote host, run these commands exactly:"
    echo "   mkdir -p ~/.ssh"
    echo "   chmod 700 ~/.ssh"
    echo "   printf '%s\\n' '$public_key' >> ~/.ssh/authorized_keys"
    echo "   chmod 600 ~/.ssh/authorized_keys"
    echo "3. Exit the remote shell."
    echo "4. Re-run this setup command:"
    echo "   $0 $HOST $USER $PORT ${IDENTITY:-}"
    echo ""
    echo "Generated public key:"
    echo "$public_key"
    echo ""
    echo "Local public key file: ${IDENTITY_EXPANDED}.pub"
}

if ! test_connection >/dev/null 2>&1; then
    if add_key_via_password; then
        sleep 2
    else
        echo "ERROR: Could not authenticate to remote host automatically"
        echo "Please ensure you can connect to $USER@$HOST via SSH or install the generated public key manually."
        print_manual_key_install_steps
        exit 1
    fi
fi

ssh_cmd() {
    ssh $SSH_OPTS "$USER@$HOST" "$@"
}

start_stub_remote() {
    # Single heredoc with the interpreter resolved BEFORE it (the proven ssh.ts pattern). The old
    # "python2 - <<'PY' ... || python - <<'PY' ... PY" put two heredocs on one line with a single
    # terminator: the fallback interpreter received an empty program, exited 0, and the launcher
    # reported success without ever starting the stub. Resolve the interpreter up front and exit
    # non-zero loudly if it is missing or the stub dies, so a false success cannot slip through.
    ssh_cmd "PYBIN=\$(command -v python3 || command -v python2 || command -v python) || exit 127
\"\$PYBIN\" - <<'PY'
import os
import subprocess
import time
import sys

null_in = open('/dev/null', 'rb')
null_out = open('/dev/null', 'ab')
cmd = [
    '$REMOTE_BASE/bin/opencode-remote-stub',
    '--listen', '127.0.0.1:39217',
    '--token-file', '$REMOTE_BASE/run/stub.token',
    '--state-dir', '$REMOTE_BASE/state',
    '--log-file', '$REMOTE_BASE/log/stub.log',
]
proc = subprocess.Popen(
    cmd,
    stdin=null_in,
    stdout=null_out,
    stderr=null_out,
    close_fds=True,
    preexec_fn=os.setsid,
)
time.sleep(2)
sys.exit(0 if proc.poll() is None else 1)
PY"
}

kill_stub_remote() {
    # Targeted stub teardown mirroring the plugin's bootstrap kill: terminate ONLY the pid recorded in
    # this install's run/stub.pid, after verifying it still refers to the stub (pids get reused). The
    # old blanket `pkill -f 'opencode-remote-stub'` killed every stub on the host, including a sibling
    # workspace's stub. Fall back to the name-based pkill only when no pid file exists, so an older
    # stub that never wrote one is still cleaned up on the upgrade path.
    ssh_cmd "PIDFILE='$REMOTE_BASE/run/stub.pid'
if [ -f \"\$PIDFILE\" ]; then
    OLD_PID=\$(cat \"\$PIDFILE\" 2>/dev/null)
    case \"\$OLD_PID\" in
        ''|*[!0-9]*) ;;
        *)
            if tr '\\0' ' ' < \"/proc/\$OLD_PID/cmdline\" 2>/dev/null | grep -q 'opencode-remote-stub'; then
                kill \"\$OLD_PID\" 2>/dev/null || true
            fi
            ;;
    esac
    rm -f \"\$PIDFILE\" 2>/dev/null || true
else
    pkill -f 'opencode-remote-stub' 2>/dev/null || true
fi"
}

cleanup() {
    rm -f "$CONTROL_SOCKET"
    # TOKEN_FILE is set later; clean it up too if we got as far as creating it.
    [ -n "${TOKEN_FILE:-}" ] && rm -f "$TOKEN_FILE"
    return 0
}
trap cleanup EXIT

echo "=== OpenCode Remote Host Setup ==="
echo "Host: $HOST"
echo "User: $USER"
echo "Port: $PORT"
echo "Identity: $IDENTITY_EXPANDED"
echo ""

echo "[1/6] Testing SSH connectivity..."
ssh_cmd "echo ok" >/dev/null
echo "OK"

echo "[2/6] Detecting remote platform..."
PLATFORM=$(ssh_cmd "uname -s")
ARCH=$(ssh_cmd "uname -m")
echo "Platform: $PLATFORM $ARCH"
if [ "$PLATFORM" != "Linux" ]; then
    echo "WARNING: Non-Linux platform detected. Only Linux is fully supported."
fi

REMOTE_HOME=$(ssh_cmd "printf '%s' \"\$HOME\"")
REMOTE_BASE="$REMOTE_HOME/.opencode-remote"

echo "[3/6] Creating remote directories..."
ssh_cmd "mkdir -p $REMOTE_BASE/bin $REMOTE_BASE/run $REMOTE_BASE/log $REMOTE_BASE/state"
echo "OK: $REMOTE_BASE"

echo "[4/6] Determining stub binary..."
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
STUB_BINARY="$PROJECT_ROOT/stub/bin/opencode-remote-stub"
if [ ! -f "$STUB_BINARY" ]; then
    echo "Stub binary not found at $STUB_BINARY"
    echo "Building stub..."
    # CGO_ENABLED=0 produces a static binary so the stub runs on hosts with
    # older glibc; a dynamic build can fail there with "version GLIBC_x.xx not found".
    (cd "$PROJECT_ROOT/stub" && CGO_ENABLED=0 go build -o "$STUB_BINARY" ./cmd)
fi

if [ ! -f "$STUB_BINARY" ]; then
    echo "ERROR: Cannot find or build stub binary"
    exit 1
fi
echo "Using stub: $STUB_BINARY"

echo "[5/6] Uploading stub binary..."
kill_stub_remote
scp $SCP_OPTS "$STUB_BINARY" "$USER@$HOST:$REMOTE_BASE/bin/opencode-remote-stub"
ssh_cmd "chmod +x $REMOTE_BASE/bin/opencode-remote-stub"
echo "OK"

echo "[6/6] Generating auth token and starting stub..."
TOKEN_FILE=$(mktemp "${TMPDIR:-/tmp}/opencode-remote-token.XXXXXX")
chmod 600 "$TOKEN_FILE"
# openssl preferred; fall back to od (more universally present than xxd). Fail loudly if no token
# can be produced instead of starting the stub with an empty secret.
TOKEN=$(openssl rand -hex 24 2>/dev/null || head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n')
if [ -z "$TOKEN" ]; then
    echo "ERROR: Failed to generate an auth token (need openssl or od on this machine)."
    exit 1
fi
printf '%s' "$TOKEN" > "$TOKEN_FILE"
# scp does not preserve mode bits, so install the token atomically at 0600 (temp + chmod + mv) so
# the shared secret is never world-readable on the host.
scp $SCP_OPTS "$TOKEN_FILE" "$USER@$HOST:$REMOTE_BASE/run/stub.token.tmp"
ssh_cmd "chmod 600 $REMOTE_BASE/run/stub.token.tmp && mv -f $REMOTE_BASE/run/stub.token.tmp $REMOTE_BASE/run/stub.token && chmod 600 $REMOTE_BASE/run/stub.token"
rm -f "$TOKEN_FILE"

ssh_cmd "mkdir -p $REMOTE_BASE/log"
kill_stub_remote
# The launcher now exits non-zero when the stub dies or no interpreter exists; pgrep below is the
# independent verifier, so tolerate the launcher status here and let the retry + final check decide.
start_stub_remote || true
if ! ssh_cmd "pgrep -af 'opencode-remote-stub' >/dev/null 2>&1"; then
    start_stub_remote || true
fi
if ! ssh_cmd "pgrep -af 'opencode-remote-stub' >/dev/null 2>&1"; then
    echo "ERROR: Stub failed to start on the remote host."
    echo "Ensure a python3/python2/python interpreter exists on the remote and the stub binary is executable."
    echo "Remote log (if any):"
    ssh_cmd "cat $REMOTE_BASE/log/stub.log 2>/dev/null || true"
    exit 1
fi
echo "Stub started"

echo ""
echo "=== Setup Complete ==="
echo "Host: $USER@$HOST"
echo "Identity: $IDENTITY_EXPANDED"
echo "Stub location: $REMOTE_BASE/bin/opencode-remote-stub"
echo "Token file: $REMOTE_BASE/run/stub.token"
echo "Log file: $REMOTE_BASE/log/stub.log"
echo ""
echo "Next steps:"
echo "1. Add this host to your plugin config if you have not already."
echo "2. Use the plugin's provider-based workspace flow to connect."
echo "3. For manual verification, create a temporary SSH tunnel and query /global/health:"
echo "   ssh -N -L 39300:127.0.0.1:39217 $USER@$HOST"
echo "   TOKEN=\$(ssh $USER@$HOST 'cat ~/.opencode-remote/run/stub.token')"
echo "   curl -H \"Authorization: Bearer \$TOKEN\" http://127.0.0.1:39300/global/health"
