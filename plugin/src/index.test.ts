import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "./config.js";
import type { ResolvedPluginConfig } from "./config.js";
import type { ResolvedHost, WorkspaceBinding } from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function assertEqual(actual: unknown, expected: unknown, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

function binding(overrides: Partial<WorkspaceBinding> = {}): WorkspaceBinding {
  return {
    workspaceID: "ws1",
    provider: "test",
    host: "hostA",
    remotePort: 39217,
    localPort: 39300,
    token: "token-123",
    leaseMode: "exclusive",
    status: "ready",
    ...overrides,
  };
}

function testConfig(): ResolvedPluginConfig {
  return resolveConfig({
    providers: {
      test: {
        hosts: [
          { name: "hostA", ssh: { host: "user@a.example", user: "user" } },
          { name: "hostB", ssh: { host: "user@b.example", user: "user" } },
        ],
      },
    },
  });
}

// --- fake transport implementing the RemoteTransport seam ---

interface FakeState {
  bootstrapCalls: number;
  closeCalls: WorkspaceBinding[];
  ensureThrowFor?: Set<string>;
  closeThrowFor?: Set<string>;
}

function makeFakeTransport(state: FakeState) {
  return {
    async bootstrap(workspaceID: string, _selection: ResolvedHost) {
      state.bootstrapCalls++;
      return {
        remotePort: 39217,
        localPort: 39999,
        token: `tok-${workspaceID}`,
        tunnelPID: 4242,
        installRoot: "~/.opencode-remote",
        remoteHome: "/home/tester",
        launchCommand: "stub",
        healthURL: "http://127.0.0.1:39999/global/health",
      };
    },
    async ensureRecoveredBinding(b: WorkspaceBinding, _selection: ResolvedHost) {
      if (state.ensureThrowFor?.has(b.workspaceID)) {
        throw new Error(`cannot recover ${b.workspaceID}`);
      }
      return b;
    },
    async closeRecoveredBinding(b: WorkspaceBinding) {
      state.closeCalls.push(b);
      if (state.closeThrowFor?.has(b.workspaceID)) {
        throw new Error(`cannot close ${b.workspaceID}`);
      }
    },
  };
}

async function withDisabledFetch<T>(fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async () => {
    throw new Error("fetch disabled in test");
  };
  try {
    return await fn();
  } finally {
    (globalThis as { fetch: unknown }).fetch = original;
  }
}

function parseResult(result: unknown): Record<string, unknown> {
  const value = typeof result === "string" ? result : (result as { output?: string }).output;
  return JSON.parse(value ?? "{}") as Record<string, unknown>;
}

// --- Isolate HOME before importing index.js: RuntimeState captures the state-file path from
// homedir() at module-evaluation time, so the import must happen with HOME pointed at a temp dir.
const home = mkdtempSync(join(tmpdir(), "opencode-remote-index-test-"));
const prevHome = process.env.HOME;
process.env.HOME = home;

const mod = await import("./index.js");
const lc = mod._lifecycleForTesting;

function clearState(): void {
  for (const b of lc.listBindings()) {
    lc.deleteBinding(b.workspaceID);
  }
}

// --- 3d: redactBinding strips secrets before they reach tool output ---

function testRedactBindingStripsTokenAndPID(): void {
  const b = binding({ token: "super-secret-token", tunnelPID: 1234 });
  const r = lc.redactBinding(b);
  assert(!("token" in r), "expected token to be stripped from redacted binding");
  assert(!("tunnelPID" in r), "expected tunnelPID to be stripped from redacted binding");
  assertEqual(r.workspaceID, b.workspaceID, "expected workspaceID preserved");
  assertEqual(r.host, b.host, "expected host preserved");
}

// --- 3a: findReusableBinding must not destroy healthy bindings on a bad request ---

async function testBadExplicitHostDoesNotDeleteBindings(): Promise<void> {
  const st: FakeState = { bootstrapCalls: 0, closeCalls: [] };
  await mod._initRuntimeForTesting(testConfig(), makeFakeTransport(st));
  clearState();
  lc.setBinding(binding({ workspaceID: "wsA", host: "hostA", token: "secret-token-A", sessionID: "sessA" }));

  let threw = false;
  try {
    await lc.findReusableBinding("test", "nonexistent-host");
  } catch {
    threw = true;
  }
  assert(threw, "expected an unknown-host request to throw");
  assert(lc.getBinding("wsA") !== undefined, "expected healthy binding to survive an unknown-host request");
}

async function testOtherHostBindingUntouched(): Promise<void> {
  const st: FakeState = { bootstrapCalls: 0, closeCalls: [] };
  await mod._initRuntimeForTesting(testConfig(), makeFakeTransport(st));
  clearState();
  lc.setBinding(binding({ workspaceID: "wsA", host: "hostA", token: "tokA", sessionID: "sessA" }));

  const result = await lc.findReusableBinding("test", "hostB");
  assert(result === undefined, "expected no reusable binding when requesting a different host");
  assert(lc.getBinding("wsA") !== undefined, "expected hostA binding untouched when requesting hostB");
}

async function testMatchingHostBindingReused(): Promise<void> {
  const st: FakeState = { bootstrapCalls: 0, closeCalls: [] };
  await mod._initRuntimeForTesting(testConfig(), makeFakeTransport(st));
  clearState();
  lc.setBinding(binding({ workspaceID: "wsA", host: "hostA", token: "tokA", sessionID: "sessA" }));

  const result = await lc.findReusableBinding("test", "hostA");
  assert(result !== undefined, "expected the matching host binding to be reused");
  assertEqual(result.workspaceID, "wsA", "expected the seeded binding to be returned");
}

// --- 3b: post-bootstrap failures must tear down the tunnel, not orphan it ---

async function testCleanupPartialBindingClosesTunnel(): Promise<void> {
  const st: FakeState = { bootstrapCalls: 0, closeCalls: [] };
  await mod._initRuntimeForTesting(testConfig(), makeFakeTransport(st));
  clearState();

  await lc.cleanupPartialBinding(binding({ workspaceID: "ws-cleanup", host: "hostA", tunnelPID: 999 }));
  assertEqual(st.closeCalls.length, 1, "expected closeRecoveredBinding to be called once");
  assertEqual(st.closeCalls[0].workspaceID, "ws-cleanup", "expected the given binding to be closed");
}

async function testCreateConnectedBindingCleansUpOnPostBootstrapFailure(): Promise<void> {
  const st: FakeState = { bootstrapCalls: 0, closeCalls: [] };
  await mod._initRuntimeForTesting(testConfig(), makeFakeTransport(st));
  clearState();

  let threw = false;
  await withDisabledFetch(async () => {
    try {
      await lc.createConnectedBinding("test", "hostA", "ws-fail");
    } catch {
      threw = true;
    }
  });
  assert(threw, "expected createConnectedBinding to throw when workspace create fails");
  assertEqual(st.bootstrapCalls, 1, "expected bootstrap to run exactly once");
  assertEqual(st.closeCalls.length, 1, "expected the tunnel to be closed after a post-bootstrap failure");
}

// --- 3c/3d: tool-level behaviour (redaction + per-binding error isolation) ---

async function withPlugin(transport: ReturnType<typeof makeFakeTransport>, fn: (tools: Record<string, { execute: (args: unknown, ctx: never) => Promise<unknown> }>) => Promise<void>): Promise<void> {
  const plugin = await mod.default(
    { experimental_workspace: { register() {} } } as never,
    testConfig() as never,
  );
  await mod._initRuntimeForTesting(testConfig(), transport);
  await fn(plugin.tool as never);
}

async function testRemoteSwitchDoesNotLeakToken(): Promise<void> {
  const st: FakeState = { bootstrapCalls: 0, closeCalls: [] };
  await withPlugin(makeFakeTransport(st), async (tools) => {
    clearState();
    lc.setBinding(binding({ workspaceID: "ws-switch", host: "hostA", token: "secret-token", sessionID: "sess", status: "ready" }));
    const out = parseResult(await tools["remote-switch"].execute({ host: "hostA" }, {} as never));
    assertEqual(out.success, true, "expected remote-switch to succeed");
    assert(!JSON.stringify(out).includes("secret-token"), "expected no bearer token in remote-switch output");
    assert(out.headers === undefined, "expected no Authorization headers field in remote-switch output");
  });
}

async function testRemoteStatusRedactsAndTearsDownOnFailure(): Promise<void> {
  const st: FakeState = { bootstrapCalls: 0, closeCalls: [], ensureThrowFor: new Set(["ws-status"]) };
  await withPlugin(makeFakeTransport(st), async (tools) => {
    clearState();
    lc.setBinding(binding({ workspaceID: "ws-status", host: "hostA", token: "secret-token", sessionID: "sess" }));
    const out = parseResult(await tools["remote-status"].execute({}, {} as never));
    const workspaces = out.workspaces as Array<Record<string, unknown>>;
    const ws = workspaces.find((w) => w.workspaceID === "ws-status");
    assert(ws !== undefined, "expected the binding to appear in remote-status output");
    assertEqual(ws.status, "failed", "expected a failed status for the unrecoverable binding");
    assert(!JSON.stringify(out).includes("secret-token"), "expected no bearer token in remote-status output");
    assertEqual(st.closeCalls.length, 1, "expected the failed binding's tunnel to be torn down");
  });
}

async function testRemoteStatusRedactsOnSuccess(): Promise<void> {
  const st: FakeState = { bootstrapCalls: 0, closeCalls: [] };
  await withPlugin(makeFakeTransport(st), async (tools) => {
    clearState();
    lc.setBinding(binding({ workspaceID: "ws-ok", host: "hostA", token: "secret-token", sessionID: "sess" }));
    const out = parseResult(await tools["remote-status"].execute({}, {} as never));
    assert(!JSON.stringify(out).includes("secret-token"), "expected no bearer token in successful remote-status output");
    const workspaces = out.workspaces as Array<Record<string, unknown>>;
    const ws = workspaces.find((w) => w.workspaceID === "ws-ok");
    assert(ws !== undefined, "expected the ready binding in output");
    assertEqual(ws.status, "ready", "expected ready status");
  });
}

async function testRemoteDisconnectIsolatesErrors(): Promise<void> {
  const st: FakeState = { bootstrapCalls: 0, closeCalls: [], closeThrowFor: new Set(["ws-bad"]) };
  await withPlugin(makeFakeTransport(st), async (tools) => {
    clearState();
    lc.setBinding(binding({ workspaceID: "ws-bad", host: "hostA", token: "t1", sessionID: "s1" }));
    lc.setBinding(binding({ workspaceID: "ws-good", host: "hostB", token: "t2", sessionID: "s2" }));
    const out = parseResult(await tools["remote-disconnect"].execute({}, {} as never));
    const removed = out.removed as string[];
    assert(removed.includes("ws-good"), "expected the healthy binding to still be disconnected");
    const failures = (out.failures ?? []) as Array<Record<string, unknown>>;
    assert(failures.some((f) => f.workspaceID === "ws-bad"), "expected the failing binding to be reported");
    assertEqual(out.success, false, "expected overall success=false when one binding fails");
  });
}

async function testRemoteWorkspaceListIsolatesAndRedacts(): Promise<void> {
  const st: FakeState = { bootstrapCalls: 0, closeCalls: [], ensureThrowFor: new Set(["ws-bad"]) };
  await withPlugin(makeFakeTransport(st), async (tools) => {
    clearState();
    lc.setBinding(binding({ workspaceID: "ws-bad", host: "hostA", token: "bad-token", sessionID: "s1" }));
    lc.setBinding(binding({ workspaceID: "ws-good", host: "hostB", token: "good-token", sessionID: "s2" }));
    const out = parseResult(await tools["remote-workspace-list"].execute({}, {} as never));
    const workspaces = out.workspaces as Array<Record<string, unknown>>;
    assertEqual(workspaces.length, 2, "expected both bindings reported despite one failing");
    const bad = workspaces.find((w) => w.workspaceID === "ws-bad");
    const good = workspaces.find((w) => w.workspaceID === "ws-good");
    assertEqual(bad?.status, "failed", "expected the failing binding reported inline");
    assertEqual(good?.status, "ready", "expected the healthy binding to still be listed");
    assert(!JSON.stringify(out).includes("bad-token"), "expected no token in list output");
    assert(!JSON.stringify(out).includes("good-token"), "expected no token in list output");
  });
}

async function run(): Promise<void> {
  testRedactBindingStripsTokenAndPID();
  await testBadExplicitHostDoesNotDeleteBindings();
  await testOtherHostBindingUntouched();
  await testMatchingHostBindingReused();
  await testCleanupPartialBindingClosesTunnel();
  await testCreateConnectedBindingCleansUpOnPostBootstrapFailure();
  await testRemoteSwitchDoesNotLeakToken();
  await testRemoteStatusRedactsAndTearsDownOnFailure();
  await testRemoteStatusRedactsOnSuccess();
  await testRemoteDisconnectIsolatesErrors();
  await testRemoteWorkspaceListIsolatesAndRedacts();
  console.log("index.test.ts: ok");
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    if (prevHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = prevHome;
    }
    rmSync(home, { recursive: true, force: true });
  });