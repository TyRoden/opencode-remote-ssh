import type { PluginInput, WorkspaceAdapter, WorkspaceInfo, WorkspaceTarget } from "@opencode-ai/plugin";
import { tool } from "@opencode-ai/plugin";
import { resolveConfig, type ResolvedPluginConfig } from "./config.js";
import { HostStubStore } from "./hostStubs.js";
import { LeaseManager } from "./leases.js";
import { ProviderRegistry } from "./provider.js";
import { SSHManager, type BootstrapResult } from "./ssh.js";
import { RuntimeState } from "./state.js";
import type { PluginConfig, ResolvedHost, WorkspaceBinding } from "./types.js";

/**
 * Transport operations the binding lifecycle needs from the SSH layer. SSHManager
 * satisfies this structurally; tests inject a fake to exercise the lifecycle without a
 * live host. Kept minimal on purpose so the seam cannot drift from the real transport.
 */
export interface RemoteTransport {
  bootstrap(workspaceID: string, selection: ResolvedHost): Promise<BootstrapResult>;
  ensureRecoveredBinding(binding: WorkspaceBinding, selection: ResolvedHost): Promise<WorkspaceBinding>;
  closeRecoveredBinding(binding: WorkspaceBinding): Promise<void>;
}

const leases = new LeaseManager();
const state = new RuntimeState();
const hostStubs = new HostStubStore();
let config: ResolvedPluginConfig;
let sshManager: RemoteTransport;
let providers: ProviderRegistry;

function providerRequestForWorkspace(workspace: WorkspaceInfo) {
  if (!workspace.extra || typeof (workspace.extra as Record<string, unknown>).provider !== "string") {
    throw new Error("Workspace extra.provider must be configured");
  }

  return {
    provider: (workspace.extra as Record<string, unknown>).provider as string,
    host: typeof (workspace.extra as Record<string, unknown>).host === "string"
      ? ((workspace.extra as Record<string, unknown>).host as string)
      : undefined,
    labels: Array.isArray((workspace.extra as Record<string, unknown>).labels)
      ? ((workspace.extra as Record<string, unknown>).labels as unknown[]).filter(
          (value): value is string => typeof value === "string",
        )
      : undefined,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Strip secrets and internal handles from a binding before it reaches tool output / model
 * history. The bearer token grants full control of the remote stub, so it must never be
 * serialized into a tool result. tunnelPID is an internal handle with no user value.
 */
function redactBinding(binding: WorkspaceBinding): Omit<WorkspaceBinding, "token" | "tunnelPID"> {
  const { token: _token, tunnelPID: _tunnelPID, ...safe } = binding;
  return safe;
}

/**
 * Best-effort teardown for a binding whose tunnel was established but whose workspace was
 * never fully created/persisted. Releases the lease and closes the tunnel so a post-bootstrap
 * failure cannot orphan the local ssh process or leak the host lease.
 */
async function cleanupPartialBinding(binding: WorkspaceBinding): Promise<void> {
  try {
    await sshManager.closeRecoveredBinding(binding);
  } catch {
    // Teardown is best-effort; never let cleanup mask the original failure.
  }
  try {
    providers.release(binding.host, binding.workspaceID);
  } catch {
    // Lease may already be released; ignore.
  }
}

async function createRemoteSession(binding: import("./types.js").WorkspaceBinding, title = "Remote Session"): Promise<string> {
  const sessionID = `sess_${Date.now()}`;
  const response = await fetch(`http://127.0.0.1:${binding.localPort}/session`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${binding.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ id: sessionID, title, workspaceID: binding.workspaceID }),
  });

  if (!response.ok) {
    throw new Error(`Remote session create failed: HTTP ${response.status} ${await response.text()}`);
  }

  return sessionID;
}

