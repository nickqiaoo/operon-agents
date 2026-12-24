import type { Account } from "./data.ts";
import { Threads } from "./threads.ts";

// The Managed creation key returns the same session after a lost receipt.
// Only product rows identify the user. Session metadata is user-supplied.
export async function recover(account: Account) {
  const missing = await account.rows<{ id: string; name: string }>("SELECT id,name FROM projects WHERE user_id=$1 AND main_id IS NULL");
  for (const row of missing) await account.bindMain(row.id, row.name);
  for (const p of await account.list()) {
    const threads = new Threads(account, p.id);
    if (p.status === "archiving") {
      await threads.archive();
    } else if (p.status === "active") {
      for (const thread of await threads.list()) {
        if (!thread.first_message_id) await threads.launch(p, thread);
      }
    }
  }
}
