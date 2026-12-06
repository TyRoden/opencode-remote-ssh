package state

import (
	"os"
	"path/filepath"
	"testing"
)

func newTestState(t *testing.T) *State {
	t.Helper()
	root := t.TempDir()
	s := New(root)
	if err := s.Init(); err != nil {
		t.Fatalf("Init: %v", err)
	}
	return s
}

func approval(id, ws, pattern, mode string) *Approval {
	return &Approval{
		ID:          id,
		WorkspaceID: ws,
		Host:        "default",
		Permission:  "path.access",
		Pattern:     pattern,
		Mode:        mode,
	}
}

func approvalFileExists(t *testing.T, root, id string) bool {
	t.Helper()
	_, err := os.Stat(filepath.Join(root, "approvals", id+".json"))
	return err == nil
}

// --- matchPattern ---

func TestMatchPattern_Exact(t *testing.T) {
	if !matchPattern("/srv/app", "/srv/app") {
		t.Error("exact match should succeed")
	}
	if matchPattern("/srv/app", "/srv/other") {
		t.Error("exact match should not succeed on a different path")
	}
}

func TestMatchPattern_Glob(t *testing.T) {
	if !matchPattern("/srv/app/**", "/srv/app") {
		t.Error("glob should match the base directory")
	}
	if !matchPattern("/srv/app/**", "/srv/app/deep/dir") {
		t.Error("glob should match descendants")
	}
	if !matchPattern("/srv/app/*", "/srv/app/sub") {
		t.Error("star should match a prefix path")
	}
	if matchPattern("/srv/app/**", "/srv/other") {
		t.Error("glob should not match unrelated paths")
	}
}

func TestMatchPattern_PathTraversalBlocked(t *testing.T) {
	if matchPattern("/srv/app/**", "/srv/other") {
		t.Error("descendant check must not allow sibling directories")
	}
}

// --- CheckApproval (read-only) ---

func TestCheckApproval_ReturnsMatch(t *testing.T) {
	s := newTestState(t)
	s.CreateApproval(approval("apr1", "ws1", "/srv/app/**", "always"))

	if a := s.CheckApproval("ws1", "/srv/app/logs"); a == nil {
		t.Fatal("expected an approval match for ws1")
	}
	if a := s.CheckApproval("ws2", "/srv/app/logs"); a != nil {
		t.Fatal("no approval expected for a different workspace")
	}
	if a := s.CheckApproval("ws1", "/unrelated"); a != nil {
		t.Fatal("no approval expected for a non-matching path")
	}
}

func TestCheckApproval_NeverConsumesOnce(t *testing.T) {
	s := newTestState(t)
	s.CreateApproval(approval("apr1", "ws1", "/srv/app/**", "once"))

	// Repeated checks must not consume the one-shot approval.
	if a := s.CheckApproval("ws1", "/srv/app"); a == nil || a.Mode != "once" {
		t.Fatal("expected a 'once' approval to be present")
	}
	if a := s.CheckApproval("ws1", "/srv/app"); a == nil || a.Mode != "once" {
		t.Fatal("second check should still see the 'once' approval (CheckApproval is read-only)")
	}
}

// --- ConsumeApproval ---

func TestConsumeApproval_AlwaysPersists(t *testing.T) {
	s := newTestState(t)
	s.CreateApproval(approval("apr1", "ws1", "/srv/app/**", "always"))

	for i := 0; i < 3; i++ {
		if a := s.ConsumeApproval("ws1", "/srv/app"); a == nil || a.Mode != "always" {
			t.Fatalf("iteration %d: expected an 'always' approval to remain available", i)
		}
	}
}

func TestConsumeApproval_OnceIsSingleUse(t *testing.T) {
	s := newTestState(t)
	s.CreateApproval(approval("apr1", "ws1", "/srv/app/**", "once"))

	if a := s.ConsumeApproval("ws1", "/srv/app"); a == nil {
		t.Fatal("first consumption should return the 'once' approval")
	}
	if a := s.ConsumeApproval("ws1", "/srv/app"); a != nil {
		t.Fatal("second consumption of a 'once' approval should return nil")
	}
}

