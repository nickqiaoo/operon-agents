import { createHash, randomBytes } from "node:crypto";
import { OPERON_HOME_DIRNAME } from "../home.ts";
import type { Environment } from "./environment.ts";
import { isWithinDirectory } from "./policies/path-access.ts";

/** Only stable identities may be used to reopen a file. A default PlainSandbox
 * id or an environment display name cannot identify a remote filesystem. */
export function outputEnvironmentId(environment: Environment): string | undefined {
  try {
    const id = environment.fileSystemId ?? environment.sandbox.id;
    if (!id || id === "plain") return undefined;
    const target = [environment.name, id, environment.gethome(), environment.getcwd()];
    return createHash("sha256").update(JSON.stringify(target)).digest("hex");
  } catch {
    return undefined;
  }
}

/** `<dir>/bash-<random>.log`; undefined = nowhere safe to put durable background output. */
function backgroundLogPath(environment: Environment): string | undefined {
  const dir = backgroundLogDir(environment);
  // Compose with '/' — both posix hosts and win32 Git-bash shells accept it.
  return dir === undefined ? undefined : `${dir}/bash-${randomBytes(12).toString("hex")}.log`;
}

/** Where to keep a tool's output that is too long for the conversation; undefined = nowhere safe. */
export function toolOutputPath(environment: Environment): string | undefined {
  const dir = backgroundLogDir(environment);
  return dir === undefined ? undefined : `${dir}/result-${randomBytes(12).toString("hex")}.txt`;
}

/** Allocate a durable log; files.write also creates missing parent directories. */
export async function prepareBackgroundLog(environment: Environment): Promise<string> {
  const logPath = backgroundLogPath(environment);
  if (logPath === undefined) {
    throw new Error("Background execution requires a durable output log, but this environment has no safe task-log directory.");
  }
  await environment.files.write(logPath, '');
  return logPath;
}

/**
 * Where task logs go: `<home>/.operon/tasks`, unless that would land inside the workspace.
 *
 * The rule being enforced is "framework bookkeeping must not appear in the user's project",
 * and the test for that is containment in the WORK DIRECTORY — not `home !== cwd`, which gets
 * it wrong in both directions. Every sandbox backend returns the same path for both (E2B
 * `/home/user`, Cloudflare `/workspace`), so a home-only rule silently drops task logs into
 * the very tree the agent is editing, where Glob/Grep surface them and git offers to commit
 * them. Conversely `cwd=/workspace/proj` with `home=/workspace` is perfectly fine, and a
 * `home !== cwd` test would needlessly relocate it.
 *
 * The fallback is `/tmp`: still on the environment (so `Read` reaches it, sandbox included),
 * outside the workspace, and alive for as long as the environment is. On win32 there is no
 * equivalent worth guessing at, and a Windows home is never the workspace in practice, so it
 * keeps the home path.
 */
function backgroundLogDir(environment: Environment): string | undefined {
  let home: string;
  try {
    home = environment.gethome();
  } catch {
    return undefined;
  }
  if (home.length === 0) return undefined;
  const candidate = `${home.replaceAll("\\", "/").replace(/\/+$/, "")}/${OPERON_HOME_DIRNAME}/tasks`;
  let cwd: string;
  try {
    cwd = environment.getcwd();
  } catch {
    return candidate;
  }
  const pathClass = environment.pathClass();
  if (cwd.length === 0 || !isWithinDirectory(candidate, cwd.replaceAll("\\", "/"), pathClass)) return candidate;
  return pathClass === "win32" ? candidate : `/tmp/${OPERON_HOME_DIRNAME}/tasks`;
}
