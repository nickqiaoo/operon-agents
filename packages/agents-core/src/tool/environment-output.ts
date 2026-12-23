import { StringDecoder } from "node:string_decoder";
import type { CommandHandle, EnvironmentFiles, WatchHandle } from "./environment.ts";
import { shellQuote } from "./environment-commands.ts";

export function wrapForTaskLog(command: string, output: string, stderr?: string): string {
  const marker = shellQuote(`${output}.exit`);
  // Clear stale markers in the same shell. Never recursively remove a directory
  // with a marker's name, and never write through a dangling symlink.
  const clear = `if [ -e ${marker} ] || [ -L ${marker} ]; then rm -f -- ${marker} || exit 1; fi`;
  const trap = shellQuote(`printf '%s' "$?" > ${marker}`);
  const redirects = stderr ? `2> ${shellQuote(stderr)}` : "2>&1";
  return `${clear}; trap ${trap} EXIT; ( ${command}\n) > ${shellQuote(output)} ${redirects}`;
}

export async function prepareFileCommand(files: EnvironmentFiles, command: string, output: string, stderr?: string): Promise<string> {
  // File paths are relative to the environment, even if the command changes cwd.
  const log = await files.write(output, "");
  const errors = stderr ? await files.write(stderr, "") : undefined;
  return wrapForTaskLog(command, log.path, errors?.path);
}

const WINDOW = 64 * 1024;

/** Each reader owns a byte position. Watch notifications only wake the reader,
 * so duplicate, coalesced and late notifications never duplicate output. */
function followFile(files: EnvironmentFiles, path: string, onChunk: (data: string) => void) {
  const decoder = new StringDecoder("utf8");
  let offset = 0;
  let stopped = false;
  let finishing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wakeScheduled = false;
  let watcher: WatchHandle | undefined;
  let pending: Promise<void> | undefined;
  let dirty = false;

  const drain = async () => {
    while (!stopped) {
      dirty = false;
      const bytes = await files.read(path, { range: { offset, length: WINDOW, bounded: true } });
      if (stopped) return;
      offset += bytes.length;
      const text = decoder.write(bytes);
      if (text) onChunk(text);
      if (!dirty && bytes.length < WINDOW) return;
    }
  };
  const schedule = (delay: number) => {
    if (stopped || finishing) return;
    if (pending) { dirty = true; return; }
    if (wakeScheduled) return;
    wakeScheduled = delay <= 25;
    clearTimeout(timer);
    timer = setTimeout(() => {
      wakeScheduled = false;
      pending = drain().catch(() => {
        // A transient read failure leaves the offset unchanged. Retry on the next wake-up.
      }).finally(() => {
        pending = undefined;
        schedule(dirty ? 25 : watcher ? 5000 : 1000);
      });
    }, delay);
    timer.unref?.();
  };
  const subscribe = async () => {
    const wake = () => schedule(25);
    if (files.watchOutputFile) return files.watchOutputFile(path, wake);
    if (!files.watchDir) return;
    const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    const parent = slash < 0 ? "." : path.slice(0, slash) || "/";
    const name = path.slice(slash + 1);
    return files.watchDir(parent, event => {
      if (event.name === name || event.name === path) wake();
    }, { onExit: () => { watcher = undefined; schedule(1000); } });
  };
  // Obtaining the command handle (especially kill and wait) never depends on a watch RPC.
  void subscribe().then(async subscription => {
    if (stopped || finishing) await subscription?.stop();
    else watcher = subscription;
  }).catch(() => { /* The range reader also works without filesystem notifications. */ });
  schedule(0);
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    await watcher?.stop().catch(() => {});
  };
  return {
    stop,
    async finish() {
      if (stopped) return;
      finishing = true;
      clearTimeout(timer);
      await pending;
      await drain();
      const tail = decoder.end();
      if (!stopped && tail) onChunk(tail);
    },
  };
}

/** The command owns the file, the subscriber owns only a read cursor. Detach
 * disconnects this observer while keeping wait/kill on the original handle. */
export function attachFileOutput(
  handle: CommandHandle,
  files: EnvironmentFiles,
  path: string,
  onChunk?: (data: string) => void,
  retainOutput = true,
): CommandHandle {
  if (!onChunk && !retainOutput) return handle;
  let stdout = "";
  const follow = followFile(files, path, data => {
    if (retainOutput) stdout += data;
    onChunk?.(data);
  });
  const result = (async () => {
    try {
      const done = await handle.wait();
      try {
        await follow.finish();
        return { ...done, stdout };
      } catch {
        // The process has already exited. A failed preview must not report a
        // failed command and prompt the model to repeat its side effects.
        return { ...done, stdout, outputIncomplete: true };
      }
    } finally {
      await follow.stop();
    }
  })();
  void result.catch(() => {});
  return {
    pid: handle.pid,
    get stdout() { return stdout; },
    get stderr() { return handle.stderr; },
    get exitCode() { return handle.exitCode; },
    wait: () => result,
    kill: () => handle.kill(),
    sendStdin: data => handle.sendStdin(data),
    closeStdin: () => handle.closeStdin(),
    stopOutput: follow.stop,
    disconnect: async () => { await follow.stop(); await handle.disconnect(); },
  };
}