func TestConsumeApproval_OnceRemovedFromDisk(t *testing.T) {
	root := t.TempDir()
	s := New(root)
	if err := s.Init(); err != nil {
		t.Fatalf("Init: %v", err)
	}
	s.CreateApproval(approval("apr1", "ws1", "/srv/app/**", "once"))
	if !approvalFileExists(t, root, "apr1") {
		t.Fatal("expected approval file on disk before consumption")
	}

	s.ConsumeApproval("ws1", "/srv/app")
	if approvalFileExists(t, root, "apr1") {
		t.Error("expected 'once' approval file to be deleted after consumption")
	}

	// A remaining 'always' approval must survive the same consumption path.
	s.CreateApproval(approval("apr2", "ws1", "/var/data/**", "always"))
	s.CreateApproval(approval("apr3", "ws1", "/srv/app/**", "once"))
	s.ConsumeApproval("ws1", "/srv/app")
	if !approvalFileExists(t, root, "apr2") {
		t.Error("unrelated 'always' approval file must remain")
	}
}

// --- persistence round-trip ---

func TestApprovals_PersistAcrossRestart(t *testing.T) {
	root := t.TempDir()
	s := New(root)
	if err := s.Init(); err != nil {
		t.Fatalf("Init: %v", err)
	}
	s.CreateApproval(approval("apr1", "ws1", "/srv/app/**", "always"))
	s.CreateApproval(approval("apr2", "ws1", "/var/data/**", "once"))

	// Simulate a stub restart: a fresh State instance over the same directory.
	s2 := New(root)
	if err := s2.Init(); err != nil {
		t.Fatalf("re-Init: %v", err)
	}

	if a := s2.CheckApproval("ws1", "/srv/app"); a == nil || a.Mode != "always" {
		t.Fatal("'always' approval should survive restart")
	}
	if a := s2.ConsumeApproval("ws1", "/var/data"); a == nil {
		t.Fatal("the reloaded 'once' approval must still be usable once")
	}
	if a := s2.ConsumeApproval("ws1", "/var/data"); a != nil {
		t.Fatal("reloaded 'once' approval must not be reusable")
	}
}

// --- workspace/session basics used by handlers ---

func TestWorkspaceCreateDelete(t *testing.T) {
	s := newTestState(t)
	ws := &Workspace{ID: "ws1", Type: "ssh-provider", Name: "w"}
	if err := s.CreateWorkspace(ws); err != nil {
		t.Fatalf("CreateWorkspace: %v", err)
	}
	if _, ok := s.GetWorkspace("ws1"); !ok {
		t.Fatal("expected workspace to be retrievable")
	}
	if err := s.DeleteWorkspace("ws1"); err != nil {
		t.Fatalf("DeleteWorkspace: %v", err)
	}
	if _, ok := s.GetWorkspace("ws1"); ok {
		t.Fatal("expected workspace to be gone after delete")
	}
}

func TestSession_CRUD(t *testing.T) {
	s := newTestState(t)
	se := &Session{ID: "sess1", WorkspaceID: "ws1", Title: "t", Directory: "/srv/app"}
	if err := s.CreateSession(se); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if _, ok := s.GetSession("sess1"); !ok {
		t.Fatal("expected session to be retrievable")
	}
	if err := s.DeleteSession("sess1"); err != nil {
		t.Fatalf("DeleteSession: %v", err)
	}
	if _, ok := s.GetSession("sess1"); ok {
		t.Fatal("expected session to be gone after delete")
	}
}

func TestPermissions_PendingOnlyInList(t *testing.T) {
	s := newTestState(t)
	pending := &PermissionRequest{ID: "p1", SessionID: "s", WorkspaceID: "ws1", Permission: "path.access", Patterns: []string{"/a/**"}, Status: "pending"}
	done := &PermissionRequest{ID: "p2", SessionID: "s", WorkspaceID: "ws1", Permission: "path.access", Patterns: []string{"/b/**"}, Status: "approved"}
	s.CreatePermission(pending)
	s.CreatePermission(done)

	list := s.ListPermissions()
	if len(list) != 1 || list[0].ID != "p1" {
		t.Fatalf("expected only the pending permission to be listed, got %d entries", len(list))
	}
}

// --- approval path canonicalization / traversal & symlink hardening (Phase 1a) ---

// TestMatchPattern_RejectsTraversal replays the exact bypass found in the audit:
// a ".."-laden path string-prefix-matched an approved prefix and escaped the tree.
func TestMatchPattern_RejectsTraversal(t *testing.T) {
	cases := []struct{ pattern, path string }{
		{"/srv/app/**", "/srv/app/../../etc"},
		{"/srv/app/**", "/srv/app/../app2"},
		{"/home/user/proj/**", "/home/user/proj/../../../../etc"},
	}
	for _, c := range cases {
		if matchPattern(c.pattern, c.path) {
			t.Errorf("matchPattern(%q, %q) must reject traversal, got match", c.pattern, c.path)
		}
	}
}

