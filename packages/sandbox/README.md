# operon-sandbox

Host-side sandbox lifecycle for [operon-agents](https://github.com/nickqiaoo/operon-agents): create,
snapshot, pause and destroy a vendor sandbox, and hand the framework an `Environment` driven by the
vendor SDK directly — native per-command timeouts, incremental output, and a real kill.

Supported vendors: **E2B** and **Cloudflare**.

```ts
import { Sandbox } from "e2b";
import { createHarness } from "operon-agents";
import { E2BWorkspace } from "operon-sandbox";

// The host owns the sandbox lifecycle; the framework only ever sees an Environment.
const workspace = await E2BWorkspace.open({ sandbox: Sandbox, template: "node20" });

const harness = createHarness({
  config: { defaults: { model } },
  // Every session's tools now run inside the sandbox. For a sandbox per session, hand each one
  // its own instead: `harness.sessions.create({ bindings: { environment } })`, or `resolveBindings`.
  infrastructure: () => ({ environment: workspace.environment }),
});

// … run sessions …

await harness.close();
await workspace.snapshot();     // snapshot / pause / kill stays with you
await workspace.kill();
```

Reconnect to an existing sandbox later by passing the saved state back in:

```ts
const state = workspace.state();                          // { sandboxId }
const again = await E2BWorkspace.open({ sandbox: Sandbox }, state);
```

Vendor SDKs are optional peer dependencies — install `e2b` or `@cloudflare/sandbox` for the ones you
actually use.

Nothing else about the agent changes: sessions, events, permissions and tools are identical to a
local run. That is the point of the `Environment` seam — where a command executes is an adapter choice,
not a mode the engine knows about.

The lifecycle deliberately stays with the host rather than the framework, because only the host
knows whether a sandbox should be snapshotted for later, paused to stop billing, or destroyed.

See [`examples/managed-agents`](https://github.com/nickqiaoo/operon-agents/tree/main/examples/managed-agents)
for a full server that swaps a sandbox in behind an HTTP control plane.

## Command output

Specify `outputFile` on `environment.commands.start` to redirect the child
process's stdout and stderr directly into a file in its own environment.
Use `stderrFile` to keep stderr separate. The wrapper records the exit status
in `<outputFile>.exit` when its exit trap runs. No SDK append API is needed.

```ts
const handle = await environment.commands.start(command, {
  outputFile: logPath,
  retainOutput: false,
  onStdout: chunk => render(chunk),
})
await handle.stopOutput?.() // stop watching and keep wait/kill connected
const result = await handle.wait()
```

A caller that requests neither live output nor retained text creates no
reader. A live observer reads up to 64 KiB at a time, carrying incomplete
UTF-8 characters across reads. E2B can wake the reader on file notifications.
Cloudflare runs a separate bounded read on demand. Both use a POSIX shell,
`tail`, `head` and `base64`. A missing utility fails a bounded read instead
of downloading the full log. SSH uses SFTP offset reads. The last read
drains output written between the most recent notification and exit. If
that read fails, `wait()` preserves the exit status and sets `outputIncomplete`.
The caller can inspect the original file without rerunning the command.

E2B uses the same `runAs` account for files and commands. A command and its
reader stay bound to the original client. SSH connections created by
`SshEnvironment.create` derive their identity from the host, port and user.
Provide a stable `fileSystemId` for `SshEnvironment.fromConnection` and
Cloudflare routes to reopen logs after restarting the host. Reuse that
identity only while it refers to the same filesystem.

RunCode saves structured events in the session store. No program output is
uploaded to a sandbox filesystem by the host.

## License

MIT
