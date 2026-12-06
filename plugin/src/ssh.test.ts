import { resolveConfig } from "./config.js";
import { SSHManager, sshTunnelCmdlineMatches, killOldStubCommand, shellQuote, buildRemoteStartCommand } from "./ssh.js";
import type { SSHManagerDeps, TunnelChild } from "./ssh.js";
import type { ResolvedHost, SSHConfig, WorkspaceBinding } from "./types.js";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

async function assertThrows(fn: () => Promise<unknown>, pattern: RegExp, message: string): Promise<void> {
  try {
    await fn();
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (!pattern.test(text)) {
      throw new Error(`${message}: error ${JSON.stringify(text)} did not match ${pattern}`);
    }
    return;
  }
  throw new Error(`${message}: expected a throw but none occurred`);
}

// --- helpers for the real-process kill-command tests ---

// Async sleep so the event loop keeps running (a blocking sleep would prevent Node from reaping
// killed children, leaving them as zombies that still answer kill(pid, 0)).
function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A process counts as alive only if it exists AND is not a zombie/exiting. The marker processes are
// children of this test, so after the external kill they linger as zombies until the event loop reaps
// them; a zombie is no longer "running" for the purposes of this assertion.
function isAlive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm (field 2) is parenthesised and may contain spaces; the state is the char after the last ')'.
    const state = stat.slice(stat.lastIndexOf(")") + 2)[0];
    return state !== undefined && state !== "Z" && state !== "X";
  } catch {
    return false;
  }
}

function readCmdlineOf(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8");
  } catch {
    return "";
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await sleepMs(25);
  }
  return predicate();
}

// --- test harness for SSHManager side effects ---

interface FakeState {
  listeningPorts: Set<number>;
  spawnedPorts: number[];
  spawnedPids: number[];
  killed: Array<{ pid: number; signal?: string }>;
  healthOK: boolean;
  clock: number;
  nextPid: number;
  childExit: { exitCode: number | null; signalCode: string | null };
  cmdlines: Map<number, string>;
  /** When true, spawning a tunnel makes its local port start listening (tunnel up). */
  spawnBringsUpListener: boolean;
}

function newFakeState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    listeningPorts: new Set<number>(),
    spawnedPorts: [],
    spawnedPids: [],
    killed: [],
    healthOK: false,
    clock: 0,
    nextPid: 4200,
    childExit: { exitCode: null, signalCode: null },
    cmdlines: new Map<number, string>(),
    spawnBringsUpListener: true,
    ...overrides,
  };
}

function parseLocalPortFromArgs(args: string[]): number | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-L" && i + 1 < args.length) {
      const match = /^(\d+):/.exec(args[i + 1]);
      if (match) {
        return parseInt(match[1], 10);
      }
    }
    const joined = /^-L(\d+):/.exec(args[i]);
    if (joined) {
      return parseInt(joined[1], 10);
    }
  }
  return undefined;
}

function makeFakeDeps(state: FakeState, overrides: Partial<SSHManagerDeps> = {}): SSHManagerDeps {
  return {
    spawnSSH: (args): TunnelChild => {
      const port = parseLocalPortFromArgs(args);
      if (port !== undefined) {
        state.spawnedPorts.push(port);
        if (state.spawnBringsUpListener) {
          state.listeningPorts.add(port);
        }
      }
      const pid = state.nextPid++;
      state.spawnedPids.push(pid);
      return {
        pid,
        exitCode: state.childExit.exitCode,
        signalCode: state.childExit.signalCode,
        unref() {},
      };
    },
    isPortListening: async (port) => state.listeningPorts.has(port),
    isHealthOK: async () => state.healthOK,
    sleep: async (ms) => {
      state.clock += ms;
    },
    kill: (pid, signal) => {
      state.killed.push({ pid, signal });
    },
    now: () => state.clock,
    readCmdline: (pid) => state.cmdlines.get(pid) ?? null,
    ...overrides,
  };
}

function testConfig() {
  // resolveConfig({}) yields the production defaults: port range 39000-39999,
  // connectTimeoutMs 15000, healthTimeoutMs 5000, stubPort 39217.
  return resolveConfig({});
}

const sshConfig: SSHConfig = { host: "203.0.113.10", user: "ops", port: 22 };

