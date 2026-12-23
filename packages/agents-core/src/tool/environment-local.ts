import type { Command, CommandStartOptions, CommandHandle } from './environment.ts';
import { LocalPty, type NodePtyModule } from './environment-pty.ts';
import type { EnvironmentPty } from './environment.ts';
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, watch, type Dirent, type Stats } from "node:fs";
import {
  rm, statfs,
  chmod as fsChmod,
  lstat as fsLstat,
  mkdir as fsMkdir,
  open as fsOpen,
  opendir,
  readFile,
  readlink as fsReadlink,
  realpath as fsRealpath,
  rename as fsRename,
  stat as fsStat,
  unlink as fsUnlink,
  writeFile,
} from "node:fs/promises";
import { arch, homedir, release, hostname, cpus, totalmem, freemem } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import {
  type DirEntry,
  type OsInfo,
  type ByteRange,
  type Environment,
  type FileInfo,
  type FileKind,
  type OsKind,
} from "./environment.ts";
import { Readable } from 'node:stream';
import { EnvironmentFilesAdapter, toBuffer } from './environment-files.ts';
import { PlainSandbox } from './environment-sandbox.ts';
import type { FileData, EntryInfo, FilesystemEvent, WatchOptions, WatchHandle, EnvironmentFiles, EnvironmentSandbox } from './environment.ts';
import { BaseEnvironment, type SpawnedProcess } from "./environment-base.ts";

function fileKindFromStats(s: Stats): FileKind {
  if (s.isFile()) return "file";
  if (s.isDirectory()) return "dir";
  if (s.isSymbolicLink()) return "symlink";
  return "other";
}

/** Dirent exposes the same predicates as Stats, so the readdir type needs no extra syscall. */
function fileKindFromDirent(entry: Dirent): FileKind {
  if (entry.isFile()) return "file";
  if (entry.isDirectory()) return "dir";
  if (entry.isSymbolicLink()) return "symlink";
  return "other";
}

function isExistsError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  return (error as { code?: unknown })["code"] === "EEXIST";
}

/**
 * Write `payload` so a reader sees the old file or the new one, never a half-written one:
 * write a sibling temp file, then rename it over the target. This is what makes EVERY local
 * write all-or-nothing; remote backends write straight to the target instead, because there
 * the same staging costs round trips on every write (see Environment.writeBytes).
 *
 * Three details are load-bearing, all of them things a plain `writeFile` gets for free
 * and a rename does not:
 *
 * - A symlink is written THROUGH, not replaced. `renameSync` onto a symlink would clobber
 *   the link itself and leave the real file untouched — the opposite of what every editor,
 *   and `writeFileSync`, does.
 * - The target's mode is copied onto the temp file first. The new inode would otherwise be
 *   born with the process umask, silently dropping the executable bit off a script.
 * - A sibling temp, never `/tmp`: `rename(2)` is only atomic within one filesystem, and a
 *   cross-device rename fails outright rather than degrading quietly.
 *
 * On failure the temp file is removed and the write falls back to the direct one — a torn
 * file is the lesser evil against no write at all, and it is what happened before this
 * function existed.
 */
async function writeFileAtomic(target: string, payload: Buffer): Promise<void> {
  let realTarget = target;
  try {
    const link = await fsReadlink(target);
    realTarget = isAbsolute(link) ? link : resolve(dirname(target), link);
  } catch {
    // ENOENT (no such file) or EINVAL (not a symlink) — the target is its own real path.
  }

  let mode: number | undefined;
  try {
    mode = (await fsStat(realTarget)).mode;
  } catch {
    // New file: let the umask decide, exactly as writeFile would.
  }

  const temp = `${realTarget}.tmp.${String(process.pid)}.${String(Date.now())}`;
  try {
    await writeFile(temp, payload, { flush: true });
    if (mode !== undefined) await fsChmod(temp, mode);
    await fsRename(temp, realTarget);
  } catch {
    try {
      await fsUnlink(temp);
    } catch {
      /* never created, or already gone */
    }
    await writeFile(realTarget, payload, { flush: true });
  }
}

