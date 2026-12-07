package main

import (
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// freePort returns a port that is free at the moment of the call. There is a small race between
// closing the probe listener and the stub binding, which is acceptable for a test.
func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("find free port: %v", err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	if err := l.Close(); err != nil {
		t.Fatalf("close probe listener: %v", err)
	}
	return port
}

// waitFor polls cond until it is true or the deadline passes.
func waitFor(t *testing.T, timeout time.Duration, cond func() bool) bool {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return true
		}
		time.Sleep(50 * time.Millisecond)
	}
	return cond()
}

// TestStubWritesAndRemovesPidFile is the integration guard for the 4b fix: the stub records its pid
// at $installRoot/run/stub.pid (next to the token file) so bootstrap can terminate only that stub
// instead of pkill-ing every stub on the host. The file must be owner-only (0600), contain the real
// pid, and be removed on a clean shutdown.
func TestStubWritesAndRemovesPidFile(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping stub binary integration test in short mode")
	}

	tmp := t.TempDir()
	bin := filepath.Join(tmp, "opencode-remote-stub")

	build := exec.Command("go", "build", "-o", bin, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build stub binary: %v\n%s", err, out)
	}

	dir := t.TempDir()
	// Mirror the real launcher layout: the token file lives in run/, and the stub writes stub.pid
	// next to it, so the pid file lands at run/stub.pid (which is what killOldStubCommand reads).
	runDir := filepath.Join(dir, "run")
	tokenFile := filepath.Join(runDir, "stub.token")
	pidFile := filepath.Join(runDir, "stub.pid")
	stateDir := filepath.Join(dir, "state")
	logDir := filepath.Join(dir, "log")
	logFile := filepath.Join(logDir, "stub.log")
	// The real launcher runs `mkdir -p $installRoot/{bin,run,log,state}` before starting the stub;
	// the stub only creates the file (O_CREATE), not the parent directories.
	if err := os.MkdirAll(runDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		t.Fatal(err)
	}
	const token = "test-token"
	if err := os.WriteFile(tokenFile, []byte(token), 0o600); err != nil {
		t.Fatal(err)
	}

	port := freePort(t)
	cmd := exec.Command(bin,
		"--listen", fmt.Sprintf("127.0.0.1:%d", port),
		"--token-file", tokenFile,
		"--state-dir", stateDir,
		"--log-file", logFile,
	)
	var stderr strings.Builder
	cmd.Stderr = &stderr
	cmd.Stdout = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatalf("start stub: %v", err)
	}
	defer func() {
		_ = cmd.Process.Signal(syscall.SIGTERM)
		_, _ = cmd.Process.Wait()
	}()

	// The pid file must appear, hold the real pid, and be owner-only.
	if !waitFor(t, 5*time.Second, func() bool { _, err := os.Stat(pidFile); return err == nil }) {
		logBytes, _ := os.ReadFile(logFile)
		t.Fatalf("pid file not written; stdout/stderr:\n%s; log file:\n%s", stderr.String(), logBytes)
	}
	data, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("pid file not written: %v", err)
	}
	gotPID, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil {
		t.Fatalf("pid file content %q is not a number: %v", data, err)
	}
	if gotPID != cmd.Process.Pid {
		t.Errorf("pid file holds %d, want the stub's pid %d", gotPID, cmd.Process.Pid)
	}
	info, err := os.Stat(pidFile)
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Errorf("pid file mode = %o, want 600", perm)
	}

	// The stub must actually be serving (authenticated health endpoint).
	client := &http.Client{Timeout: time.Second}
	healthy := waitFor(t, 5*time.Second, func() bool {
		req, err := http.NewRequest(http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/global/health", port), nil)
		if err != nil {
			return false
		}
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := client.Do(req)
		if err != nil {
			return false
		}
		defer resp.Body.Close()
		return resp.StatusCode == http.StatusOK
	})
	if !healthy {
		t.Fatalf("stub did not become healthy on port %d", port)
	}

	// A clean shutdown must remove the pid file so a later bootstrap never signals a stale pid.
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("SIGTERM: %v", err)
	}
	waitFor(t, 5*time.Second, func() bool { _, err := os.Stat(pidFile); return os.IsNotExist(err) })
	if _, err := os.Stat(pidFile); !os.IsNotExist(err) {
		t.Errorf("pid file still present after shutdown: %v", err)
	}
	_, _ = cmd.Process.Wait()
}

// TestReadTokenFileTrimsWhitespace is the regression guard for the reporter's "token trailing
// newline" finding: a token file written with `echo` carries a trailing newline, and comparing the
// raw bytes against the Authorization header would make every request return 401. The token must be
// trimmed, and an empty (or whitespace-only) token must be rejected so the stub never runs with a
// blank secret.
func TestReadTokenFileTrimsWhitespace(t *testing.T) {
	dir := t.TempDir()

	cases := []struct {
		name    string
		content string
		want    string
		wantErr bool
	}{
		{name: "plain token", content: "secret-token", want: "secret-token"},
		{name: "trailing newline", content: "secret-token\n", want: "secret-token"},
		{name: "trailing CRLF", content: "secret-token\r\n", want: "secret-token"},
		{name: "surrounding whitespace", content: "  secret-token\t\n", want: "secret-token"},
		{name: "empty file", content: "", wantErr: true},
		{name: "whitespace only", content: "  \n\t\n", wantErr: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(dir, "token-"+strings.ReplaceAll(tc.name, " ", "_"))
			if err := os.WriteFile(path, []byte(tc.content), 0o600); err != nil {
				t.Fatal(err)
			}
			got, err := readTokenFile(path)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("readTokenFile(%q) = %q, want error", tc.name, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("readTokenFile(%q): unexpected error: %v", tc.name, err)
			}
			if string(got) != tc.want {
				t.Errorf("readTokenFile(%q) = %q, want %q", tc.name, got, tc.want)
			}
		})
	}

	t.Run("missing file", func(t *testing.T) {
		if _, err := readTokenFile(filepath.Join(dir, "does-not-exist")); err == nil {
			t.Fatal("readTokenFile on a missing file must return an error")
		}
	})
}
