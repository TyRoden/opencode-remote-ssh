import { randomBytes, createHash } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, unlinkSync, writeFileSync, chmodSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createConnection } from "node:net";
import type { ResolvedPluginConfig } from "./config.js";
import type { HostStubStoreLike } from "./hostStubs.js";
import type { ResolvedHost, WorkspaceBinding } from "./types.js";

const execFileAsync = promisify(execFile);
const knownHostsFile = `${process.env.HOME ?? ""}/.ssh/known_hosts`;

export interface BootstrapResult {
  remotePort: number;
  localPort: number;
  token: string;
  installRoot: string;
  remoteHome: string;
  launchCommand: string;
  healthURL: string;
  tunnelPID?: number;
}

/**
 * Minimal view of a spawned SSH tunnel child. The real `ChildProcess` satisfies
 * this; tests inject a fake so tunnel establishment can be exercised without SSH.
 */
export interface TunnelChild {
  pid?: number;
  exitCode: number | null;
  signalCode: string | null;
  unref(): void;
}

/**
 * Injectable side effects for SSHManager. Defaults reproduce the real behaviour;
 * supplying a partial override lets tests drive the tunnel lifecycle (port scan,
 * probing, teardown, PID identity) deterministically and without a live host.
 */
export interface SSHManagerDeps {
  spawnSSH(args: string[], options: { detached: boolean; stdio: "ignore" }): TunnelChild;
  /** True when something is accepting TCP connections on the local port. */
  isPortListening(port: number): Promise<boolean>;
  /** True when the remote stub answers /global/health successfully through the tunnel. */
  isHealthOK(port: number, token: string): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  kill(pid: number, signal?: string): void;
  now(): number;
  /** Raw process command line (NUL-separated on Linux), or null when the PID is gone. */
  readCmdline(pid: number): string | null;
  /**
   * Per-host known-good stub records. Optional: when absent the manager neither reads nor writes
   * host version requirements (e.g. in unit tests that do not exercise the recording path).
   */
  hostStubs?: HostStubStoreLike;
  /**
   * Runs a remote command over SSH and returns trimmed stdout. Optional; defaults to the real `ssh`
   * exec. Injectable so the stub-install validation flow (upload → validate → commit) can be driven
   * deterministically in tests without a live host.
   */
  execSSH?(sshArgs: string[], command: string): Promise<string>;
  /**
   * Copies a local file to the remote host. Optional; defaults to the real `scp`. Injectable for the
   * same reason as execSSH.
   */
  scp?(
    localPath: string,
    sshConfig: ResolvedHost["host"]["ssh"],
    identityFile: string | undefined,
    destination: string,
  ): Promise<void>;
}

/**
 * Pure predicate: does this process command line belong to an SSH tunnel that
 * forwards the given local port? Handles both the NUL-separated /proc/<pid>/cmdline
 * form and the space-separated `ps -o command=` form. Matching on the `-L <port>:`
 * forward (not merely "an ssh process") avoids killing an unrelated reused PID.
 */
export function sshTunnelCmdlineMatches(cmdline: string, localPort: number): boolean {
  if (!cmdline || !cmdline.trim()) {
    return false;
  }
  const tokens = cmdline.includes("\0")
    ? cmdline.split("\0").filter((token) => token.length > 0)
    : cmdline.trim().split(/\s+/);
  if (tokens.length === 0) {
    return false;
  }
  const exeBase = (tokens[0].split("/").pop() ?? tokens[0]).toLowerCase();
  if (exeBase !== "ssh") {
    return false;
  }
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i] === "-L" && tokens[i + 1].startsWith(`${localPort}:`)) {
      return true;
    }
  }
  return tokens.some((token) => token.startsWith("-L") && token.slice(2).startsWith(`${localPort}:`));
}

/**
 * POSIX single-quote escaping: wrap `value` in single quotes, turning each embedded single quote into
 * the '\'' sequence so the result round-trips through a POSIX shell byte-for-byte. This is the single
 * source of truth for quoting a path that gets interpolated into a remote shell command. Previously
 * this was inlined inconsistently across call sites — one of them emitted `'''` instead of `'\''`,
 * which a shell collapses by silently DROPPING the apostrophe (so an installRoot like
 * `/home/o'brien/.opencode-remote` resolved to the wrong remote path). Exported for unit testing.
 */