async function createRemoteWorkspace(binding: import("./types.js").WorkspaceBinding): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${binding.localPort}/experimental/workspace`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${binding.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      id: binding.workspaceID,
      type: "ssh-provider",
      name: "Remote Workspace",
      extra: { provider: binding.provider, host: binding.host },
    }),
  });

  if (!response.ok) {
    throw new Error(`Remote workspace create failed: HTTP ${response.status} ${await response.text()}`);
  }
}

async function createConnectedBinding(providerName: string, host: string | undefined, workspaceName: string) {
  const workspaceID = `remote-${Date.now()}-${workspaceName.replace(/\s+/g, "-")}`;
  const selection = providers.acquireResolved({ provider: providerName, host }, workspaceID);

  let bootstrap: BootstrapResult | undefined;
  try {
    bootstrap = await sshManager.bootstrap(workspaceID, selection);
    const binding: WorkspaceBinding = {
      workspaceID,
      provider: selection.provider,
      host: selection.host.name,
      remotePort: bootstrap.remotePort,
      localPort: bootstrap.localPort,
      token: bootstrap.token,
      leaseMode: config.defaults.leaseMode,
      status: "ready",
      tunnelPID: bootstrap.tunnelPID,
    };

    await createRemoteWorkspace(binding);
    binding.sessionID = await createRemoteSession(binding);
    setBinding(binding);
    return binding;
  } catch (error) {
    // The tunnel was already established by bootstrap; tear it down and release the lease so a
    // post-bootstrap failure does not orphan the local ssh process or hold the host hostage.
    await cleanupPartialBinding({
      workspaceID,
      provider: selection.provider,
      host: selection.host.name,
      remotePort: bootstrap?.remotePort ?? 0,
      localPort: bootstrap?.localPort ?? 0,
      token: bootstrap?.token ?? "",
      leaseMode: config.defaults.leaseMode,
      status: "failed",
      tunnelPID: bootstrap?.tunnelPID,
    });
    throw error;
  }
}

async function findReusableBinding(providerName: string, host?: string) {
  // Validate an explicit host request up front, independent of leases and of any stored binding.
  // A bad request (unknown provider/host) must fail before we iterate bindings, so it can never
  // delete or release an unrelated healthy binding — the old code threw inside the loop and its
  // catch deleted whichever binding it happened to be holding.
  let targetHostName: string | undefined;
  if (host) {
    targetHostName = providers.resolveHost(providerName, host).host.name;
  }

  for (const binding of listBindings()) {
    if (binding.status === "removed" || binding.provider !== providerName) {
      continue;
    }

    // With an explicit host, only bindings on that host are candidates. Bindings on other hosts
    // are simply not reusable for this request — leave them completely untouched.
    if (targetHostName && binding.host !== targetHostName) {
      continue;
    }

    try {
      const selection = providers.acquireResolved({ provider: providerName, host: binding.host }, binding.workspaceID);
      if (selection.host.name !== binding.host) {
        providers.release(selection.host.name, binding.workspaceID);
        continue;
      }

      const recovered = await sshManager.ensureRecoveredBinding(binding, selection);
      if (!recovered.sessionID) {
        recovered.sessionID = await createRemoteSession(recovered);
      }
      replaceBinding(recovered);
      return recovered;
    } catch {
      // The host is valid (validated above) and this binding is on it, so an acquire/recover
      // failure means this binding's own host or lease is genuinely unusable: it is stale. Drop
      // only this binding. (Bad requests never reach here — they threw before the loop.)
      providers.release(binding.host, binding.workspaceID);
      state.delete(binding.workspaceID);
    }
  }

  return undefined;
}

async function removeRemoteWorkspace(binding: import("./types.js").WorkspaceBinding): Promise<void> {
  if (binding.sessionID) {
    try {
      await fetch(`http://127.0.0.1:${binding.localPort}/session/${binding.sessionID}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${binding.token}` },
      });
    } catch {
      // Best-effort remote cleanup; local lease/tunnel cleanup still runs below.
    }
  }

  try {
    await fetch(`http://127.0.0.1:${binding.localPort}/experimental/workspace/${binding.workspaceID}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${binding.token}` },
    });
  } catch {
    // Best-effort remote cleanup; local lease/tunnel cleanup still runs below.
  }
}