function detectWindowsGitBash(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const roots: string[] = [];
  if (env["GIT_INSTALL_ROOT"]) roots.push(env["GIT_INSTALL_ROOT"]);
  for (const base of [env["ProgramFiles"], env["ProgramFiles(x86)"], env["LOCALAPPDATA"]]) {
    if (base) roots.push(join(base, "Git"));
  }
  roots.push("C:\\Program Files\\Git", "C:\\Program Files (x86)\\Git");
  for (const root of roots) {
    for (const rel of [join("bin", "bash.exe"), join("usr", "bin", "bash.exe")]) {
      const candidate = join(root, rel);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

export function detectOsInfo(env: NodeJS.ProcessEnv = process.env): OsInfo {
  const platform = process.platform;
  const osKind: OsKind = platform === "win32" ? "Windows" : platform === "darwin" ? "Darwin" : "Linux";
  const shellPath =
    osKind === "Windows"
      ? (detectWindowsGitBash(env) ?? env["COMSPEC"] ?? "cmd.exe")
      : (env["SHELL"] ?? "/bin/bash");
  return {
    osKind,
    osArch: arch(),
    osVersion: release(),
    shellName: basename(shellPath).replace(/\.exe$/i, ""),
    shellPath,
  };
}

export class LocalEnvironment extends BaseEnvironment {
  readonly name = "local";
  readonly osInfo: OsInfo = detectOsInfo();
  private cwd: string;
  override readonly pty: EnvironmentPty | undefined = undefined;
  private readonly ptyModule?: NodePtyModule;
  private readonly extraDirs: readonly string[];

  constructor(cwdOrOptions: string | { cwd?: string; additionalDirs?: readonly string[]; pty?: NodePtyModule } = process.cwd()) {
    super();
    if (typeof cwdOrOptions === "string") {
      this.cwd = cwdOrOptions;
      this.extraDirs = [];
    } else {
      this.ptyModule = cwdOrOptions.pty;
      if (this.ptyModule) this.pty = new LocalPty(this.ptyModule, this.osInfo.shellPath, () => this.getcwd());
      this.cwd = cwdOrOptions.cwd ?? process.cwd();
      this.extraDirs = cwdOrOptions.additionalDirs ?? [];
    }
  }

  override readonly files: EnvironmentFiles = new LocalFiles(this);
  override readonly sandbox: EnvironmentSandbox = new LocalSandbox(this);

  pathClass(): "posix" | "win32" {
    return process.platform === "win32" ? "win32" : "posix";
  }

  normpath(path: string): string {
    return normalize(path);
  }

  gethome(): string {
    return homedir();
  }

  getcwd(): string {
    return this.cwd;
  }

  // Session-granted extra roots survive a re-root (a worktree environment keeps its grants).
  withCwd(cwd: string): Environment {
    const clone = new LocalEnvironment({ cwd: this.abs(cwd), additionalDirs: this.extraDirs, pty: this.ptyModule });
    clone.processTable = this.processTable;
    clone.outputFiles = this.outputFiles;
    return clone;
  }

  override additionalDirs(): readonly string[] {
    return this.extraDirs;
  }

  abs(path: string): string {
    return isAbsolute(path) ? path : resolve(this.cwd, path);
  }

  async fileInfo(path: string, options?: { followSymlinks?: boolean }): Promise<FileInfo> {
    const follow = options?.followSymlinks ?? true;
    const s = follow ? await fsStat(this.abs(path)) : await fsLstat(this.abs(path));
    // mtimeMs 0 (some FAT-family filesystems) means "no usable mtime" — surface
    // that as undefined instead of a sentinel.
    return {
      kind: fileKindFromStats(s),
      size: s.size,
      ...(s.mtimeMs === 0 ? {} : { mtimeMs: s.mtimeMs }),
    };
  }

  /** opendir already carries the dirent type — no stat per entry (lstat semantics). */
  async listDir(path: string): Promise<readonly DirEntry[]> {
    const entries: DirEntry[] = [];
    const dir = await opendir(this.abs(path));
    for await (const entry of dir) entries.push({ name: entry.name, kind: fileKindFromDirent(entry) });
    return entries;
  }

  async readBytes(path: string, range?: ByteRange): Promise<Buffer> {
    if (range === undefined) return await readFile(this.abs(path));
    // A REAL windowed read. Slicing a whole-file read would satisfy the signature while
    // moving the entire file — which a header sniff or a log follower would then pay on
    // every call, however large the file has grown.
    const offset = range.offset ?? 0;
    const handle = await fsOpen(this.abs(path), "r");
    try {
      const length = range.length ?? Math.max(0, (await handle.stat()).size - offset);
      if (length === 0) return Buffer.alloc(0);
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, offset);
      return buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  async writeBytes(path: string, data: Buffer): Promise<void> {
    await writeFileAtomic(this.abs(path), data);
  }

  async mkdir(path: string, options?: { parents?: boolean; existOk?: boolean }): Promise<void> {
    try {
      await fsMkdir(this.abs(path), { recursive: options?.parents ?? false });
    } catch (error) {
      // Recursive mkdir never throws EEXIST for an already-existing dir, so EEXIST here
      // means either the non-recursive path hit an existing entry or the entry is a FILE.
      // existOk only forgives an existing directory — a file at the path is still an error.
      if (isExistsError(error) && (options?.existOk ?? false)) {
        const info = await this.fileInfo(path).catch(() => undefined);
        if (info?.kind === "dir") return;
      }
      throw error;
    }
  }

  override async realpath(path: string): Promise<string> {
    return await fsRealpath(this.abs(path));
  }

  protected override async startCommand(command: Command, options: CommandStartOptions): Promise<CommandHandle> {
    // Native cwd preserves argv literally and avoids a second shell (including on Windows).
    if (options.cwd !== undefined) {
      const sibling = this.withCwd(options.cwd) as LocalEnvironment;
      return sibling.startCommand(command, {
        ...options,
        cwd: undefined,
        outputFile: options.outputFile ? this.abs(options.outputFile) : undefined,
        stderrFile: options.stderrFile ? this.abs(options.stderrFile) : undefined,
      });
    }
    return super.startCommand(command, options);
  }

  protected override spawn(argv: readonly string[], env?: Record<string, string>): Promise<SpawnedProcess> {
    const [command, ...rest] = argv;
    if (command === undefined) return Promise.reject(new Error("spawn requires at least one argument"));
    // POSIX: the command leads its own process group (setsid), so a stop can signal the whole
    // tree — the shell AND what it started. It also leaves the command without a controlling
    // terminal, so `sudo`/`ssh` fail fast instead of reading the host's keyboard. Windows has no
    // process groups to target; there the direct child is all we can signal.
    const group = process.platform !== "win32";
    // Cross-environment contract: `env` is a set of OVERRIDES layered over the ambient
    // environment, not a replacement — so PATH/proxy/etc. are preserved.
    const child = spawn(command, rest, {
      cwd: this.cwd,
      env: env ? { ...(process.env as Record<string, string>), ...env } : (process.env as Record<string, string>),
      stdio: ["pipe", "pipe", "pipe"],
      detached: group,
    });
    return Promise.resolve(new LocalProcess(child, group));
  }
}

class LocalProcess implements SpawnedProcess {
  private readonly child: ChildProcess;
  /** The child leads a process group whose id is its pid (see LocalEnvironment.spawn). */
  private readonly group: boolean;
  constructor(child: ChildProcess, group: boolean) {
    this.child = child;
    this.group = group;
  }

  get pid(): number | undefined { return this.child.pid; }

  get stdin() {
    return this.child.stdin!;
  }
  get stdout() {
    return this.child.stdout!;
  }
  get stderr() {
    return this.child.stderr!;
  }
  get exitCode(): number | null {
    return this.child.exitCode;
  }

  wait(): Promise<number> {
    return new Promise((resolve, reject) => {
      if (this.child.exitCode !== null) {
        resolve(this.child.exitCode);
        return;
      }
      this.child.once("exit", (code) => resolve(code ?? 0));
      this.child.once("error", reject);
    });
  }

  async kill(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
    const pid = this.child.pid;
    if (this.group && pid !== undefined) {
      try {
        // Negative pid = the whole group. It still reaches the children after the shell that
        // led the group has exited, which is exactly the SIGKILL-after-SIGTERM case.
        process.kill(-pid, signal);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return; // nothing left in the group
      }
    }
    this.child.kill(signal);
  }

}

class LocalFiles extends EnvironmentFilesAdapter {
  private local: LocalEnvironment;
  constructor(local: LocalEnvironment) { super(local); this.local = local; }
  override async write(path: string, data: FileData) {
    const target = this.local.abs(path);
    await fsMkdir(dirname(target), { recursive: true });
    await writeFileAtomic(target, await toBuffer(data));
    return { path: target, name: basename(target) };
  }
  override async makeDir(path: string): Promise<boolean> {
    return await fsMkdir(this.local.abs(path), { recursive: true }) !== undefined;
  }
  override async getInfo(path: string, options?: { followSymlinks?: boolean }): Promise<EntryInfo> {
    const target = this.local.abs(path);
    const stat = options?.followSymlinks === false ? await fsLstat(target) : await fsStat(target);
    return { path: target, name: basename(target), kind: fileKindFromStats(stat), size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode,
      ...(stat.isSymbolicLink() ? { symlinkTarget: await fsReadlink(target) } : {}) };
  }
  override async readStream(path: string): Promise<ReadableStream<Uint8Array>> {
    const file = await fsOpen(this.local.abs(path), 'r');
    return Readable.toWeb(file.createReadStream({ autoClose: true })) as ReadableStream<Uint8Array>;
  }
  override async rename(oldPath: string, newPath: string): Promise<EntryInfo> {
    await fsRename(this.local.abs(oldPath), this.local.abs(newPath)); return this.getInfo(newPath, { followSymlinks: false });
  }
  override async remove(path: string): Promise<void> { await rm(this.local.abs(path), { recursive: true, force: true }); }
  async watchOutputFile(path: string, onChange: () => void): Promise<WatchHandle> {
    const watcher = watch(this.local.abs(path), onChange);
    watcher.on('error', () => { watcher.close(); });
    return { stop: async () => { watcher.close(); } };
  }
  async watchDir(path: string, onEvent: (event: FilesystemEvent) => void, options?: WatchOptions): Promise<WatchHandle> {
    const target = this.local.abs(path);
    const watcher = watch(target, { recursive: options?.recursive }, (event, name) => {
      if (name === null) return;
      const relative = String(name);
      if (event === 'change') onEvent({ name: relative, type: 'write' });
      else void fsLstat(join(target, relative)).then(() => onEvent({ name: relative, type: 'create' }), () => onEvent({ name: relative, type: 'remove' }));
    });
    watcher.on('error', error => { watcher.close(); options?.onExit?.(error); });
    return { stop: async () => { watcher.close(); } };
  }
}
class LocalSandbox extends PlainSandbox {
  private local: LocalEnvironment;
  constructor(local: LocalEnvironment) { super(hostname()); this.local = local; }
  override async getHost(port: number) { return `localhost:${port}`; }
  override async getUrl(port: number) { return `http://localhost:${port}`; }
  override async getInfo() { return { id: this.id, state: 'running' as const, cpuCount: cpus().length, memoryMB: totalmem() / 1048576 }; }
  override async getMetrics() {
    const disk = await statfs(this.local.getcwd());
    const cpu = cpus(); const total = cpu.reduce((n, c) => n + Object.values(c.times).reduce((a,b) => a+b, 0), 0);
    return { timestamp: new Date(), cpuCount: cpu.length, cpuUsedPct: total === 0 ? 0 : 100 * (1 - cpu.reduce((n,c) => n+c.times.idle, 0)/total), memUsed: totalmem()-freemem(), memTotal: totalmem(), diskUsed: (disk.blocks-disk.bfree)*disk.bsize, diskTotal: disk.blocks*disk.bsize };
  }
}
