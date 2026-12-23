import { unwatchFile, watchFile } from "node:fs";
import { readFile } from "node:fs/promises";

export async function readSettingsFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Cannot read settings at ${path}`, { cause: error });
  }
}

/**
 * Watch explicit paths, including missing files and parents. Node's stat watcher follows
 * replacements without keeping a handle on a stale inode. Only read after a quiet second
 * (including deletes), so an editor's unlink/rename doesn't publish an empty layer.
 */
export function watchSettingsFiles(
  paths: Iterable<string>,
  changed: (path: string, contents: string | undefined) => void,
  failed: (path: string, error: unknown) => void,
): () => void {
  const cleanups: (() => void)[] = [];
  for (const path of paths) {
    let timer: NodeJS.Timeout | undefined;
    function schedule() {
      clearTimeout(timer);
      const pending = timer = setTimeout(async () => {
        try {
          const contents = await readSettingsFile(path);
          if (timer === pending) changed(path, contents);
        } catch (error) {
          if (timer === pending) failed(path, error);
        }
      }, 1000).unref();
    }
    watchFile(path, { persistent: false, interval: 500 }, schedule);
    schedule(); // Reconcile edits between the initial import and watcher registration.
    cleanups.push(() => {
      unwatchFile(path, schedule);
      clearTimeout(timer);
      timer = undefined;
    });
  }
  return () => { for (const cleanup of cleanups) cleanup(); };
}
