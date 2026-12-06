import { test, expect, afterEach, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// --- Isolate HOME before importing v2.js (which imports index.js): RuntimeState captures the
// state-file path from homedir() at module-evaluation time, so the import must happen with HOME
// pointed at a temp dir (same convention as index.test.ts).
const home = mkdtempSync(join(tmpdir(), "opencode-remote-v2-test-"));
const prevHome = process.env.HOME;
process.env.HOME = home;

const { default: plugin } = await import("./v2.js");
const indexMod: any = await import("./index.js");
const lc = indexMod._lifecycleForTesting;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface ToolEntry {
  name: string;
  description?: string;
  input?: unknown;
  execute: (args: any, ctx: any) => Promise<any>;
}

function makeCtx() {
  const storage = new Map<string, unknown>();
  const instructions = new Map<string, string>();
  const permissionCalls: any[] = [];
  const entries = new Map<string, ToolEntry>();
  let beforeHook: ((event: any) => Promise<void>) | undefined;

  const ctx = {
    options: { providers: {} },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        storage.set(key, value);
      },
      remove: async (key: string) => {
        storage.delete(key);
      },
    },
    session: {
      instructions: {
        entry: {
          put: async ({ sessionID, key, value }: any) => {
            instructions.set(`${sessionID}/${key}`, value);
          },
          remove: async ({ sessionID, key }: any) => {
            instructions.delete(`${sessionID}/${key}`);
          },
        },
      },
    },
    permission: {
      // Resolving = approving; we just record the request for assertions.
      assert: async (request: any) => {
        permissionCalls.push(request);
      },
    },
    tool: {
      transform: async (fn: any) =>
        fn({
          add: (tool: ToolEntry) => {
            entries.set(tool.name, tool);
          },
          get: (id: string) => entries.get(id),
          update: (id: string, fn: any) => fn(entries.get(id)),
        }),
      hook: async (_: string, fn: any) => {
        beforeHook = fn;
      },
    },
    // Test handles (not part of the plugin API).
    _storage: storage,
    _instructions: instructions,
    _permissionCalls: permissionCalls,
    _entries: entries,
    _beforeHook: () => beforeHook,
  };
  return ctx;
}

async function setupPlugin() {
  const ctx = makeCtx();
  // Seed a local shell tool that V2 wraps; unbound sessions fall back to it.
  ctx._entries.set("shell", {
    name: "shell",
    description: "shell",
    execute: async () => ({ content: "local" }),
  });
  await plugin.setup(ctx as any);
  return ctx;
}

type Ctx = ReturnType<typeof makeCtx>;

// Fake transport + provider registry so the binding lifecycle (ensureBindingReady) can run
// without a live SSH host. ensureRecoveredBinding returns the binding unchanged (already ready).
function makeFakeTransport() {
  return {
    async bootstrap() {
      throw new Error("bootstrap must not run in v2 routing tests");
    },
    async ensureRecoveredBinding(binding: any) {
      return binding;
    },
    async closeRecoveredBinding() {},
  };
}

function makeFakeProviders() {
  return {
    acquireResolved() {
      return { provider: "test", host: { name: "hostA", ssh: { host: "user@a.example", user: "user" } } };
    },
    release() {},
  };
}

const BINDING = {
  workspaceID: "ws-v2",
  provider: "test",
  host: "hostA",
  remotePort: 39217,
  localPort: 39999,
  token: "secret-token",
  leaseMode: "exclusive",
  status: "ready",
  tunnelPID: 4242,
  sessionID: "sess-remote",
};

function bindRemoteSession(ctx: Ctx, sessionID = "test") {
  indexMod._initRuntimeForTesting({ providers: {} }, makeFakeTransport() as any, makeFakeProviders() as any);
  lc.setBinding(BINDING);
  ctx._storage.set(`remote/session/${sessionID}`, BINDING.workspaceID);
}

function jsonResponse(status: number, body: unknown) {
  const text = JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
    json: async () => body,
  };
}

// --- fetch interception -----------------------------------------------------

let savedFetch: typeof globalThis.fetch | undefined;
function interceptFetch(handler: (url: string, options: any) => any): Array<{ url: string; options: any }> {
  if (!savedFetch) savedFetch = globalThis.fetch;
  const calls: Array<{ url: string; options: any }> = [];
  globalThis.fetch = (async (url: any, options: any) => {
    const u = String(url);
    calls.push({ url: u, options });
    return handler(u, options);
  }) as any;
  return calls;
}

function clearState(): void {
  for (const b of lc.listBindings()) {
    lc.deleteBinding(b.workspaceID);
  }
}

