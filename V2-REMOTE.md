# OpenCode V2 remote connection

The V2 server entrypoint is `plugin/dist/v2.js`, exported by the plugin
package. Build with `cd plugin && npm run build`, then `opencode reload`.
Existing configured plugin options remain the source of SSH hosts and keys.

V2 no longer exposes the V1 experimental workspace adaptor. This integration
therefore binds remote execution to a **local OpenCode session**, rather than
pretending V2 supports a native remote workspace target.

- `remote-switch`: resolve configured provider/host/alias, bootstrap the stub,
  recover/create tunnel and remote workspace/session, persist this local
  session's binding, and install session instructions.
- `shell`: when bound, POST commands to the remote stub. Local execution is
  never a fallback for a broken binding. Structured output retains the V2
  shell result contract. Remote path requests pass through OpenCode permission
  assertion before a one-use stub approval.
- `remote-status`: recover and verify this session's bound tunnel.
- `remote-doctor`: live connection preflight.
- `remote-disconnect`: unbind this local session, remove remote instructions,
  and restore local shell execution. It intentionally preserves the shared
  remote workspace/tunnel for reuse.

Local read/glob/grep/patch/write/edit tools are blocked while bound. Use shell
for remote file operations. Native V2 session location and filesystem tools do
not become remote. Other plugin tools are not automatically proxied, and child
sessions are not automatically bound. Connect each child explicitly if needed.
Background shell execution is rejected. The stub's foreground endpoint does
not implement V2 background jobs or remote process cancellation; aborting the
HTTP request does not guarantee stopping a remote process. The shell timeout
parameter does not yet enforce a remote process deadline. Do not use this
integration for commands requiring those guarantees.

Validation (2026-12-03, OpenCode 2.4.4):

```
cd plugin
npm test
npm run test:v2
npm run verify:remote -- --provider <configured-provider> --host <configured-alias>
```

The configured project-server lifecycle passed bootstrap, tunnel health,
workspace/session creation, path permission, shell and cleanup. The actual
session's registered `remote-switch` tool then connected successfully and its
normal `shell` tool returned the expected remote hostname, user and home
directory. This real call caught a missing V2 structured-output result, fixed
before verification was repeated successfully.

The V1 runtime and adaptor remain available in `dist/index.js` for the existing
lifecycle harness. No credentials, host addresses or key paths are embedded in
the V2 integration.