async function ensureBindingReady(binding: import("./types.js").WorkspaceBinding): Promise<import("./types.js").WorkspaceBinding> {
  const selection = providers.acquireResolved({
    provider: binding.provider,
    host: binding.host,
  }, binding.workspaceID);
  const recovered = await sshManager.ensureRecoveredBinding(binding, selection);
  if (recovered.localPort !== binding.localPort || recovered.tunnelPID !== binding.tunnelPID || recovered.status !== binding.status) {
    state.replace(recovered);
    return recovered;
  }
  return binding;
}

function rehydrateLeasesFromState(): void {
  leases.clear();
  for (const binding of state.list()) {
    if (binding.status === "removed") {
      continue;
    }
    leases.restore(binding.host, binding.workspaceID, binding.leaseMode);
  }
}

async function removeBinding(binding: import("./types.js").WorkspaceBinding): Promise<void> {
  await removeRemoteWorkspace(binding);
  await sshManager.closeRecoveredBinding(binding);
  providers.release(binding.host, binding.workspaceID);
  state.delete(binding.workspaceID);
}

function setBinding(binding: import("./types.js").WorkspaceBinding): void {
  state.set(binding);
}

function replaceBinding(binding: import("./types.js").WorkspaceBinding): void {
  state.replace(binding);
}

function listBindings() {
  return state.list();
}

function getBinding(workspaceID: string) {
  return state.get(workspaceID);
}

function deleteBinding(workspaceID: string) {
  state.delete(workspaceID);
}

function releaseBindingHost(host: string, workspaceID: string) {
  providers.release(host, workspaceID);
}

function releaseRecoveredBinding(binding: import("./types.js").WorkspaceBinding) {
  providers.release(binding.host, binding.workspaceID);
}

async function getReadyBinding(workspaceID: string) {
  const binding = state.get(workspaceID);
  if (!binding) {
    return undefined;
  }
  return ensureBindingReady(binding);
}

function _stateForTesting() {
  return state;
}

function _hostStubsForTesting() {
  return hostStubs;
}

function _leasesForTesting() {
  return leases;
}

function _providersForTesting() {
  return providers;
}

function _sshManagerForTesting() {
  return sshManager;
}

function _configForTesting() {
  return config;
}

function _rehydrateForTesting() {
  rehydrateLeasesFromState();
}

void _stateForTesting;
void _hostStubsForTesting;
void _leasesForTesting;
void _providersForTesting;
void _sshManagerForTesting;
void _configForTesting;
void _rehydrateForTesting;
void replaceBinding;
void deleteBinding;
void releaseBindingHost;
void releaseRecoveredBinding;
void getReadyBinding;
void listBindings;
void getBinding;
void setBinding;
void removeBinding;

/**
 * Initialize the module-level runtime singletons for unit tests, optionally with an injected
 * transport and provider registry. Lets tests drive the binding lifecycle (reuse, cleanup,
 * error isolation, redaction) without a live SSH host. Not part of the plugin's public API.
 */
export async function _initRuntimeForTesting(
  options: PluginConfig,
  transport?: RemoteTransport,
  providerRegistry?: ProviderRegistry,
): Promise<void> {
  config = resolveConfig(options ?? { providers: {} });
  sshManager = transport ?? new SSHManager(config, { hostStubs });
  providers = providerRegistry ?? new ProviderRegistry(config, leases);
  rehydrateLeasesFromState();
}

/**
 * Direct handles on the binding-lifecycle functions for unit tests. Exported together so tests
 * can exercise reuse/cleanup/redaction logic in isolation. Not part of the plugin's public API.
 */
export const _lifecycleForTesting = {
  findReusableBinding,
  createConnectedBinding,
  cleanupPartialBinding,
  redactBinding,
  ensureBindingReady,
  removeBinding,
  listBindings,
  getBinding,
  setBinding,
  deleteBinding,
};