// --- 2b: pure PID-identity predicate ---

function testSshTunnelCmdlineMatches() {
  // /proc/<pid>/cmdline is NUL-separated; the executable is a full path.
  const procForm = ["/usr/bin/ssh", "-N", "-o", "BatchMode=yes", "-L", "39300:127.0.0.1:39217", "ops@203.0.113.10"].join("\0");
  assert(sshTunnelCmdlineMatches(procForm, 39300), "expected /proc-style cmdline to match its forwarded port");
  assert(!sshTunnelCmdlineMatches(procForm, 39999), "expected /proc-style cmdline to reject a different port");

  // `ps -o command=` form is space-separated and starts with the executable name.
  const psForm = "ssh -N -o BatchMode=yes -L 39300:127.0.0.1:39217 ops@203.0.113.10";
  assert(sshTunnelCmdlineMatches(psForm, 39300), "expected ps-style cmdline to match its forwarded port");
  assert(!sshTunnelCmdlineMatches(psForm, 39999), "expected ps-style cmdline to reject a different port");

  // Joined -L<spec> form.
  assert(sshTunnelCmdlineMatches("ssh -L39300:127.0.0.1:39217 ops@host", 39300), "expected joined -L form to match");

  // An unrelated reused PID must not match.
  assert(!sshTunnelCmdlineMatches("nginx -g daemon off", 39300), "expected non-ssh process to be rejected");
  assert(!sshTunnelCmdlineMatches("sshd -D", 39300), "expected sshd (not ssh) to be rejected");
  assert(!sshTunnelCmdlineMatches("", 39300), "expected empty cmdline to be rejected");
}

// --- 2a: tunnel establishment must not scan the port range when the stub is dead ---

async function testEnsureTunnelDoesNotScanWhenServiceDown() {
  const state = newFakeState({ healthOK: false });
  const manager = new SSHManager(testConfig(), makeFakeDeps(state));

  const result = (await (manager as unknown as {
    ensureTunnel: (workspaceID: string, host: string, ssh: SSHConfig, identity: string | undefined, remotePort: number) => Promise<{ localPort: number; tunnelPID?: number }>;
  }).ensureTunnel("ws1", "host1", sshConfig, undefined, 39217));

  assert(result.tunnelPID !== undefined, "expected a tunnel PID even though the remote stub is down");
  // The whole regression: exactly ONE port is tried. The pre-fix behaviour judged
  // establishment by an end-to-end health probe, so a dead stub made every one of the
  // 1000 candidate ports burn the full connect timeout (a multi-hour scan).
  assertEqual(state.spawnedPorts.length, 1, "expected tunnel establishment to stop after the first working port");

  // Service health is a separate gate and must fail fast (bounded by healthTimeoutMs).
  await assertThrows(
    () => (manager as unknown as { waitForHealth: (port: number, token: string) => Promise<void> }).waitForHealth(result.localPort, "token"),
    /did not become healthy/,
    "expected a truthful 'stub not healthy' failure",
  );
  assert(state.clock <= 6000, `expected health wait to be bounded by healthTimeoutMs (~5000ms), fake clock reached ${state.clock}`);
}

async function testWaitForHealthFailsFastWhenStubDead() {
  const state = newFakeState({ healthOK: false });
  const manager = new SSHManager(testConfig(), makeFakeDeps(state));

  await assertThrows(
    () => (manager as unknown as { waitForHealth: (port: number, token: string) => Promise<void> }).waitForHealth(39300, "token"),
    /did not become healthy/,
    "expected waitForHealth to give up on a dead stub",
  );
  // Bounded by healthTimeoutMs (5000), not by connectTimeoutMs * port count.
  assert(state.clock >= 5000 && state.clock <= 6000, `expected ~healthTimeoutMs of waiting, fake clock reached ${state.clock}`);
}

async function testWaitForHealthSucceedsWhenStubHealthy() {
  const state = newFakeState({ healthOK: true });
  const manager = new SSHManager(testConfig(), makeFakeDeps(state));
  await (manager as unknown as { waitForHealth: (port: number, token: string) => Promise<void> }).waitForHealth(39300, "token");
  assertEqual(state.clock, 0, "expected no waiting when the stub is already healthy");
}

