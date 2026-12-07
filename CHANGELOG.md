# Changelog

All notable changes to opencode-remote-ssh will be documented in this file.

## [Unreleased]

### Fixed

- Stub bootstrap no longer overwrites a working remote stub with an incompatible binary. When the local and remote stub hashes differ, the candidate is uploaded to a temporary path and run on the host (`-h`, which the Go flag package answers with usage before any side effect) to confirm the loader accepts it before it is moved into place. A binary built against a newer glibc or a different architecture than the host is rejected, the existing remote stub is preserved, and the error surfaces the loader output with a rebuild hint.
- `scripts/setup-host.sh` and `scripts/run-local-stub.sh` now build and reference the stub with `CGO_ENABLED=0` (static), so the deployed binary runs on hosts with older glibc instead of failing to start with "version GLIBC_x.xx not found".

### Added

- Per-host known-good stub records: after a tunnel is verified healthy, the plugin records the running stub's hash together with the host's glibc version and architecture in a sidecar state file (`~/.config/opencode/opencode-remote-hosts.json`), separate from binding state and from the user's `opencode.json`. Records are written atomically, malformed state is ignored rather than fatal, and they surface as `hostStub` in `remote-status` and `remote-doctor` output.

## [1.2.0] - 2026-12-06

### Security

- Closed an approval-pattern bypass in the remote stub: command working directories are now canonicalized (cleaned and symlink-resolved) before approval matching, so a one-shot approval for a directory can no longer be escaped with `..` segments or symlinks.
- Rejected path-traversal in remote stub workspace/session identifiers; IDs containing path separators or `..` are refused instead of writing or deleting files outside the stub state directory.
- The remote stub now creates its token, state, approval, and log files owner-only (`0600`/`0700`) instead of world-readable.
- The remote auth token is now installed atomically at `0600` (upload to a temp path, `chmod`, then move into place) instead of relying on `scp` mode preservation, so the shared secret is no longer world-readable on the remote host. Reported by @adi-IL in #2.

### Fixed

- Remote reconnect no longer hangs for hours when the remote stub is down. Tunnel establishment is now judged by the local forwarded listener being up (and the SSH child alive) rather than an end-to-end health probe, so a dead stub fails fast with a truthful error instead of scanning the entire local port range.
- `remote-switch` and `remote-doctor` no longer delete healthy, unrelated bindings when the requested host is invalid or leased; a bad request now fails before any stored binding is touched.
- Failed connections now tear down the partial tunnel and release the lease on every failure path, so the remote stub/tunnel is no longer orphaned when setup fails after bootstrap.
- Multi-binding tools (`remote-disconnect`, `remote-workspace-remove`, `remote-workspace-list`, `remote-status`) now isolate errors per binding, so one unteardownable binding no longer aborts the rest.
- Bearer tokens are redacted from all V1 tool output; the token can no longer land in model history via `remote-switch`, `remote-status`, or `remote-workspace-list`.
- `setup-host.sh` no longer reports false success when the fallback Python interpreter receives an empty stub-launch script; it now fails loudly.
- `opencode-remote-cli.sh init` no longer truncates the user's OpenCode config to an empty file while reporting success.
- Old remote stub processes are now terminated by their recorded PID (cmdline-verified) instead of a blanket `pkill`, so sibling workspaces on the same host are no longer killed.
- The plugin state file is written atomically (temp file + rename), so a crash mid-write can no longer wipe all bindings and leases.
- The remote stub now trims surrounding whitespace from its token file, so a token written with a trailing newline (e.g. via `echo`) no longer makes every request fail with 401. Reported by @adi-IL in #2.

### Changed

- `defaults.leaseMode: "shared"` is now rejected at startup with a clear error. Shared host leases are not implemented (the lease store tracks one holder per host), so this prevents a silent-corruption failure mode; `exclusive` (one workspace per host) remains the only supported mode.
- Reconciled plugin packaging entry points and corrected architecture documentation claims to match implemented behavior.

### Added

- Consolidated test entry point `npm run test:all`, plus new regression suites covering the fixes above (stub security, SSH tunnel lifecycle, binding lifecycle, V2 routing/permissions, CLI config mutation, and the setup-host launcher).

### Acknowledgments