function resolveProvider(workspace: WorkspaceInfo) {
  return providers.acquireResolved(providerRequestForWorkspace(workspace), workspace.id);
}

function configureWorkspace(workspace: WorkspaceInfo): WorkspaceInfo {
  const selection = resolveProvider(workspace);

  return {
    ...workspace,
    type: workspace.type || "ssh-provider",
    name: workspace.name ?? selection.host.name,
    extra: {
      ...(workspace.extra ?? {}),
      provider: selection.provider,
      host: selection.host.name,
    },
  };
}

async function createWorkspace(workspace: WorkspaceInfo): Promise<void> {
  const selection = providers.acquireResolved(providerRequestForWorkspace(workspace), workspace.id);

  let bootstrap: BootstrapResult | undefined;
  try {
    bootstrap = await sshManager.bootstrap(workspace.id, selection);

    setBinding({
      workspaceID: workspace.id,
      provider: selection.provider,
      host: selection.host.name,
      remotePort: bootstrap.remotePort,
      localPort: bootstrap.localPort,
      token: bootstrap.token,
      leaseMode: config.defaults.leaseMode,
      status: "ready",
      tunnelPID: bootstrap.tunnelPID,
    });
  } catch (error) {
    await cleanupPartialBinding({
      workspaceID: workspace.id,
      provider: selection.provider,
      host: selection.host.name,
      remotePort: bootstrap?.remotePort ?? 0,
      localPort: bootstrap?.localPort ?? 0,
      token: bootstrap?.token ?? "",
      leaseMode: config.defaults.leaseMode,
      status: "failed",
      tunnelPID: bootstrap?.tunnelPID,
    });
    throw error;
  }
}

async function removeWorkspace(workspace: WorkspaceInfo): Promise<void> {
  const binding = getBinding(workspace.id);
  if (!binding) {
    return;
  }

  await removeBinding(binding);
}

async function getTarget(workspace: WorkspaceInfo): Promise<WorkspaceTarget> {
  const binding = await getReadyBinding(workspace.id);
  if (!binding) {
    throw new Error(`Workspace '${workspace.id}' is not active`);
  }

  return {
    type: "remote",
    url: `http://127.0.0.1:${binding.localPort}`,
    headers: {
      Authorization: `Bearer ${binding.token}`,
    },
  };
}

const sshProviderAdaptor: WorkspaceAdapter = {
  name: "SSH Provider",
  description: "Remote Linux host over SSH-backed Go stub",
  configure: configureWorkspace,
  create: createWorkspace,
  remove: removeWorkspace,
  target: getTarget,
};