// --- 2a: fail fast when the SSH child exits (auth / bind failure) ---

async function testWaitForTunnelListeningFailsFastOnChildExit() {
  const state = newFakeState();
  const manager = new SSHManager(testConfig(), makeFakeDeps(state));
  const deadChild: TunnelChild = { pid: 4242, exitCode: 255, signalCode: null, unref() {} };

  await assertThrows(
    () => (manager as unknown as { waitForTunnelListening: (port: number, child: TunnelChild) => Promise<void> }).waitForTunnelListening(39300, deadChild),
    /exited before listening/,
    "expected a fast failure when the SSH child exits before the port listens",
  );
  assertEqual(state.clock, 0, "expected immediate failure, no polling delay");
}

async function testTryStartTunnelKillsChildAndReturnsUndefinedOnExit() {
  const state = newFakeState({ spawnBringsUpListener: false, childExit: { exitCode: 255, signalCode: null } });
  const manager = new SSHManager(testConfig(), makeFakeDeps(state));

  const pid = await (manager as unknown as {
    tryStartTunnel: (ssh: SSHConfig, identity: string | undefined, localPort: number, remotePort: number) => Promise<number | undefined>;
  }).tryStartTunnel(sshConfig, undefined, 39300, 39217);

  assert(pid === undefined, "expected no tunnel PID when the SSH child exits");
  assertEqual(state.killed.length, 1, "expected the dead child to be cleaned up");
  assertEqual(state.killed[0].pid, state.spawnedPids[0], "expected cleanup to signal the spawned child PID");
}

// --- 2b: closeTunnel must only signal a PID that is still OUR tunnel ---

async function testCloseTunnelKillsMatchingPid() {
  const state = newFakeState();
  const procForm = ["/usr/bin/ssh", "-N", "-L", "39300:127.0.0.1:39217", "ops@host"].join("\0");
  state.cmdlines.set(4242, procForm);
  const manager = new SSHManager(testConfig(), makeFakeDeps(state));

  await (manager as unknown as { closeTunnel: (port: number, pid?: number) => Promise<void> }).closeTunnel(39300, 4242);
  assertEqual(state.killed.length, 1, "expected the matching tunnel PID to be signalled");
  assertEqual(state.killed[0].pid, 4242, "expected SIGTERM directed at the tunnel PID");
}

async function testCloseTunnelDoesNotKillReusedPid() {
  const state = newFakeState();
  // The recorded PID has been reused by an unrelated process.
  state.cmdlines.set(4242, "nginx -g daemon off");
  // The local port is already free (the old tunnel is gone), so teardown is a no-op.
  const manager = new SSHManager(testConfig(), makeFakeDeps(state));

  await (manager as unknown as { closeTunnel: (port: number, pid?: number) => Promise<void> }).closeTunnel(39300, 4242);
  assertEqual(state.killed.length, 0, "expected a reused PID to NOT be signalled");
}

// --- bootstrap must not orphan the tunnel when the stub never becomes healthy ---

async function testBootstrapCleansUpTunnelWhenHealthFails() {
  // This exercises the cleanup branch directly rather than the full bootstrap (which
  // needs real SSH). We drive closeTunnel the same way bootstrap's catch block does.
  const state = newFakeState({ healthOK: false });
  const procForm = ["/usr/bin/ssh", "-N", "-L", "39300:127.0.0.1:39217", "ops@host"].join("\0");
  state.cmdlines.set(4242, procForm);
  const manager = new SSHManager(testConfig(), makeFakeDeps(state));

  // Simulate: tunnel established (child 4242 listening), then health fails, then the
  // catch block tears the tunnel down.
  await (manager as unknown as { closeTunnel: (port: number, pid?: number) => Promise<void> }).closeTunnel(39300, 4242);
  assertEqual(state.killed.length, 1, "expected the orphaned tunnel to be torn down after a health failure");
}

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

