# Local Peers extension

This example bundles a local Peers extension for a host with an `extensionDir`.
The harness creates one runtime and one file store. Each session gets `Team` or
`Hub` according to its membership. The example registers one spawnable type, `member`.

Run `pnpm typecheck` and `pnpm build` in this directory. Copy `dist/index.js` and
`dist/manifest.json` to `<extensionDir>/peers/`. The bundle contains its dependencies.

```ts
import { createHarness } from "operon-agents";
import type { PeerNetworkHandle } from "operon-agents-peers";

const harness = createHarness({ config: { defaults: { model } }, extensionDir });
await harness.extensions.load("peers");
const network = harness.services.handle<PeerNetworkHandle>("peers");
await network.reconcile();
const lead = await harness.sessions.create();
```

Ask the lead to create a team, spawn two teammates of type `member`, have them
coordinate through `Hub` and report back. Messages default to `follow_up`. Use
`mode: "steer"` for guidance at the next step and `replyTo` for a specific question.

The extension passes `host.dataDir` to `fileStore`. Keep this directory across updates
and use persistent session storage to restore conversations after restart.
`localRuntime()` manages pending mail in the same directory. When updating the bundle,
call `await harness.extensions.reload("peers")` and then `await network.reconcile()`.

For settings, pre-arranged teams, limits and the separate Managed server setup, see the
[Peers README](../../packages/agents-peers/README.md). The
[extension guide](../../packages/agents/docs/extensions.md) covers loading and reloading.
