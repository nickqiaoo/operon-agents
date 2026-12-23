import { NullEnvironment } from "../tool/environment-null.ts";
import { dirname, join } from "pathe";
import type { Environment } from "../tool/environment.ts";
import { readTextFile } from "../tool/support/environment-ops.ts";

/** A deployment may cache file contents. The frame still chooses its own paths and environment. */
export type ProjectInstructions = boolean | ((environment: Environment, path: string, read: () => Promise<string>) => Promise<string>);

const AGENTS_MD_MAX_CHARS = 32 * 1024;

/** Runtime-only values used to render a profile system prompt. */
export interface SystemPromptContext {
  readonly environmentName?: string;
  readonly osKind: string;
  readonly osArch?: string;
  readonly osVersion?: string;
  readonly shell: string;
  /** Stable local calendar date for this live Session (`YYYY-MM-DD`). */
  readonly now?: string | Date;
  readonly cwd: string;
  readonly agentsMd?: string;
  readonly roleAdditional?: string;
}

/** One AGENTS.md. No `text` means it could not be read, which says nothing about whether it exists. */
export interface InstructionFile {
  readonly path: string;
  readonly text?: string;
}

/** The prompt data of a live session, with the files `agentsMd` was made from. */
export interface SessionPromptContext extends SystemPromptContext {
  readonly instructionFiles: readonly InstructionFile[];
}

export function renderInstructionFiles(files: readonly InstructionFile[]): string {
  return files.flatMap(({ path, text }) => text === undefined ? [] : [`# ${path}\n${text}`]).join("\n\n");
}

/** Format a date without adding a timezone conversion that could move it to another day. */
export function formatSystemPromptDate(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Build the environment portion of a profile prompt from the active runtime environment. */
export async function prepareSystemPromptContext(
  environment: Environment,
  now = formatSystemPromptDate(new Date()),
  cwd = environment.normpath(environment.getcwd()),
  readProjectInstructions: ProjectInstructions = true,
): Promise<SessionPromptContext> {
  const instructionFiles = readProjectInstructions && !(environment instanceof NullEnvironment)
    ? await loadInstructionFiles(environment, cwd, readProjectInstructions) : [];
  return {
    environmentName: environment.name,
    osKind: environment.osInfo.osKind,
    osArch: environment.osInfo.osArch,
    osVersion: environment.osInfo.osVersion,
    shell: `${environment.osInfo.shellName} (${environment.osInfo.shellPath})`,
    now,
    cwd,
    agentsMd: renderInstructionFiles(instructionFiles),
    instructionFiles,
  };
}

interface CacheEntry {
  readonly revision: number;
  readonly value: Promise<SessionPromptContext>;
}

/**
 * Live-Session cache for system-prompt environment data.
 *
 * Environment object identity separates independent local/remote/worktree runtimes; normalized cwd
 * separates differently rooted frames backed by the same environment. Promise values also coalesce
 * concurrent root/subagent reads. Nothing here is timed or checked every turn. What a conversation's
 * prompt was made from is kept with the session: see `system-prompt.ts`.
 */
export class SystemPromptContextCache {
  private readonly sessionDate: string;
  private readonly entries = new Map<Environment, Map<string, CacheEntry>>();

  private readonly readProjectInstructions: ProjectInstructions;

  constructor(createdAt = new Date(), readProjectInstructions: ProjectInstructions = true) {
    this.readProjectInstructions = readProjectInstructions;
    this.sessionDate = formatSystemPromptDate(createdAt);
  }

  resolve(environment: Environment, revision = 0): Promise<SessionPromptContext> {
    const cwd = environment.normpath(environment.getcwd());
    let byCwd = this.entries.get(environment);
    if (byCwd === undefined) {
      byCwd = new Map();
      this.entries.set(environment, byCwd);
    }

    const cached = byCwd.get(cwd);
    if (cached?.revision === revision) return cached.value;

    const value = prepareSystemPromptContext(environment, this.sessionDate, cwd, this.readProjectInstructions).catch((error: unknown) => {
      if (byCwd?.get(cwd)?.value === value) byCwd.delete(cwd);
      throw error;
    });
    byCwd.set(cwd, { revision, value });
    return value;
  }

  /** Release runtime references when the owning Session closes. */
  clear(): void {
    this.entries.clear();
  }

}

/** The filesystem's own answer that there is nothing to read here. Anything else is a failed read. */
const NO_FILE = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

/** Collect AGENTS.md from the user dir then filesystem root→cwd (nearest appended last). */
async function loadInstructionFiles(environment: Environment, cwd: string, reader: ProjectInstructions): Promise<InstructionFile[]> {
  const paths = agentsMdPaths(environment, cwd);
  // Reads are independent. Keep result order deterministic while avoiding a serial RPC walk on
  // remote environments.
  const files = await Promise.all(paths.map(async (path): Promise<InstructionFile | undefined> => {
    try {
      const read = async () => (await readTextFile(environment, path)).slice(0, AGENTS_MD_MAX_CHARS).trim();
      const text = await (typeof reader === "function" ? reader(environment, path, read) : read());
      return text.length > 0 ? { path, text } : undefined;
    } catch (error) {
      return NO_FILE.has((error as NodeJS.ErrnoException | undefined)?.code ?? "") ? undefined : { path };
    }
  }));
  return files.filter((file) => file !== undefined);
}

function agentsMdPaths(environment: Environment, cwd: string): string[] {
  const candidates = [join(environment.gethome(), ".agents", "AGENTS.md")];
  const dirs: string[] = [];
  let current = environment.normpath(cwd);
  for (;;) {
    dirs.unshift(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const dir of dirs) candidates.push(join(dir, "AGENTS.md"));

  const seen = new Set<string>();
  return candidates.filter((path) => {
    const key = environment.normpath(path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