// Reconnect on a dead stub must fail fast rather than scan (public entry point).
async function testReconnectFailsFastOnDeadStub() {
  const state = newFakeState({ healthOK: false });
  // The previously established tunnel is still listening locally (port in use), so the
  // preferred-port attempt is skipped and a fresh tunnel is opened on the next free port.
  state.listeningPorts.add(39300);
  const manager = new SSHManager(testConfig(), makeFakeDeps(state));
  const target: ResolvedHost = {
    provider: "default",
    host: { name: "host1", ssh: sshConfig },
    labels: [],
    strategy: "first_available",
  };

  await assertThrows(
    () => manager.reconnect(binding({ localPort: 39300, tunnelPID: 4242 }), target),
    /did not become healthy/,
    "expected reconnect to surface a truthful health failure on a dead stub",
  );
  // Crucially: no multi-hour port scan. A small number of spawn attempts at most.
  assert(state.spawnedPorts.length <= 2, `expected reconnect to avoid scanning the port range, spawned ${state.spawnedPorts.length} tunnels`);
}

// --- killOldStubCommand: targeted teardown (4b) ---
// These drive the REAL generated shell command against real child processes so the security
// property is verified end-to-end: only the stub recorded in the pid file is terminated, a reused
// / non-stub pid is spared, and the stale pid file is cleaned up.

