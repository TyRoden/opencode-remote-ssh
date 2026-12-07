export type SelectionStrategy = "first_available";

export type LeaseMode = "exclusive" | "shared";

export interface SSHConfig {
  host: string;
  user: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
}

export interface HostConfig {
  name: string;
  aliases?: string[];
  ssh: SSHConfig;
  labels?: string[];
}

export interface ProviderConfig {
  strategy?: SelectionStrategy;
  labels?: string[];
  hosts: HostConfig[];
}

export interface TunnelConfig {
  localPortRange?: [number, number];
  connectTimeoutMs?: number;
  healthTimeoutMs?: number;
}

export interface DefaultsConfig {
  selectionStrategy?: SelectionStrategy;
  leaseMode?: LeaseMode;
  stubPort?: number;
}

export interface PluginConfig {
  installRoot?: string;
  stubBinaryPath?: string;
  tunnel?: TunnelConfig;
  defaults?: DefaultsConfig;
  providers?: Record<string, ProviderConfig>;
}

export interface ResolvedHost {
  provider: string;
  host: HostConfig;
  labels: string[];
  strategy: SelectionStrategy;
}

export interface LeaseRecord {
  host: string;
  workspaceID: string;
  mode: LeaseMode;
  acquiredAt: number;
}

/**
 * Per-host record of the stub binary that last connected successfully, plus the host's runtime
 * version requirements (glibc / arch). Captured only after a tunnel is verified healthy, so it is
 * grounded in a real working state. Used as a "known-good" anchor: when a later bootstrap sees the
 * remote stub still matches `stubHash`, the remote is known-working and a differing local candidate
 * must be validated on the host before it may overwrite it. Persisted in a sidecar state file, never
 * in the user's opencode.json.
 */
export interface HostStubRecord {
  /** Canonical host name (matches WorkspaceBinding.host). */
  hostKey: string;
  /** sha256 of the stub binary that was running when the tunnel was verified. */
  stubHash: string;
  /** Host glibc version string, e.g. "2.19" (best-effort; empty when it could not be probed). */
  glibc: string;
  /** Host machine architecture, e.g. "x86_64" (best-effort; empty when it could not be probed). */
  arch: string;
  /** Epoch milliseconds when the tunnel was verified healthy. */
  verifiedAt: number;
}

export interface WorkspaceBinding {
  workspaceID: string;
  provider: string;
  host: string;
  remotePort: number;
  localPort: number;
  token: string;
  leaseMode: LeaseMode;
  status: "creating" | "ready" | "failed" | "removed";
  tunnelPID?: number;
  sessionID?: string;
}

export interface WorkspaceInfo {
  id: string;
  type: string;
  name?: string;
  branch?: string | null;
  directory?: string | null;
  extra?: Record<string, unknown> | null;
  projectID?: string;
}

export interface WorkspaceTarget {
  type: "remote";
  url: string;
  headers: Record<string, string>;
}
