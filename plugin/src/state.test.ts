import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, statSync, readdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeState, writeJsonAtomic } from "./state.js";
import type { AtomicFs } from "./state.js";
import { ProviderRegistry } from "./provider.js";
import { LeaseManager } from "./leases.js";
import { resolveConfig } from "./config.js";
import type { WorkspaceBinding } from "./types.js";

function binding(overrides: Partial<WorkspaceBinding> = {}): WorkspaceBinding {
  return {
    workspaceID: "ws1",
    provider: "default",
    host: "host1",
    remotePort: 39217,
    localPort: 39300,
    token: "token-123",
    leaseMode: "exclusive",
    status: "ready",
    ...overrides,
  };
}

// RuntimeState now takes an explicit state-file path (defaulting to the real HOME location), so tests
// can point it at a temp file instead of polluting the real state. Returns the path for the callback.
function withTempState<T>(fn: (statePath: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "opencode-remote-state-file-"));
  const statePath = join(dir, "opencode-remote-state.json");
  try {
    return fn(statePath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function testRuntimeStatePersistsBindings() {
  withTempState((statePath) => {
    const state = new RuntimeState(statePath);
    state.set(binding());

    const reloaded = new RuntimeState(statePath);
    const got = reloaded.get("ws1");
    assert(got, "expected persisted binding to reload");
    assert(got.localPort === 39300, `expected localPort 39300, got ${got.localPort}`);
    assert(got.token === "token-123", `expected token to persist, got ${got.token}`);
  });
}

function testRuntimeStateDeletePersistsRemoval() {
  withTempState((statePath) => {
    const state = new RuntimeState(statePath);
    state.set(binding());
    state.delete("ws1");

    const reloaded = new RuntimeState(statePath);
    assert(!reloaded.get("ws1"), "expected deleted binding to stay deleted after reload");
  });
}

function testRuntimeStateReplaceUpdatesPersistedBinding() {
  withTempState((statePath) => {
    const state = new RuntimeState(statePath);
    state.set(binding());
    state.replace(binding({ localPort: 39301, tunnelPID: 12345 }));

    const reloaded = new RuntimeState(statePath);
    const got = reloaded.get("ws1");
    assert(got, "expected replaced binding to reload");
    assert(got.localPort === 39301, `expected updated localPort 39301, got ${got.localPort}`);
    assert(got.tunnelPID === 12345, `expected tunnelPID 12345, got ${got.tunnelPID}`);
  });
}

function testRuntimeStateIgnoresMalformedPersistedState() {
  // With the explicit state-file seam, malformed persisted state is now directly testable: a corrupt
  // file must not throw and must not surface phantom bindings.
  withTempState((statePath) => {
    mkdirSync(join(statePath, ".."), { recursive: true });
    writeFileSync(statePath, "{ this is not valid json", "utf8");
    const state = new RuntimeState(statePath);
    assert(state.list().length === 0, `expected malformed state to load as empty, got ${state.list().length}`);
  });
}

function testRuntimeStateIgnoresStaleTempFiles() {
  // A crashed save can leave a partial `.<pid>.tmp` sibling behind. load() reads only the state file,
  // so the temp file must be ignored and must not corrupt or shadow the real state.
  withTempState((statePath) => {
    const state = new RuntimeState(statePath);
    state.set(binding());
    // Simulate a leftover temp file from an interrupted write.
    writeFileSync(`${statePath}.${process.pid}.tmp`, "{{ truncated", "utf8");

    const reloaded = new RuntimeState(statePath);
    const got = reloaded.get("ws1");
    assert(got, "expected the real state file to load despite a stale temp sibling");
    assert(got.token === "token-123", "expected the real binding, not the temp file's contents");
  });
}

function testWriteJsonAtomicProducesOwnerOnlyValidFile() {
  withTempState((statePath) => {
    writeJsonAtomic(statePath, JSON.stringify({ ok: true }, null, 2));
    assert(existsSync(statePath), "expected the atomic write to create the state file");
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    assert(parsed.ok === true, "expected round-tripped content");
    const mode = statSync(statePath).mode & 0o777;
    assert(mode === 0o600, `expected 0600 mode, got ${mode.toString(8)}`);
    // No temp file may be left behind after a successful atomic write.
    const leftovers = readdirSync(join(statePath, "..")).filter((name) => name.endsWith(".tmp"));
    assert(leftovers.length === 0, `expected no leftover .tmp files, found ${leftovers.join(", ")}`);
  });
}

function testWriteJsonAtomicCrashLeavesPriorFileIntact() {
  // The core regression for the audit finding: an interrupted save (here, rename failing after the
  // temp file was written) must leave the PREVIOUS contents intact rather than truncating the state
  // file. With the old in-place writeFileSync, a partial write corrupted the file and load() then
  // swallowed the parse error, wiping every binding.
  withTempState((statePath) => {
    writeJsonAtomic(statePath, JSON.stringify({ version: 1 }, null, 2));
    const prior = readFileSync(statePath, "utf8");

    // Inject a fault: the temp file writes fine, but the rename into place throws (crash mid-save).
    const realFsImpl = {
      mkdirSync,
      writeFileSync,
      chmodSync,
      rmSync,
      renameSync: () => {
        throw new Error("simulated crash during rename");
      },
    } satisfies AtomicFs;

    let threw = false;
    try {
      writeJsonAtomic(statePath, JSON.stringify({ version: 2, partial: "trunc" }, null, 2), realFsImpl);
    } catch {
      threw = true;
    }
    assert(threw, "expected the failing atomic write to propagate the error");
    const after = readFileSync(statePath, "utf8");
    assert(after === prior, "expected the prior state file to be untouched after a failed atomic write");
    assert(JSON.parse(after).version === 1, "expected the prior contents to still be valid JSON");
    // The failed write must clean up its temp file rather than leave debris.
    const leftovers = readdirSync(join(statePath, "..")).filter((name) => name.endsWith(".tmp"));
    assert(leftovers.length === 0, `expected the failed write to clean up its temp file, found ${leftovers.join(", ")}`);
  });
}

function testProviderRegistryResolvesBySshHost() {
  const registry = new ProviderRegistry(
    resolveConfig({
      providers: {
        default: {
          hosts: [
            {
              name: "prod-web-1",
              aliases: ["primary-web"],
              ssh: {
                host: "203.0.113.10",
                user: "ops",
              },
            },
          ],
        },
      },
    }),
    new LeaseManager(),
  );

  const byIp = registry.resolve({ provider: "default", host: "203.0.113.10" });
  assert(byIp.host.name === "prod-web-1", `expected ssh.host lookup to resolve prod-web-1, got ${byIp.host.name}`);

  const byAlias = registry.resolve({ provider: "default", host: "primary-web" });
  assert(byAlias.host.name === "prod-web-1", `expected alias lookup to resolve prod-web-1, got ${byAlias.host.name}`);
}

function testProviderRegistryAllowsSameWorkspaceToReuseExplicitLease() {
  const leases = new LeaseManager();
  const registry = new ProviderRegistry(
    resolveConfig({
      providers: {
        default: {
          hosts: [
            {
              name: "prod-web-1",
              aliases: ["primary-web"],
              ssh: {
                host: "203.0.113.10",
                user: "ops",
              },
            },
          ],
        },
      },
    }),
    leases,
  );

  const first = registry.acquireResolved({ provider: "default", host: "prod-web-1" }, "ws1");
  assert(first.host.name === "prod-web-1", `expected first lease to resolve prod-web-1, got ${first.host.name}`);

  const reused = registry.acquireResolved({ provider: "default", host: "prod-web-1" }, "ws1");
  assert(reused.host.name === "prod-web-1", `expected same workspace to reuse explicit lease, got ${reused.host.name}`);

  const reusedByIp = registry.acquireResolved({ provider: "default", host: "203.0.113.10" }, "ws1");
  assert(reusedByIp.host.name === "prod-web-1", `expected same workspace to reuse explicit lease by ssh.host, got ${reusedByIp.host.name}`);

  const reusedByAlias = registry.acquireResolved({ provider: "default", host: "primary-web" }, "ws1");
  assert(reusedByAlias.host.name === "prod-web-1", `expected same workspace to reuse explicit lease by alias, got ${reusedByAlias.host.name}`);
}

// --- leaseMode 'shared' is rejected: it is not implemented and would silently corrupt state ---

function testResolveConfigRejectsSharedLeaseMode() {
  let threw = false;
  let message = "";
  try {
    resolveConfig({
      providers: { default: { hosts: [{ name: "h1", ssh: { host: "user@h1", user: "user" } }] } },
      defaults: { leaseMode: "shared" },
    });
  } catch (error) {
    threw = true;
    message = error instanceof Error ? error.message : String(error);
  }
  assert(threw, "expected resolveConfig to reject leaseMode 'shared'");
  assert(message.includes("shared"), `expected the error to name 'shared', got: ${message}`);
  assert(message.includes("exclusive"), `expected the error to point to 'exclusive', got: ${message}`);
}

function testResolveConfigAcceptsExclusiveLeaseMode() {
  const providers = { default: { hosts: [{ name: "h1", ssh: { host: "user@h1", user: "user" } }] } };
  const explicit = resolveConfig({ providers, defaults: { leaseMode: "exclusive" } });
  assert(explicit.defaults.leaseMode === "exclusive", "expected explicit 'exclusive' to resolve");
  const omitted = resolveConfig({ providers });
  assert(omitted.defaults.leaseMode === "exclusive", "expected leaseMode to default to 'exclusive'");
}

function testLeaseManagerRejectsSharedMode() {
  const leases = new LeaseManager();
  let threw = false;
  let message = "";
  try {
    leases.acquire("h1", "ws1", "shared");
  } catch (error) {
    threw = true;
    message = error instanceof Error ? error.message : String(error);
  }
  assert(threw, "expected LeaseManager.acquire to reject 'shared' mode (defense in depth)");
  assert(message.includes("shared"), `expected the error to name 'shared', got: ${message}`);
  assert(leases.get("h1") === undefined, "expected no lease recorded after rejecting 'shared'");
}

function testLeaseManagerExclusiveModeStillWorks() {
  const leases = new LeaseManager();
  const first = leases.acquire("h1", "ws1", "exclusive");
  assert(first.workspaceID === "ws1", "expected first exclusive acquire to succeed");
  let secondThrew = false;
  try {
    leases.acquire("h1", "ws2", "exclusive");
  } catch {
    secondThrew = true;
  }
  assert(secondThrew, "expected a second exclusive acquire on the same host to throw");
  leases.release("h1", "ws1");
  assert(leases.get("h1") === undefined, "expected the host to be free after release");
  const reacquired = leases.acquire("h1", "ws2", "exclusive");
  assert(reacquired.workspaceID === "ws2", "expected the host to be re-acquirable after release");
}

function run() {
  testRuntimeStatePersistsBindings();
  testRuntimeStateDeletePersistsRemoval();
  testRuntimeStateReplaceUpdatesPersistedBinding();
  testRuntimeStateIgnoresMalformedPersistedState();
  testRuntimeStateIgnoresStaleTempFiles();
  testWriteJsonAtomicProducesOwnerOnlyValidFile();
  testWriteJsonAtomicCrashLeavesPriorFileIntact();
  testProviderRegistryResolvesBySshHost();
  testProviderRegistryAllowsSameWorkspaceToReuseExplicitLease();
  testResolveConfigRejectsSharedLeaseMode();
  testResolveConfigAcceptsExclusiveLeaseMode();
  testLeaseManagerRejectsSharedMode();
  testLeaseManagerExclusiveModeStillWorks();
  console.log("state.test.ts: ok");
}

run();