async function testKillOldStubCommandKillsRecordedStubPid() {
  const dir = mkdtempSync(join(tmpdir(), "killstub-pos-"));
  mkdirSync(join(dir, "run"), { recursive: true });
  const pidFile = join(dir, "run", "stub.pid");
  // exec -a sets argv[0] so /proc/<pid>/cmdline contains the stub marker, exactly like the real stub.
  const child = spawn("bash", ["-c", "exec -a opencode-remote-stub sleep 30"], { stdio: "ignore" });
  child.unref();
  const pid = child.pid;
  assert(pid !== undefined, "spawned marker process should have a pid");
  try {
    assert(
      await waitFor(() => readCmdlineOf(pid).includes("opencode-remote-stub"), 3000),
      "marker process should come up with the stub cmdline",
    );
    writeFileSync(pidFile, String(pid));
    execFileSync("sh", ["-c", killOldStubCommand(dir)], { stdio: "ignore" });
    assert(await waitFor(() => !isAlive(pid), 3000), "the recorded stub pid should be terminated");
    assert(!existsSync(pidFile), "the stale pid file should be removed after the kill");
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function testKillOldStubCommandSparesNonStubPid() {
  const dir = mkdtempSync(join(tmpdir(), "killstub-neg-"));
  mkdirSync(join(dir, "run"), { recursive: true });
  const pidFile = join(dir, "run", "stub.pid");
  // A plain sleep whose cmdline does NOT contain the stub marker (e.g. a reused pid or an unrelated
  // process). The command must verify the cmdline and refuse to kill it.
  const child = spawn("bash", ["-c", "exec sleep 30"], { stdio: "ignore" });
  child.unref();
  const pid = child.pid;
  assert(pid !== undefined, "spawned plain process should have a pid");
  try {
    assert(await waitFor(() => readCmdlineOf(pid).length > 0, 3000), "plain process should start");
    writeFileSync(pidFile, String(pid));
    execFileSync("sh", ["-c", killOldStubCommand(dir)], { stdio: "ignore" });
    await sleepMs(250);
    assert(isAlive(pid), "a non-stub pid recorded in the pid file must NOT be killed");
    assert(!existsSync(pidFile), "the pid file should still be removed");
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function testKillOldStubCommandIgnoresGarbagePidFile() {
  const dir = mkdtempSync(join(tmpdir(), "killstub-garbage-"));
  mkdirSync(join(dir, "run"), { recursive: true });
  const pidFile = join(dir, "run", "stub.pid");
  // Non-numeric / empty pid file content must be ignored without killing anything or erroring.
  writeFileSync(pidFile, "not-a-pid; echo pwned");
  const out = execFileSync("sh", ["-c", `${killOldStubCommand(dir)}; echo done`], { encoding: "utf8" });
  assert(out.includes("done"), "command should complete cleanly on a garbage pid file");
  assert(!existsSync(pidFile), "the garbage pid file should be removed");
}

// --- shellQuote / buildRemoteStartCommand: apostrophe-safe remote $HOME (4c) ---
// An installRoot containing a single quote used to corrupt the remote bootstrap in several places:
// the two `mkdir -p` calls interpolated it unquoted, installStub's ad-hoc escaping emitted `'''`
// (which a shell collapses by silently DROPPING the apostrophe, targeting the wrong path), and the
// Python start command interpolated it straight into the script source. These tests pin the fix:
// one shared shellQuote helper, and a start command that hands installRoot to Python via argv so it
// never enters the Python source at all.

function testShellQuote() {
  assertEqual(shellQuote("simple"), "'simple'", "a plain value is wrapped in single quotes");
  assertEqual(shellQuote("a'b"), "'a'\\''b'", "an embedded quote becomes the '\\'' escape");
  assertEqual(shellQuote(""), "''", "the empty string is quoted");
  // The decisive property: a POSIX shell must round-trip the quoted value back byte-for-byte.
  const tricky = [
    "a'b",
    "/tmp/o'brien/.opencode-remote",
    "a b",
    'a"b',
    "a$b",
    "a\\b",
    "a`b",
    "a;b",
    "a&b",
    "a|b",
    "a\nb",
    "a*b?",
  ];
  for (const value of tricky) {
    const roundTripped = execFileSync("sh", ["-c", `printf '%s' ${shellQuote(value)}`], { encoding: "utf8" });
    assertEqual(roundTripped, value, `shell round-trip of ${JSON.stringify(value)}`);
  }
}

async function testBuildRemoteStartCommandIsApostropheSafe() {
  const base = mkdtempSync(join(tmpdir(), "apos-start-"));
  const installRoot = join(base, "o'brien", ".opencode-remote");
  const binDir = join(installRoot, "bin");
  mkdirSync(binDir, { recursive: true });
  const recordFile = join(base, "stub-argv.txt");
  const stubPath = join(binDir, "opencode-remote-stub");
  // A fake stub that records $0 (the launch path = installRoot + '/bin/opencode-remote-stub'), the
  // flags, and its own pid, then stays alive so the launcher's 2-second liveness check passes. The
  // recorded pid lets the test reap the detached `sleep` afterwards.
  writeFileSync(
    stubPath,
    `#!/bin/sh\n{ printf 'argv0=%s\\n' "$0"; printf 'args=%s\\n' "$*"; printf 'pid=%s\\n' "$$"; } > ${shellQuote(recordFile)}\nexec sleep 30\n`,
    { mode: 0o755 },
  );
  chmodSync(stubPath, 0o755);
  const cmd = buildRemoteStartCommand(installRoot, 39001);
  // The generated shell must at least parse before it runs.
  const cmdFile = join(base, "start.sh");
  writeFileSync(cmdFile, cmd);
  execFileSync("sh", ["-n", cmdFile]);
  try {
    execFileSync("sh", ["-c", cmd], { stdio: "ignore" });
    assert(await waitFor(() => existsSync(recordFile), 3000), "the fake stub should start and record its argv");
    const recorded = readFileSync(recordFile, "utf8");
    // Reap the detached fake stub before asserting so it never lingers.
    const pidMatch = recorded.match(/pid=(\d+)/);
    if (pidMatch) {
      try {
        process.kill(Number(pidMatch[1]), "SIGKILL");
      } catch {
        // already gone
      }
    }
    assert(
      recorded.includes(`argv0=${stubPath}`),
      `stub must be launched from the exact installRoot path with the apostrophe preserved; got: ${JSON.stringify(recorded)}`,
    );
    assert(recorded.includes("127.0.0.1:39001"), "stub must be told to listen on the requested port");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

async function run() {
  testSshTunnelCmdlineMatches();
  await testEnsureTunnelDoesNotScanWhenServiceDown();
  await testWaitForHealthFailsFastWhenStubDead();
  await testWaitForHealthSucceedsWhenStubHealthy();
  await testWaitForTunnelListeningFailsFastOnChildExit();
  await testTryStartTunnelKillsChildAndReturnsUndefinedOnExit();
  await testCloseTunnelKillsMatchingPid();
  await testCloseTunnelDoesNotKillReusedPid();
  await testBootstrapCleansUpTunnelWhenHealthFails();
  await testReconnectFailsFastOnDeadStub();
  await testKillOldStubCommandKillsRecordedStubPid();
  await testKillOldStubCommandSparesNonStubPid();
  await testKillOldStubCommandIgnoresGarbagePidFile();
  testShellQuote();
  await testBuildRemoteStartCommandIsApostropheSafe();
  console.log("ssh.test.ts: ok");
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});