package main

import (
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/opencode-ai/opencode-remote-stub/internal/auth"
	"github.com/opencode-ai/opencode-remote-stub/internal/handler"
	"github.com/opencode-ai/opencode-remote-stub/internal/state"
)

var (
	listenAddr  string
	tokenFile   string
	stateDir    string
	logFile     string
)

func init() {
	flag.StringVar(&listenAddr, "listen", "127.0.0.1:39217", "listen address")
	flag.StringVar(&tokenFile, "token-file", "", "path to token file")
	flag.StringVar(&stateDir, "state-dir", "", "state directory")
	flag.StringVar(&logFile, "log-file", "", "log file path")
}

// readTokenFile reads the shared-secret token from path and trims surrounding whitespace. A token
// file written with a trailing newline (e.g. via `echo`) would otherwise make every Authorization
// header mismatch and return 401. An empty token is an error so the stub never runs with a blank secret.
func readTokenFile(path string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" {
		return nil, fmt.Errorf("token file %q is empty after trimming whitespace", path)
	}
	return []byte(trimmed), nil
}

func main() {
	flag.Parse()

	if tokenFile == "" || stateDir == "" {
		flag.Usage()
		log.Fatal("both --token-file and --state-dir are required")
	}

	token, err := readTokenFile(tokenFile)
	if err != nil {
		log.Fatalf("failed to read token file: %v", err)
	}

	if logFile != "" {
		f, err := os.OpenFile(logFile, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
		if err != nil {
			log.Fatalf("failed to open log file: %v", err)
		}
		defer f.Close()
		log.SetOutput(f)
		log.SetFlags(log.LstdFlags | log.Lshortfile)
	}

	st := state.New(stateDir)
	if err := st.Init(); err != nil {
		log.Fatalf("failed to initialize state: %v", err)
	}

	mux := http.NewServeMux()
	h := handler.New(string(token), st)
	require := func(next http.HandlerFunc) http.HandlerFunc {
		return auth.Require(string(token), next)
	}

	mux.HandleFunc("/global/health", require(h.Health))
	mux.HandleFunc("/global/event", require(h.Events))
	mux.HandleFunc("/experimental/workspace/adaptor", require(h.WorkspaceAdaptor))
	mux.HandleFunc("/experimental/workspace", require(h.WorkspaceList))
	mux.HandleFunc("/experimental/workspace/status", require(h.WorkspaceStatus))

	mux.HandleFunc("/session", require(h.SessionCreate))
	mux.HandleFunc("/session/status", require(h.SessionStatus))
	mux.HandleFunc("/session/", require(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path[len("/session/"):]
		if strings.HasSuffix(path, "/shell") {
			h.Shell(w, r)
			return
		}
		if strings.HasSuffix(path, "/command") {
			h.Command(w, r)
			return
		}
		if strings.Contains(path, "/permissions/") {
			h.SessionPermissionReply(w, r)
			return
		}
		if r.Method == http.MethodGet {
			h.SessionGet(w, r)
			return
		}
		if r.Method == http.MethodDelete {
			h.SessionDelete(w, r)
			return
		}
		handler.Error(w, 405, "method_not_allowed", "GET, DELETE, /shell, or /command required")
	}))
	mux.HandleFunc("/permission", require(h.PermissionList))
	mux.HandleFunc("/permission/", require(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			h.PermissionReply(w, r)
			return
		}
		handler.Error(w, 405, "method_not_allowed", "POST required")
	}))

	handler.WithWorkspaceRoutes(mux, require, h)

	server := &http.Server{
		Addr:    listenAddr,
		Handler: mux,
	}

	// Bind before recording the PID so a stale pid file is never written when the port is already
	// held by another stub (in which case the existing stub's pid file stays authoritative).
	listener, err := net.Listen("tcp", listenAddr)
	if err != nil {
		log.Fatalf("failed to listen on %s: %v", listenAddr, err)
	}

	pidPath := filepath.Join(filepath.Dir(tokenFile), "stub.pid")
	if writeErr := os.WriteFile(pidPath, []byte(strconv.Itoa(os.Getpid())), 0600); writeErr != nil {
		log.Printf("warning: failed to write pid file %s: %v", pidPath, writeErr)
	} else {
		defer os.Remove(pidPath)
		log.Printf("wrote pid file %s", pidPath)
	}

	go func() {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
		<-sigCh
		log.Println("shutting down")
		server.Close()
	}()

	log.Printf("stub listening on %s", listenAddr)
	if err := server.Serve(listener); err != http.ErrServerClosed {
		log.Fatalf("server error: %v", err)
	}
}