export function shellQuote(value: string): string {
  const escaped = value.replace(/'/g, `'\\''`);
  return `'${escaped}'`;
}

/**
 * Shell command that terminates only the stub we previously started, identified by the pid file the
 * stub writes at startup ($installRoot/run/stub.pid). The previous blanket
 * `pkill -f 'opencode-remote-stub'` terminated EVERY stub on the host, so a second OpenCode instance
 * (or a wiped state file) could silently kill a sibling workspace's stub and leave it 401-ing against
 * a rotated token. We verify the recorded pid still refers to the stub before signalling it (pids get
 * reused). If no pid file exists — an older stub that never wrote one — fall back to the name-based
 * pkill so the upgrade path still works. Exported for unit testing.
 */
export function killOldStubCommand(installRoot: string): string {
  return [
    `PIDFILE=${shellQuote(`${installRoot}/run/stub.pid`)}`,
    'if [ -f "$PIDFILE" ]; then',
    '  OLD_PID=$(cat "$PIDFILE" 2>/dev/null)',
    '  case "$OLD_PID" in',
    "    ''|*[!0-9]*) ;;",
    "    *)",
    `      if tr '\\0' ' ' < "/proc/$OLD_PID/cmdline" 2>/dev/null | grep -q 'opencode-remote-stub'; then`,
    '        kill "$OLD_PID" 2>/dev/null || true',
    "      fi",
    "      ;;",
    "  esac",
    '  rm -f "$PIDFILE" 2>/dev/null || true',
    "else",
    "  pkill -f 'opencode-remote-stub' 2>/dev/null || true",
    "fi",
  ].join("\n");
}

/**
 * Shell command that launches the remote stub, detached from the SSH session. `installRoot` and
 * `remotePort` are handed to the Python launcher as shell-quoted argv, NOT interpolated into the
 * Python source: a remote $HOME containing a quote, backslash, or `$` would otherwise corrupt the
 * script or inject code here. The heredoc is quoted ('PY'), so the shell passes the Python body
 * through verbatim while argv is expanded by the shell first. The body uses string concatenation
 * rather than f-strings so it still runs on the python2/python fallbacks. Exported for unit testing.
 */
export function buildRemoteStartCommand(installRoot: string, remotePort: number): string {
  const launchLine = `"$PYBIN" - ${shellQuote(installRoot)} ${remotePort} <<'PY'`;
  return [
    'PYBIN=$(command -v python3 || command -v python2 || command -v python) || exit 127',
    launchLine,
    "import os",
    "import subprocess",
    "import time",
    "import sys",
    "install_root = sys.argv[1]",
    "remote_port = sys.argv[2]",
    "null_in = open('/dev/null', 'rb')",
    "null_out = open('/dev/null', 'ab')",
    "cmd = [install_root + '/bin/opencode-remote-stub', '--listen', '127.0.0.1:' + remote_port, '--token-file', install_root + '/run/stub.token', '--state-dir', install_root + '/state', '--log-file', install_root + '/log/stub.log']",
    "proc = subprocess.Popen(cmd, stdin=null_in, stdout=null_out, stderr=null_out, close_fds=True, preexec_fn=os.setsid)",
    "time.sleep(2)",
    "sys.exit(0 if proc.poll() is None else 1)",
    "PY",
  ].join("\n");
}

/**
 * Detect whether a remote command's output indicates the candidate stub binary cannot execute on
 * this host. This is the safety check that runs a freshly-uploaded candidate on the host (with `-h`,
 * which the Go flag package answers with usage and exit 0 before any side effect) BEFORE it is
 * allowed to overwrite the installed stub. A binary built against a newer glibc than the host has,
 * or for the wrong architecture, fails at load time with one of these loader messages instead of
 * printing usage. Returns the offending output when incompatible, or undefined when the binary
 * loaded cleanly. Exported for unit testing.
 */
export function detectLoaderIncompatibility(output: string): string | undefined {
  const text = output ?? "";
  // glibc version mismatch, e.g. "version `GLIBC_2.34' not found (required by ...)".
  if (/GLIBC_[0-9][0-9.]*[^\n]*not found/.test(text)) {
    return text.trim();
  }
  // Generic dynamic-loader failure, e.g. "error while loading shared libraries: libfoo.so => not found".
  if (/error while loading shared libraries/.test(text)) {
    return text.trim();
  }
  // Wrong architecture / non-ELF, e.g. "cannot execute binary file: Exec format error".
  if (/cannot execute binary file/.test(text) || /Exec format error/.test(text)) {
    return text.trim();
  }
  return undefined;
}

async function defaultIsPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (result: boolean) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(500);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function defaultIsHealthOK(port: number, token: string): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/global/health`, {
      signal: AbortSignal.timeout(500),
      headers: { Authorization: `Bearer ${token}` },
    });
    return response.ok;
  } catch {
    return false;
  }
}

function defaultReadCmdline(pid: number): string | null {
  try {
    if (process.platform === "linux") {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8");
    }
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  } catch {
    return null;
  }
}

const defaultDeps: SSHManagerDeps = {
  spawnSSH: (args, options) => spawn("ssh", args, options) as unknown as TunnelChild,
  isPortListening: defaultIsPortListening,
  isHealthOK: defaultIsHealthOK,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  kill: (pid, signal = "SIGTERM") => {
    process.kill(pid, signal);
  },
  now: () => Date.now(),
  readCmdline: defaultReadCmdline,
};

export class SSHManager {
  private readonly deps: SSHManagerDeps;

  constructor(private readonly config: ResolvedPluginConfig, deps?: Partial<SSHManagerDeps>) {
    this.deps = { ...defaultDeps, ...deps };
  }

  async bootstrap(workspaceID: string, target: ResolvedHost): Promise<BootstrapResult> {
    const sshConfig = target.host.ssh;
    const identityFile = sshConfig.identityFile
      ? sshConfig.identityFile.replace(/^~\//, `${process.env.HOME}/`)
      : undefined;
    const remotePort = this.config.defaults.stubPort;
    const remoteHome = await this.resolveRemoteHome(sshConfig, identityFile);
    const installRoot = this.expandInstallRoot(remoteHome);
    const token = randomBytes(24).toString("hex");
    const sshArgs = this.buildSSHArgs(sshConfig, identityFile);
    const stubBinary = `${installRoot}/bin/opencode-remote-stub`;
    const tokenFile = `${installRoot}/run/stub.token`;
    const stubPath = this.config.stubBinaryPath;
    const tokenDir = mkdtempSync(join(tmpdir(), "opencode-remote-token-"));
    const tokenPath = join(tokenDir, "stub.token");

    await this.execSSH(
      sshArgs,
      [
        "mkdir -p",
        shellQuote(`${installRoot}/bin`),
        shellQuote(`${installRoot}/run`),
        shellQuote(`${installRoot}/log`),
        shellQuote(`${installRoot}/state`),
      ].join(" "),
    );

    if (!existsSync(stubPath)) {
      throw new Error(`Stub binary not found at '${stubPath}'. Build it first or set plugin.stubBinaryPath.`);
    }

    const localStubHash = this.sha256File(stubPath);
    const remoteStubHash = await this.remoteStubHash(sshArgs, stubBinary);
    if (remoteStubHash !== localStubHash) {
      // installStub validates the candidate on the host before it replaces the installed stub, so a
      // binary that cannot execute here (e.g. built against a newer glibc than this host has) can
      // never clobber a working remote stub. Hash equality alone is not a compatibility signal.
      await this.installStub(stubPath, sshArgs, sshConfig, identityFile, stubBinary);
    }

    writeFileSync(tokenPath, token, { mode: 0o600 });
    chmodSync(tokenPath, 0o600);
    const tokenRemoteTemp = `${tokenFile}.tmp`;
    try {
      // scp does not preserve mode bits, so the remote copy could land world-readable under a
      // typical umask. Install it atomically at 0600 (same pattern as installStub) so the shared
      // secret is never readable by other users on the host.
      await this.scp(tokenPath, sshConfig, identityFile, `${sshConfig.user}@${sshConfig.host}:${tokenRemoteTemp}`);
      await this.execSSH(
        sshArgs,
        `chmod 600 ${shellQuote(tokenRemoteTemp)} && mv -f ${shellQuote(tokenRemoteTemp)} ${shellQuote(tokenFile)} && chmod 600 ${shellQuote(tokenFile)}`,
      );
    } catch (error) {
      await this.execSSHAllowFailure(sshArgs, `rm -f ${shellQuote(tokenRemoteTemp)}`);
      throw error;
    } finally {
      try {
        unlinkSync(tokenPath);
      } finally {
        rmSync(tokenDir, { recursive: true, force: true });
      }
    }

    await this.execSSHAllowFailure(sshArgs, killOldStubCommand(installRoot));
    await this.execSSH(sshArgs, `mkdir -p ${shellQuote(`${installRoot}/log`)}`);
    await this.execSSH(sshArgs, buildRemoteStartCommand(installRoot, remotePort));

    const { localPort, tunnelPID } = await this.ensureTunnel(workspaceID, target.host.name, sshConfig, identityFile, remotePort);
    try {
      await this.waitForHealth(localPort, token);
    } catch (error) {
      // Do not orphan the tunnel we just opened when the stub never became healthy.
      await this.closeTunnel(localPort, tunnelPID).catch(() => {});
      throw error;
    }

    // The tunnel is verified healthy: record this host's version requirements and the running
    // stub's hash as the known-good anchor for future bootstraps. Best-effort — recording must
    // never fail an otherwise successful connection.
    await this.recordVerifiedStub(sshArgs, stubBinary, target.host.name);

    return {
      remotePort,
      localPort,
      token,
      installRoot,
      remoteHome,
      launchCommand: this.buildLaunchCommand(installRoot, remotePort),
      healthURL: `http://127.0.0.1:${localPort}/global/health`,
      tunnelPID,
    };
  }

  async teardown(binding: WorkspaceBinding): Promise<void> {
    await this.closeTunnel(binding.localPort, binding.tunnelPID);
    await this.waitForPortClosed(binding.localPort);
  }

  async reconnect(binding: WorkspaceBinding, target: ResolvedHost): Promise<WorkspaceBinding> {
    const sshConfig = target.host.ssh;
    const identityFile = sshConfig.identityFile
      ? sshConfig.identityFile.replace(/^~\//, `${process.env.HOME}/`)
      : undefined;

    if (await this.deps.isHealthOK(binding.localPort, binding.token)) {
      return binding;
    }

    const tunnel = await this.ensureSpecificOrFallbackTunnel(
      binding.workspaceID,
      target.host.name,
      sshConfig,
      identityFile,
      binding.remotePort,
      binding.localPort,
    );

    await this.waitForHealth(tunnel.localPort, binding.token);
    return {
      ...binding,
      localPort: tunnel.localPort,
      tunnelPID: tunnel.tunnelPID,
      status: "ready",
    };
  }

  private buildSSHArgs(
    sshConfig: ResolvedHost["host"]["ssh"],
    identityFile?: string,
  ): string[] {
    const args = [
      "-o",
      "BatchMode=yes",
      "-o",
      "NumberOfPasswordPrompts=0",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      `UserKnownHostsFile=${knownHostsFile}`,
      "-o",
      `ConnectTimeout=${Math.ceil(this.config.tunnel.connectTimeoutMs / 1000)}`,
      "-p",
      String(sshConfig.port || 22),
    ];

    if (identityFile && existsSync(identityFile)) {
      args.push("-i", identityFile);
    }

    if (sshConfig.proxyJump) {
      args.push("-J", sshConfig.proxyJump);
    }

    args.push(`${sshConfig.user}@${sshConfig.host}`);
    return args;
  }

  private async execSSH(sshArgs: string[], command: string): Promise<string> {
    if (this.deps.execSSH) {
      return this.deps.execSSH(sshArgs, command);
    }
    const { stdout } = await execFileAsync("ssh", [...sshArgs, command], {
      timeout: this.config.tunnel.connectTimeoutMs * 2,
    });
    return stdout.trim();
  }

  private async execSSHAllowFailure(sshArgs: string[], command: string): Promise<string> {
    try {
      return await this.execSSH(sshArgs, command);
    } catch {
      return "";
    }
  }

  private async scp(
    localPath: string,
    sshConfig: ResolvedHost["host"]["ssh"],
    identityFile: string | undefined,
    destination: string,
  ): Promise<void> {
    if (this.deps.scp) {
      await this.deps.scp(localPath, sshConfig, identityFile, destination);
      return;
    }
    const args = [
      "-o",
      "BatchMode=yes",
      "-o",
      "NumberOfPasswordPrompts=0",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      `UserKnownHostsFile=${knownHostsFile}`,
      "-P",
      String(sshConfig.port || 22),
    ];

    if (identityFile && existsSync(identityFile)) {
      args.push("-i", identityFile);
    }

    if (sshConfig.proxyJump) {
      args.push("-o", `ProxyJump=${sshConfig.proxyJump}`);
    }

    await execFileAsync("scp", [...args, localPath, destination], {
      timeout: this.config.tunnel.connectTimeoutMs * 4,
    });
  }

  private async installStub(
    localPath: string,
    sshArgs: string[],
    sshConfig: ResolvedHost["host"]["ssh"],
    identityFile: string | undefined,
    remotePath: string,
  ): Promise<void> {
    const tempPath = `${remotePath}.upload-${process.pid}-${Date.now()}`;
    await this.scp(localPath, sshConfig, identityFile, `${sshConfig.user}@${sshConfig.host}:${tempPath}`);
    await this.execSSH(sshArgs, `chmod +x ${shellQuote(tempPath)}`);
    // Validate the candidate on the host BEFORE it replaces the installed stub. Running it with -h
    // makes the Go flag package print usage and exit before any side effect, so this is a safe load
    // test: a binary that cannot execute here (glibc/arch mismatch) fails with a loader error. Only
    // a candidate the loader accepts is moved into place; otherwise the existing remote stub is
    // preserved and the failure is surfaced instead of silently bricking the host.
    const validation = await this.validateStubCandidate(sshArgs, tempPath);
    if (!validation.ok) {
      await this.execSSHAllowFailure(sshArgs, `rm -f ${shellQuote(tempPath)}`);
      throw new Error(validation.message);
    }
    await this.execSSH(
      sshArgs,
      `mv -f ${shellQuote(tempPath)} ${shellQuote(remotePath)} && chmod +x ${shellQuote(remotePath)}`,
    );
  }

  /**
   * Run a freshly-uploaded candidate stub on the host with `-h` (answered by the Go flag package
   * with usage + exit 0 before any side effect) and decide whether the loader accepts it. Returns
   * ok:false — never allowing the overwrite — when the binary cannot execute here or when the check
   * itself could not run, so the existing remote stub is always preserved on any doubt.
   */
  private async validateStubCandidate(
    sshArgs: string[],
    remoteTempPath: string,
  ): Promise<{ ok: boolean; message: string }> {
    try {
      // Merge stderr so loader errors are captured, and append the exit code for diagnostics. The
      // trailing echo makes the overall command exit 0, so a non-zero candidate exit does not throw
      // here; compatibility is decided by the loader-error patterns in the output, not the exit code.
      const output = await this.execSSH(
        sshArgs,
        `${shellQuote(remoteTempPath)} -h 2>&1; echo "__STUB_CHECK_EXIT__$?"`,
      );
      const incompat = detectLoaderIncompatibility(output);
      if (incompat) {
        return {
          ok: false,
          message:
            "Refusing to install the stub binary: it cannot execute on this host, so the existing " +
            `remote stub was left untouched. Loader output: ${incompat}. Rebuild the stub as a static ` +
            "binary (CGO_ENABLED=0) or for a target matching this host's glibc/architecture.",
        };
      }
      return { ok: true, message: "" };
    } catch (error) {
      // The validation command itself could not run (SSH failure). Do not silently allow the
      // overwrite; surface the failure so the caller aborts rather than clobbering the remote stub.
      return {
        ok: false,
        message:
          "Could not validate the stub binary on the remote host before installing it; the existing " +
          `remote stub was left untouched. Validation error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * After a tunnel is verified healthy, probe the host's runtime version requirements and the
   * running stub's hash, and store them as this host's known-good record. Best-effort: any failure
   * is swallowed so recording can never fail a successful connection.
   */
  private async recordVerifiedStub(
    sshArgs: string[],
    stubBinary: string,
    hostKey: string,
  ): Promise<void> {
    const store = this.deps.hostStubs;
    if (!store) {
      return;
    }
    try {
      const probe = await this.execSSH(
        sshArgs,
        [
          'echo "GLIBC:$(ldd --version 2>/dev/null | head -1)"',
          'echo "ARCH:$(uname -m 2>/dev/null)"',
          `echo "HASH:$(sha256sum ${shellQuote(stubBinary)} 2>/dev/null | awk '{print $1}')"`,
        ].join("; "),
      );
      const glibc = this.parseProbeField(probe, "GLIBC");
      const arch = this.parseProbeField(probe, "ARCH");
      const stubHash = this.parseProbeField(probe, "HASH");
      if (!stubHash) {
        // Could not read the running stub's hash; a record without it is not a useful anchor.
        return;
      }
      store.set({
        hostKey,
        stubHash,
        glibc: this.extractGlibcVersion(glibc),
        arch,
        verifiedAt: this.deps.now(),
      });
    } catch {
      // Recording is best-effort; never fail the connection over it.
    }
  }

  private parseProbeField(output: string, field: string): string {
    const prefix = `${field}:`;
    for (const line of (output ?? "").split("\n")) {
      if (line.startsWith(prefix)) {
        return line.slice(prefix.length).trim();
      }
    }
    return "";
  }

  private extractGlibcVersion(lddLine: string): string {
    // `ldd --version` prints e.g. "ldd (Debian GLIBC 2.19-18+deb8u10) 2.19" or "ldd (GNU libc) 2.35";
    // the effective version is the trailing token.
    const match = (lddLine ?? "").match(/([0-9]+\.[0-9]+)\s*$/);
    return match ? match[1] : (lddLine ?? "").trim();
  }

  private sha256File(path: string): string {
    const hash = createHash("sha256");
    hash.update(readFileSync(path));
    return hash.digest("hex");
  }

  private async remoteStubHash(sshArgs: string[], remotePath: string): Promise<string | undefined> {
    const output = await this.execSSHAllowFailure(
      sshArgs,
      `if [ -f ${shellQuote(remotePath)} ]; then sha256sum ${shellQuote(remotePath)} 2>/dev/null | awk '{print $1}'; fi`,
    );
    const hash = output.trim();
    return hash || undefined;
  }

  private async resolveRemoteHome(
    sshConfig: ResolvedHost["host"]["ssh"],
    identityFile?: string,
  ): Promise<string> {
    const sshArgs = this.buildSSHArgs(sshConfig, identityFile);
    const home = await this.execSSH(sshArgs, "printf '%s' \"$HOME\"");
    if (!home) {
      throw new Error(`Unable to determine remote home for ${sshConfig.user}@${sshConfig.host}`);
    }
    return home;
  }

  private async ensureTunnel(
    workspaceID: string,
    host: string,
    sshConfig: ResolvedHost["host"]["ssh"],
    identityFile: string | undefined,
    remotePort: number,
  ): Promise<{ localPort: number; tunnelPID?: number }> {
    const [start, end] = this.config.tunnel.localPortRange;
    const span = end - start + 1;
    const initialPort = this.allocateInitialLocalPort(workspaceID, host);

    for (let attempt = 0; attempt < span; attempt++) {
      const localPort = start + ((initialPort - start + attempt) % span);
      const tunnelPID = await this.tryStartTunnel(sshConfig, identityFile, localPort, remotePort);
      if (tunnelPID) {
        return { localPort, tunnelPID };
      }
    }

    throw new Error(`Unable to establish SSH tunnel: no available local port in range ${start}-${end}`);
  }

  private async ensureSpecificOrFallbackTunnel(
    workspaceID: string,
    host: string,
    sshConfig: ResolvedHost["host"]["ssh"],
    identityFile: string | undefined,
    remotePort: number,
    preferredLocalPort: number,
  ): Promise<{ localPort: number; tunnelPID?: number }> {
    const tunnelPID = await this.tryStartTunnel(sshConfig, identityFile, preferredLocalPort, remotePort);
    if (tunnelPID) {
      return { localPort: preferredLocalPort, tunnelPID };
    }

    return this.ensureTunnel(workspaceID, host, sshConfig, identityFile, remotePort);
  }

  private async tryStartTunnel(
    sshConfig: ResolvedHost["host"]["ssh"],
    identityFile: string | undefined,
    localPort: number,
    remotePort: number,
  ): Promise<number | undefined> {
    if (await this.deps.isPortListening(localPort)) {
      // Something is already bound to this local port; try the next candidate.
      return undefined;
    }

    const args = [
      "-N",
      "-o",
      "BatchMode=yes",
      "-o",
      "NumberOfPasswordPrompts=0",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ServerAliveInterval=10",
      "-L",
      `${localPort}:127.0.0.1:${remotePort}`,
    ];

    if (identityFile && existsSync(identityFile)) {
      args.push("-i", identityFile);
    }

    if (sshConfig.proxyJump) {
      args.push("-J", sshConfig.proxyJump);
    }

    args.push(
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      `UserKnownHostsFile=${knownHostsFile}`,
      "-p",
      String(sshConfig.port || 22),
      `${sshConfig.user}@${sshConfig.host}`,
    );

    const child = this.deps.spawnSSH(args, { detached: true, stdio: "ignore" });
    child.unref();

    try {
      await this.waitForTunnelListening(localPort, child);
      return child.pid;
    } catch {
      if (child.pid) {
        try {
          this.deps.kill(child.pid, "SIGTERM");
        } catch {
          // Ignore cleanup errors if the process already exited.
        }
      }
      return undefined;
    }
  }

  /**
   * Wait until the spawned SSH process is actually listening on the local port.
   *
   * This is deliberately a LOCAL listener check (TCP connect + child liveness), not
   * an end-to-end health probe. A dead remote stub still yields a working local
   * listener, so judging establishment by `/global/health` would burn the full
   * connect timeout on every candidate port (a ~4h scan across the port range) before
   * failing. Service health is a separate gate (`waitForHealth`), applied once after
   * the tunnel is up. Fails fast when the SSH child exits (auth/bind failure).
   */
  private async waitForTunnelListening(localPort: number, child: TunnelChild): Promise<void> {
    const deadline = this.deps.now() + this.config.tunnel.connectTimeoutMs;

    while (this.deps.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `SSH tunnel process exited before listening on port ${localPort} (exit=${child.exitCode}, signal=${child.signalCode})`,
        );
      }
      if (await this.deps.isPortListening(localPort)) {
        return;
      }
      await this.deps.sleep(100);
    }

    throw new Error(`SSH tunnel did not start listening on local port ${localPort}`);
  }

  private async closeTunnel(localPort: number, tunnelPID?: number): Promise<void> {
    if (tunnelPID) {
      // Only signal the PID if it is still OUR ssh tunnel; PIDs get reused and
      // blindly killing a stale PID could terminate an unrelated process.
      if (this.isOurTunnelProcess(tunnelPID, localPort)) {
        try {
          this.deps.kill(tunnelPID, "SIGTERM");
          return;
        } catch {
          // Fall through to a best-effort local-port validation below.
        }
      }
    }

    if (await this.deps.isPortListening(localPort)) {
      throw new Error(`Tunnel on local port ${localPort} is reachable but no tracked PID is available for teardown`);
    }
  }

  private isOurTunnelProcess(pid: number, localPort: number): boolean {
    const cmdline = this.deps.readCmdline(pid);
    if (!cmdline) {
      return false;
    }
    return sshTunnelCmdlineMatches(cmdline, localPort);
  }

  private async waitForHealth(localPort: number, token: string): Promise<void> {
    const deadline = this.deps.now() + this.config.tunnel.healthTimeoutMs;

    while (this.deps.now() < deadline) {
      if (await this.deps.isHealthOK(localPort, token)) {
        return;
      }
      await this.deps.sleep(300);
    }

    throw new Error(`Remote stub did not become healthy on local port ${localPort}`);
  }

  private async isPortListening(localPort: number): Promise<boolean> {
    return this.deps.isPortListening(localPort);
  }

  private async waitForPortClosed(localPort: number): Promise<void> {
    const deadline = this.deps.now() + 5000;

    while (this.deps.now() < deadline) {
      if (!(await this.deps.isPortListening(localPort))) {
        return;
      }
      await this.deps.sleep(200);
    }

    throw new Error(`SSH tunnel on local port ${localPort} did not close after teardown`);
  }

  allocateInitialLocalPort(workspaceID: string, host: string): number {
    const [start, end] = this.config.tunnel.localPortRange;
    const seed = `${workspaceID}:${host}`;
    let hash = 0;
    for (const char of seed) {
      hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    }
    return start + (hash % (end - start + 1));
  }

  private expandInstallRoot(remoteHome: string): string {
    if (this.config.installRoot.startsWith("~/")) {
      return `${remoteHome}/${this.config.installRoot.slice(2)}`;
    }
    return this.config.installRoot;
  }

  private buildLaunchCommand(installRoot: string, remotePort: number): string {
    return [
      `${installRoot}/bin/opencode-remote-stub`,
      `--listen 127.0.0.1:${remotePort}`,
      `--token-file ${installRoot}/run/stub.token`,
      `--state-dir ${installRoot}/state`,
      `--log-file ${installRoot}/log/stub.log`,
    ].join(" ");
  }

  async ensureRecoveredBinding(binding: WorkspaceBinding, target: ResolvedHost): Promise<WorkspaceBinding> {
    if (await this.deps.isHealthOK(binding.localPort, binding.token)) {
      return binding;
    }
    return this.reconnect(binding, target);
  }

  async validateRecoveredBinding(binding: WorkspaceBinding): Promise<boolean> {
    return this.deps.isHealthOK(binding.localPort, binding.token);
  }

  async closeRecoveredBinding(binding: WorkspaceBinding): Promise<void> {
    if (binding.tunnelPID) {
      await this.teardown(binding);
      return;
    }

    if (await this.isPortListening(binding.localPort)) {
      throw new Error(`Recovered tunnel on local port ${binding.localPort} is reachable but has no tracked PID for safe teardown`);
    }
  }

  async isBindingReady(binding: WorkspaceBinding): Promise<boolean> {
    return this.deps.isHealthOK(binding.localPort, binding.token);
  }

  async reconnectBinding(binding: WorkspaceBinding, target: ResolvedHost): Promise<WorkspaceBinding> {
    return this.ensureRecoveredBinding(binding, target);
  }

  async canReachBinding(binding: WorkspaceBinding): Promise<boolean> {
    return this.deps.isHealthOK(binding.localPort, binding.token);
  }

  async probeBinding(binding: WorkspaceBinding): Promise<boolean> {
    return this.deps.isHealthOK(binding.localPort, binding.token);
  }

  async ensureReady(binding: WorkspaceBinding, target: ResolvedHost): Promise<WorkspaceBinding> {
    return this.ensureRecoveredBinding(binding, target);
  }

  async ensureActive(binding: WorkspaceBinding, target: ResolvedHost): Promise<WorkspaceBinding> {
    return this.ensureRecoveredBinding(binding, target);
  }

  async reconnectAfterRestart(binding: WorkspaceBinding, target: ResolvedHost): Promise<WorkspaceBinding> {
    return this.ensureRecoveredBinding(binding, target);
  }

  async ensureAfterRestart(binding: WorkspaceBinding, target: ResolvedHost): Promise<WorkspaceBinding> {
    return this.ensureRecoveredBinding(binding, target);
  }

  async ensureTargetReady(binding: WorkspaceBinding, target: ResolvedHost): Promise<WorkspaceBinding> {
    return this.ensureRecoveredBinding(binding, target);
  }

  async reconnectTargetBinding(binding: WorkspaceBinding, target: ResolvedHost): Promise<WorkspaceBinding> {
    return this.ensureRecoveredBinding(binding, target);
  }
}