afterEach(() => {
  if (savedFetch) {
    globalThis.fetch = savedFetch;
    savedFetch = undefined;
  }
  clearState();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("V2 registers connection tools, preserves local shell, and blocks local file tools when bound", async () => {
  const ctx = await setupPlugin();
  expect(ctx._entries.has("remote-switch")).toBe(true);
  expect(ctx._entries.has("remote-status")).toBe(true);
  expect(ctx._entries.has("remote-disconnect")).toBe(true);
  expect(ctx._entries.has("remote-doctor")).toBe(true);

  const shell = ctx._entries.get("shell")!;
  expect(await shell.execute({ command: "pwd" }, { sessionID: "test" })).toEqual({ content: "local" });

  ctx._storage.set("remote/session/test", "missing-binding");
  await expect(shell.execute({ command: "pwd" }, { sessionID: "test" })).rejects.toThrow(
    "Local execution is blocked",
  );

  const before = ctx._beforeHook()!;
  for (const tool of ["read", "glob", "grep", "patch", "write", "edit"]) {
    await expect(before({ tool, sessionID: "test" })).rejects.toThrow("blocked");
  }
  await before({ tool: "read", sessionID: "unbound" });
});

test("bound session routes shell to the remote stub", async () => {
  const ctx = await setupPlugin();
  bindRemoteSession(ctx);
  const shell = ctx._entries.get("shell")!;

  const calls = interceptFetch((url) => {
    if (url.includes("/session/sess-remote/shell")) {
      return jsonResponse(200, { output: "remote-pwd\n", metadata: { exitCode: 0, durationMs: 123 } });
    }
    throw new Error("unexpected fetch: " + url);
  });

  const result = await shell.execute({ command: "pwd" }, { sessionID: "test", agent: "a" });
  expect(result.content).toBe("remote-pwd\n");
  expect(result.output.exitCode).toBe(0);
  expect(result.output.wallTimeSeconds).toBeCloseTo(0.123);
  expect(result.metadata.remoteHost).toBe("hostA");

  const shellCalls = calls.filter((c) => c.url.includes("/shell"));
  expect(shellCalls.length).toBe(1);
  expect(shellCalls[0].url).toBe("http://127.0.0.1:39999/session/sess-remote/shell");
  expect(JSON.parse(shellCalls[0].options.body).command).toBe("pwd");
  expect(shellCalls[0].options.headers.Authorization).toBe("Bearer secret-token");
});

test("bound session runs the remote permission flow (403 -> list -> assert -> reply once -> retry)", async () => {
  const ctx = await setupPlugin();
  bindRemoteSession(ctx);
  const shell = ctx._entries.get("shell")!;

  let shellCalls = 0;
  const calls = interceptFetch((url) => {
    if (url.includes("/reply")) return jsonResponse(200, { ok: true });
    if (url.endsWith("/permission")) {
      return jsonResponse(200, [{ id: "perm1", sessionID: "sess-remote", patterns: ["/srv/app/**"] }]);
    }
    if (url.includes("/session/sess-remote/shell")) {
      shellCalls++;
      if (shellCalls === 1) return jsonResponse(403, { error: "path access requires approval" });
      return jsonResponse(200, { output: "remote-pwd\n", metadata: { exitCode: 0, durationMs: 10 } });
    }
    throw new Error("unexpected fetch: " + url);
  });

  const result = await shell.execute({ command: "pwd" }, { sessionID: "test", agent: "a" });
  expect(result.content).toBe("remote-pwd\n");
  expect(shellCalls).toBe(2);

  // The local permission gate was consulted with the remote request's patterns.
  expect(ctx._permissionCalls.length).toBe(1);
  expect(ctx._permissionCalls[0].action).toBe("remote.path.access");
  expect(ctx._permissionCalls[0].resources).toEqual(["/srv/app/**"]);
  expect(ctx._permissionCalls[0].metadata.host).toBe("hostA");

  // The stub was replied to with "once" (V2 approves one-shot only).
  const reply = calls.find((c) => c.url.includes("/reply"));
  expect(reply).toBeDefined();
  expect(reply!.url).toBe("http://127.0.0.1:39999/permission/perm1/reply");
  expect(JSON.parse(reply!.options.body).reply).toBe("once");
});

test("bound session rejects remote background execution", async () => {
  const ctx = await setupPlugin();
  bindRemoteSession(ctx);
  const shell = ctx._entries.get("shell")!;

  interceptFetch(() => {
    throw new Error("fetch should not be called when background is rejected");
  });
  await expect(shell.execute({ command: "pwd", background: true }, { sessionID: "test" })).rejects.toThrow(
    "background",
  );
});

test("remote-disconnect unbinds the session and shell routes local again", async () => {
  const ctx = await setupPlugin();
  bindRemoteSession(ctx);
  // Mirror what connect() would have written, so we can assert it is removed too.
  ctx._instructions.set("test/opencode-remote", "REMOTE EXECUTION ACTIVE: hostA");

  const disconnect = ctx._entries.get("remote-disconnect")!;
  const result = JSON.parse((await disconnect.execute({}, { sessionID: "test" })).content);
  expect(result.success).toBe(true);
  expect(result.routing).toBe("local");

  expect(ctx._storage.has("remote/session/test")).toBe(false);
  expect(ctx._instructions.has("test/opencode-remote")).toBe(false);

  // With the binding gone, shell must fall back to local and make no remote call.
  let fetchCalled = false;
  interceptFetch(() => {
    fetchCalled = true;
    return jsonResponse(200, {});
  });
  const shell = ctx._entries.get("shell")!;
  expect(await shell.execute({ command: "pwd" }, { sessionID: "test" })).toEqual({ content: "local" });
  expect(fetchCalled).toBe(false);
});

test("remote-status reports the bound host without leaking the token", async () => {
  const ctx = await setupPlugin();
  bindRemoteSession(ctx);
  const status = ctx._entries.get("remote-status")!;
  const raw = (await status.execute({}, { sessionID: "test" })).content;
  const result = JSON.parse(raw);
  expect(result.connected).toBe(true);
  expect(result.host).toBe("hostA");
  expect(result.workspaceID).toBe("ws-v2");
  expect(result.url).toBe("http://127.0.0.1:39999");
  expect(raw).not.toContain("secret-token");
});

// Cleanup: restore HOME and remove the temp dir after all tests have run.
afterAll(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});