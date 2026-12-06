import { Plugin } from "@opencode/plugin";
import { z } from "zod";
import { initializeRemoteRuntime, readyRemoteBinding } from "./index.js";

const bindingKey = (sessionID: string) => `remote/session/${sessionID}`;
const parseLegacy = (result: string | { output: string }) => JSON.parse(typeof result === "string" ? result : result.output);
const connectionInput = z.object({
  host: z.string().optional().describe("Configured canonical host, SSH host or alias"),
  provider: z.string().optional().describe("Configured provider"),
});

export default Plugin.define({
  id: "opencode-remote-provider",
  async setup(ctx) {
    const legacy = await initializeRemoteRuntime(ctx.options);
    const tools = legacy.tool;
    const lookup = async (sessionID: string) => {
      const value = await ctx.storage.get(bindingKey(sessionID));
      if (typeof value !== "string") return;
      const binding = await readyRemoteBinding(value);
      if (!binding) throw new Error("Remote binding is unavailable; reconnect or explicitly disconnect. Local execution is blocked.");
      return binding;
    };

    async function connect(input: z.infer<typeof connectionInput>, sessionID: string) {
      const result = parseLegacy(await tools["remote-switch"].execute(input, {} as never));
      if (!result.success) throw new Error(result.error);
      await ctx.storage.set(bindingKey(sessionID), result.workspaceID);
      await ctx.session.instructions.entry.put({
        sessionID, key: "opencode-remote", value:
          `REMOTE EXECUTION ACTIVE: ${result.host}. The shell tool executes on this remote host, not locally. ` +
          "Use shell for remote reads/searches/edits. Local filesystem tools are blocked while connected. " +
          "No native V2 remote workspace adapter is registered; this is a session-bound remote tool connection.",
      });
      // Do not leak the bearer token into model history.
      return { success: true, host: result.host, provider: result.provider,
        workspaceID: result.workspaceID, remoteSessionID: result.sessionID,
        transport: "ssh-stub", routing: "session-bound-shell", url: result.url };
    }

    await ctx.tool.transform(editor => {
      editor.add({ name: "remote-switch", description: "Connect this session to a configured SSH host. Subsequent shell calls run remotely; local filesystem tools are blocked.",
        input: connectionInput, options: { codemode: { pinned: true } },
        async execute(input, context) { return { content: JSON.stringify(await connect(input, context.sessionID)) }; },
      });
      editor.add({ name: "remote-status", description: "Verify this session's remote binding and recover its SSH tunnel.",
        input: z.object({}), options: { codemode: { pinned: true } },
        async execute(_, context) {
          const binding = await lookup(context.sessionID);
          return { content: JSON.stringify(binding ? { connected: true, host: binding.host, workspaceID: binding.workspaceID,
            url: `http://127.0.0.1:${binding.localPort}` } : { connected: false }) };
        },
      });
      editor.add({ name: "remote-disconnect", description: "Unbind this session and explicitly return shell execution to local. Does not destroy shared remote workspaces.",
        input: z.object({}), options: { codemode: { pinned: true } },
        async execute(_, context) {
          await ctx.storage.remove(bindingKey(context.sessionID));
          await ctx.session.instructions.entry.remove({ sessionID: context.sessionID, key: "opencode-remote" });
          return { content: JSON.stringify({ success: true, routing: "local" }) };
        },
      });
      editor.add({ name: "remote-doctor", description: "Verify SSH bootstrap, forwarded health and remote workspace lifecycle on a configured host.",
        input: connectionInput,
        async execute(input) {
          const result = parseLegacy(await tools["remote-doctor"].execute(input, {} as never));
          if (!result.success) throw new Error(result.error);
          return { content: JSON.stringify(result) };
        },
      });
      const shell = editor.get("shell");
      if (!shell) throw new Error("V2 shell tool unavailable; refusing to enable incomplete remote routing");
      editor.update("shell", tool => {
        const local = tool.execute;
        tool.description += " When this session is remote-connected, commands execute on the remote host.";
        tool.execute = async (raw, context) => {
          const binding = await lookup(context.sessionID);
          if (!binding) return local(raw, context);
          const input = raw as { command: string; workdir?: string; background?: boolean; timeout?: number };
          if (input.background) throw new Error("Remote background execution is not supported; use foreground commands.");
          const request = () => fetch(`http://127.0.0.1:${binding.localPort}/session/${binding.sessionID}/shell`, {
            method: "POST", headers: { Authorization: `Bearer ${binding.token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ command: input.command, cwd: input.workdir }), signal: context.signal,
          });
          let response = await request();
          if (response.status === 403) {
            const headers = { Authorization: `Bearer ${binding.token}`, "Content-Type": "application/json" };
            const pendingResponse = await fetch(`http://127.0.0.1:${binding.localPort}/permission`, { headers });
            if (!pendingResponse.ok) throw new Error(`Remote permission list HTTP ${pendingResponse.status}`);
            const pending = await pendingResponse.json() as Array<{ id: string; sessionID: string; patterns: string[] }>;
            const permission = pending.find(p => p.sessionID === binding.sessionID);
            if (!permission) throw new Error("Remote requested approval but no matching permission request exists");
            await ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent,
              action: "remote.path.access", resources: permission.patterns,
              metadata: { host: binding.host, command: input.command } });
            const approved = await fetch(`http://127.0.0.1:${binding.localPort}/permission/${permission.id}/reply`, {
              method: "POST", headers, body: JSON.stringify({ reply: "once" }),
            });
            if (!approved.ok) throw new Error(`Remote approval HTTP ${approved.status}: ${await approved.text()}`);
            response = await request();
          }
          const text = await response.text();
          if (!response.ok) throw new Error(`Remote shell HTTP ${response.status}: ${text}`);
          const result = JSON.parse(text);
          return { output: { output: result.output, exitCode: result.metadata.exitCode,
            wallTimeSeconds: result.metadata.durationMs / 1000 },
            content: result.output, metadata: { ...result.metadata, remoteHost: binding.host } };
        };
      });
    });
    await ctx.tool.hook("execute.before", async event => {
      if (["read", "glob", "grep", "patch", "edit", "write", "bash", "apply_patch"].includes(event.tool)
        && await ctx.storage.get(bindingKey(event.sessionID))) {
        throw new Error(`Local ${event.tool} is blocked for a remote-bound session. Use shell, which routes to the remote host, or explicitly remote-disconnect.`);
      }
    });
  },
});