// TestCheckApproval_TraversalBlocked uses real directories so canonicalization is
// exercised: an approval for <tmp>/app must not reach a sibling via "..".
func TestCheckApproval_TraversalBlocked(t *testing.T) {
	s := newTestState(t)
	root := t.TempDir()
	app := filepath.Join(root, "app")
	if err := os.MkdirAll(app, 0700); err != nil {
		t.Fatalf("mkdir app: %v", err)
	}
	if err := s.CreateApproval(approval("apr1", "ws1", app+"/**", "always")); err != nil {
		t.Fatalf("CreateApproval: %v", err)
	}

	// Raw, uncleaned traversal (note: string concat, not filepath.Join, so the ".."
	// survives to the check) must be refused by the traversal guard.
	traversal := app + "/../app-secret"
	if a := s.CheckApproval("ws1", traversal); a != nil {
		t.Fatalf("approval for %q must not cover traversal path %q", app, traversal)
	}
	// A legitimate descendant still matches.
	if a := s.CheckApproval("ws1", filepath.Join(app, "logs")); a == nil {
		t.Fatal("legitimate descendant of an approved dir must still match")
	}
}

// TestCheckApproval_SymlinkEscapeBlocked plants a symlink inside an approved tree
// pointing outside it; the approval must not cover the link target.
func TestCheckApproval_SymlinkEscapeBlocked(t *testing.T) {
	s := newTestState(t)
	root := t.TempDir()
	app := filepath.Join(root, "app")
	outside := filepath.Join(root, "outside")
	for _, d := range []string{app, outside} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	link := filepath.Join(app, "link")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if err := s.CreateApproval(approval("apr1", "ws1", app+"/**", "always")); err != nil {
		t.Fatalf("CreateApproval: %v", err)
	}

	if a := s.CheckApproval("ws1", link); a != nil {
		t.Fatalf("approval for %q must not cover symlink target %q", app, outside)
	}
}

// TestConsumeApproval_TraversalBlocked covers the shell's actual check path.
func TestConsumeApproval_TraversalBlocked(t *testing.T) {
	s := newTestState(t)
	root := t.TempDir()
	app := filepath.Join(root, "app")
	if err := os.MkdirAll(app, 0700); err != nil {
		t.Fatalf("mkdir app: %v", err)
	}
	if err := s.CreateApproval(approval("apr1", "ws1", app+"/**", "once")); err != nil {
		t.Fatalf("CreateApproval: %v", err)
	}

	traversal := app + "/../elsewhere"
	if a := s.ConsumeApproval("ws1", traversal); a != nil {
		t.Fatalf("consume must reject traversal path %q", traversal)
	}
	// The 'once' approval must NOT have been consumed by the rejected attempt.
	if a := s.ConsumeApproval("ws1", app); a == nil {
		t.Fatal("rejected traversal attempt must not consume the 'once' approval")
	}
}

// --- sensitive file modes (Phase 1c) ---

func TestState_SensitiveFilesAreOwnerOnly(t *testing.T) {
	root := t.TempDir()
	s := New(root)
	if err := s.Init(); err != nil {
		t.Fatalf("Init: %v", err)
	}
	if err := s.CreateWorkspace(&Workspace{ID: "ws1", Type: "ssh-provider", Name: "w"}); err != nil {
		t.Fatalf("CreateWorkspace: %v", err)
	}
	if err := s.CreateSession(&Session{ID: "sess1", WorkspaceID: "ws1", Directory: "/tmp"}); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if err := s.CreateApproval(approval("apr1", "ws1", "/srv/app/**", "always")); err != nil {
		t.Fatalf("CreateApproval: %v", err)
	}

	// The security property is that no group/other bit is set, independent of umask.
	assertNoGroupOther := func(path string) {
		t.Helper()
		info, err := os.Stat(path)
		if err != nil {
			t.Fatalf("stat %s: %v", path, err)
		}
		if perm := info.Mode().Perm(); perm&0o077 != 0 {
			t.Errorf("%s has group/other permissions: %o", path, perm)
		}
	}
	assertNoGroupOther(filepath.Join(root, "workspaces"))
	assertNoGroupOther(filepath.Join(root, "workspaces", "ws1", "workspace.json"))
	assertNoGroupOther(filepath.Join(root, "sessions"))
	assertNoGroupOther(filepath.Join(root, "sessions", "sess1.json"))
	assertNoGroupOther(filepath.Join(root, "approvals"))
	assertNoGroupOther(filepath.Join(root, "approvals", "apr1.json"))
}