export default async function OpencodeRemotePlugin(input: PluginInput, options?: Record<string, unknown>) {
  if (!input.experimental_workspace) {
    throw new Error("[opencode-remote] experimental_workspace not available");
  }

  config = resolveConfig((options as ResolvedPluginConfig | undefined) ?? { providers: {} });
  sshManager = new SSHManager(config, { hostStubs });
  providers = new ProviderRegistry(config, leases);
  rehydrateLeasesFromState();
  input.experimental_workspace.register("ssh-provider", sshProviderAdaptor);

  return {
    tool: {
      "remote-workspace-create": tool({
        description: "Create a remote SSH workspace on a configured host",
        args: {
          workspaceName: tool.schema.string().describe("Name for the workspace"),
          provider: tool.schema.string().optional().describe("Provider name from plugin config"),
          host: tool.schema.string().optional().describe("Specific configured host name to use"),
        },
        async execute(args) {
          try {
            const providerName = args.provider || Object.keys(config.providers)[0];
            if (!providerName) {
              throw new Error("No providers configured for opencode-remote-provider");
            }

            const workspaceID = `remote-${Date.now()}-${args.workspaceName.replace(/\s+/g, "-")}`;
            const selection = providers.acquireResolved({
              provider: providerName,
              host: args.host,
            }, workspaceID);

            let bootstrap: BootstrapResult | undefined;
            try {
              bootstrap = await sshManager.bootstrap(workspaceID, selection);
              setBinding({
                workspaceID,
                provider: selection.provider,
                host: selection.host.name,
                remotePort: bootstrap.remotePort,
                localPort: bootstrap.localPort,
                token: bootstrap.token,
                leaseMode: config.defaults.leaseMode,
                status: "ready",
                tunnelPID: bootstrap.tunnelPID,
              });
            } catch (error) {
              await cleanupPartialBinding({
                workspaceID,
                provider: selection.provider,
                host: selection.host.name,
                remotePort: bootstrap?.remotePort ?? 0,
                localPort: bootstrap?.localPort ?? 0,
                token: bootstrap?.token ?? "",
                leaseMode: config.defaults.leaseMode,
                status: "failed",
                tunnelPID: bootstrap?.tunnelPID,
              });
              throw error;
            }

            return JSON.stringify({
              success: true,
              workspaceID,
              provider: selection.provider,
              host: selection.host.name,
              message: `Remote workspace '${args.workspaceName}' created on ${selection.host.name}`,
            });
          } catch (error) {
            return JSON.stringify({
              success: false,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        },
      }),
      "remote-switch": tool({
        description: "Connect to a configured remote SSH host and make it available as the active remote workspace",
        args: {
          host: tool.schema.string().optional().describe("Configured host name, ssh.host, or alias to connect to"),
          provider: tool.schema.string().optional().describe("Provider name from plugin config"),
        },
        async execute(args) {
          try {
            const providerName = args.provider || Object.keys(config.providers)[0] || "default";
            const binding = await findReusableBinding(providerName, args.host)
              ?? await createConnectedBinding(providerName, args.host, args.host || providerName);

            return JSON.stringify({
              success: true,
              type: "remote",
              url: `http://127.0.0.1:${binding.localPort}`,
              workspaceID: binding.workspaceID,
              sessionID: binding.sessionID,
              provider: binding.provider,
              host: binding.host,
              localPort: binding.localPort,
              message: `SWITCHED TO REMOTE: ${binding.host} on local port ${binding.localPort}`,
            });
          } catch (error) {
            return JSON.stringify({ success: false, error: errorMessage(error) });
          }
        },
      }),
      "remote-status": tool({
        description: "Check remote SSH workspace connection status and recover stale tunnels when possible",
        args: {},
        async execute() {
          const bindings = [];
          for (const binding of listBindings()) {
            try {
              const ready = await ensureBindingReady(binding);
              bindings.push({ ...redactBinding(ready), hostStub: hostStubs.get(ready.host) });
            } catch (error) {
              // A binding that cannot be recovered is dropped, but its tunnel must be torn down
              // too — otherwise the local ssh process (recorded only in the deleted binding) is
              // orphaned. Teardown failures are reported, never thrown: one bad binding must not
              // abort the status of the rest.
              try {
                await sshManager.closeRecoveredBinding(binding);
              } catch {
                // Best-effort; the binding is being dropped regardless.
              }
              providers.release(binding.host, binding.workspaceID);
              state.delete(binding.workspaceID);
              bindings.push({
                workspaceID: binding.workspaceID,
                provider: binding.provider,
                host: binding.host,
                status: "failed",
                error: errorMessage(error),
              });
            }
          }

          return JSON.stringify({ connected: bindings.some((binding) => binding.status === "ready"), workspaces: bindings });
        },
      }),
      "remote-disconnect": tool({
        description: "Disconnect one or all remote SSH workspaces and return to local operation",
        args: {
          workspaceID: tool.schema.string().optional().describe("Workspace ID to disconnect; defaults to all active remote workspaces"),
        },
        async execute(args) {
          const bindings = args.workspaceID ? listBindings().filter((binding) => binding.workspaceID === args.workspaceID) : listBindings();
          if (bindings.length === 0) {
            return JSON.stringify({ success: false, error: "No active remote connection to disconnect." });
          }

          const removed = [];
          const failures = [];
          for (const binding of bindings) {
            try {
              await removeBinding(binding);
              removed.push(binding.workspaceID);
            } catch (error) {
              // Isolate per binding: report this failure and keep disconnecting the rest, rather
              // than aborting the whole operation on the first unteardownable binding.
              failures.push({ workspaceID: binding.workspaceID, error: errorMessage(error) });
            }
          }

          return JSON.stringify({
            success: failures.length === 0,
            removed,
            ...(failures.length > 0 ? { failures } : {}),
            message: failures.length === 0
              ? "Disconnected remote workspace connection(s)."
              : `Disconnected ${removed.length} connection(s); ${failures.length} failed.`,
          });
        },
      }),
      "remote-doctor": tool({
        description: "Run a live remote SSH provider preflight by connecting, health-checking, and cleaning up a test workspace",
        args: {
          host: tool.schema.string().optional().describe("Configured host name, ssh.host, or alias to test"),
          provider: tool.schema.string().optional().describe("Provider name from plugin config"),
        },
        async execute(args) {
          const providerName = args.provider || Object.keys(config.providers)[0] || "default";
          let binding: import("./types.js").WorkspaceBinding | undefined;
          let createdForDoctor = false;
          try {
            binding = await findReusableBinding(providerName, args.host);
            if (!binding) {
              binding = await createConnectedBinding(providerName, args.host, `doctor-${args.host || providerName}`);
              createdForDoctor = true;
            }
            const response = await fetch(`http://127.0.0.1:${binding.localPort}/global/health`, {
              headers: { Authorization: `Bearer ${binding.token}` },
            });
            if (!response.ok) {
              throw new Error(`Health check failed through target: HTTP ${response.status} ${await response.text()}`);
            }

            return JSON.stringify({
              success: true,
              provider: binding.provider,
              host: binding.host,
              workspaceID: binding.workspaceID,
              sessionID: binding.sessionID,
              localPort: binding.localPort,
              reused: !createdForDoctor,
              hostStub: hostStubs.get(binding.host),
              health: await response.json(),
            });
          } catch (error) {
            return JSON.stringify({ success: false, error: errorMessage(error) });
          } finally {
            if (binding && createdForDoctor) {
              try {
                await removeBinding(binding);
              } catch {
                // Doctor should report the primary failure rather than hide it with cleanup noise.
              }
            }
          }
        },
      }),
      "remote-workspace-list": tool({
        description: "List active remote workspaces",
        args: {},
        async execute() {
          const recovered = [];
          for (const binding of listBindings()) {
            try {
              recovered.push(redactBinding(await ensureBindingReady(binding)));
            } catch (error) {
              // Isolate per binding: a single unrecoverable workspace must not throw the whole
              // list tool. Report it inline and continue.
              recovered.push({
                workspaceID: binding.workspaceID,
                provider: binding.provider,
                host: binding.host,
                status: "failed",
                error: errorMessage(error),
              });
            }
          }
          return JSON.stringify({ workspaces: recovered });
        },
      }),
      "remote-workspace-remove": tool({
        description: "Remove a remote workspace",
        args: {
          workspaceID: tool.schema.string().describe("Workspace ID to remove"),
        },
        async execute(args) {
          const binding = getBinding(args.workspaceID);
          if (!binding) {
            return JSON.stringify({ success: false, error: "Workspace not found" });
          }

          try {
            await removeBinding(binding);
            return JSON.stringify({ success: true, message: `Workspace ${args.workspaceID} removed` });
          } catch (error) {
            return JSON.stringify({ success: false, error: errorMessage(error) });
          }
        },
      }),
    },
  };
}

export type { PluginConfig } from "./types.js";

// Reuse the tested transport/lifecycle without registering the removed V1
// workspace-adaptor interface. V2 integrates at the tool/session boundary.
export async function initializeRemoteRuntime(options: Record<string, unknown>) {
  return OpencodeRemotePlugin({ experimental_workspace: { register() {} } } as unknown as PluginInput, options);
}

export async function readyRemoteBinding(workspaceID: string) {
  return getReadyBinding(workspaceID);
}