- Thanks to @adi-IL for the detailed testing report (#2), which surfaced the stub token-handling and remote token-permission issues addressed above and prompted a full re-audit of the plugin and stub.

## [1.1.5] - 2026-09-14

### Added

- Added optional host `aliases` in provider configuration so a workspace target can resolve a host by either its canonical `name` or any configured alias.
- Added user-facing `remote-switch`, `remote-status`, `remote-disconnect`, and `remote-doctor` tools for first-launch connection, recovery, preflight validation, and cleanup.
- Added lower-level `remote-workspace-create`, `remote-workspace-list`, and `remote-workspace-remove` tools for direct workspace management.
- Added a live remote lifecycle harness, available with `npm run verify:remote -- --provider <provider> --host <host>` from `plugin/`, that exercises provider resolution, SSH bootstrap, tunneling, health checks, workspace/session creation, permission approval, shell execution, and cleanup against a configured host.

### Changed

- Clarified the README, architecture notes, and test plan to document alias-based host resolution and the current detached remote stub startup behavior.
- Documented the recommended first-launch flow and live verification harness.
- Changed remote stub install behavior to compare local and remote hashes before upload, so a matching installed binary is reused instead of overwritten.

### Fixed

- Improved `setup-host.sh` remote stub startup by launching the stub in its own session and waiting slightly longer before validation, which reduces bootstrap failures on older Linux hosts where child processes can die when the SSH parent exits.
- Fixed SSH bootstrap so stub updates upload to a remote temporary path and install with a remote move, avoiding direct overwrite failures on hosts that reject SFTP-backed writes to the live binary path.
- Fixed recovered tunnel bindings so fallback local ports are persisted and health-checked instead of retrying the stale preferred port.
- Fixed lease reuse so an existing workspace can re-resolve its own host lease by canonical name, `ssh.host`, or alias.
- Fixed stale recovered bindings so unresolved or unreachable persisted state is removed instead of blocking future connections.

## [1.1.0] - 2026-05-06

### Changed

- Standardized the public setup flow around package-based plugin registration.
- Simplified the plugin to focus on the generic provider-based workspace lifecycle.
- Updated the setup and CLI documentation to match the current supported behavior.

### Fixed

- Removed shipped hard-coded hostnames, usernames, SSH key paths, and developer-local home directory assumptions from the plugin runtime.
- Removed implicit permission auto-approval so remote path access now follows the documented explicit approval flow.
- Fixed SSH bootstrap to resolve remote home directories dynamically and verify remote health before marking workspaces ready.
- Reworked remote stub startup to support older Linux hosts by using a statically built stub and a detached Python-based startup fallback when plain `nohup` is unreliable.
- Fixed `setup-host.sh` output so it now provides exact manual recovery steps when password-assisted bootstrap cannot complete automatically.
- Fixed `opencode-remote-cli.sh` so it clearly supports package-based plugin config only, safely refuses path-based mutation, and supports host aliases where `name` differs from `ssh.host`.

### Added

- Added documented operating guidance for password-only hosts, including both `sshpass` and manual authorized-keys bootstrap paths.
- Added documented host alias usage, including mapping friendly names to real SSH hosts through configuration.
- Added a tested path for bootstrapping and connecting to older CentOS/RHEL 7 era hosts.

## [1.0.0] - 2025-05-05

### Added

- **Provider-Based Host Management**: Define collections of remote hosts organized by providers with label-based selection
- **SSH Bootstrap**: Automatically uploads and installs the Go stub to remote hosts via SCP/SSH
- **Local SSH Tunnel**: Creates SSH port forwarding so the remote appears as a local endpoint
- **Permission-First Security**: Path access is denied by default; approvals are requested through OpenCode's normal permission flow
- **Persistent Approvals**: `always` approvals persist across stub restarts for the same workspace
- **CLI Tool**: `opencode-remote-cli.sh` for easy host management and setup
- **Workspace Adaptor Registration**: Plugin registers "ssh-provider" workspace type with OpenCode
- **Idempotent Setup**: Prevents duplicate entries when running setup multiple times
- **Automatic Key Generation**: Creates dedicated SSH key per host during setup if no key exists
- **Timestamped Backups**: Config backups are automatically created with timestamps

### Components

- **Plugin** (`plugin/`): TypeScript workspace adaptor for OpenCode
- **Stub** (`stub/`): Go HTTP service installed on remote hosts
- **Setup Scripts**:
  - `setup-host.sh`: SSH-based remote setup automation
  - `opencode-remote-cli.sh`: CLI for managing hosts in OpenCode config
  - `run-local-stub.sh`: Local stub testing helper

### Configuration

- Plugin configuration via `opencode.json` under `plugin` key
- Support for multiple providers with multiple hosts each
- SSH authentication via identity file or password
- Configurable tunnel ports, timeouts, and selection strategies

### API Endpoints (Stub)

The remote stub implements OpenCode-compatible endpoints:

- `GET /global/health` - Health/version check
- `GET /global/event` - SSE event stream
- `GET/POST /experimental/workspace*` - Workspace lifecycle
- `POST/GET/DELETE /session*` - Session lifecycle
- `POST /session/{id}/shell` - Execute shell command
- `POST /session/{id}/command` - Execute structured command
- `GET/POST /permission*` - Permission requests

### Security

- Stub binds only to `127.0.0.1` (localhost only)
- All requests require bearer token authentication
- Path access denied by default
- Symlink escape attempts blocked
- Commands constrained to approved directories

### Known Limitations

- Linux-only remote hosts in v1
- Exclusive host leases (one workspace per host at a time)
- No automatic stub restart detection in plugin

## [0.0.1] - 2025-04-01

### Added

- Initial prototype with basic SSH tunnel and stub
- Workspace adaptor scaffolding
- Basic permission system
