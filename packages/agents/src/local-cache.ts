import { stat } from "node:fs/promises";
import { LocalEnvironment, SkillRegistry, resolveSkillRoots, type SkillRoot } from "operon-agents-core";

async function revision(path: string): Promise<string> {
  const info = await stat(path, { bigint: true });
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
}

/** One entry per path, including in-flight reads. Missing files are never cached. */
export class LocalInstructions {
  private readonly files = new Map<string, { revision: string; text: Promise<string> }>();

  async read(path: string, read: () => Promise<string>): Promise<string> {
    const version = await revision(path);
    const cached = this.files.get(path);
    // Reinserting keeps the map in order of use, so the first key is the one to drop.
    this.files.delete(path);
    if (cached?.revision === version) {
      this.files.set(path, cached);
      return cached.text;
    }
    if (this.files.size >= 256) this.files.delete(this.files.keys().next().value!);
    const text = read();
    this.files.set(path, { revision: version, text });
    try { return await text; }
    catch (error) {
      if (this.files.get(path)?.text === text) this.files.delete(path);
      throw error;
    }
  }
}

interface Scan {
  registry: SkillRegistry;
  versions: Map<string, string>;
  checkedAt: number;
}

/** Cache immutable scans. An edited skill publishes a new registry for the next session. */
export class LocalSkills {
  private readonly scans = new Map<string, Promise<Scan>>();
  private readonly loading = new Map<string, Promise<SkillRegistry>>();

  get(directory: string, pluginRoots: readonly SkillRoot[]): Promise<SkillRegistry> {
    const key = JSON.stringify([directory, pluginRoots]);
    const pending = this.loading.get(key);
    if (pending) return pending;
    const load = this.resolve(directory, pluginRoots).finally(() => this.loading.delete(key));
    this.loading.set(key, load);
    return load;
  }

  private async resolve(directory: string, pluginRoots: readonly SkillRoot[]): Promise<SkillRegistry> {
    const environment = new LocalEnvironment(directory);
    const roots = await resolveSkillRoots(environment, {
      projectDir: directory, explicitRoots: pluginRoots, includeDefaults: true,
    });
    const key = JSON.stringify(roots);
    const previous = this.scans.get(key);
    if (previous) {
      this.scans.delete(key);
      this.scans.set(key, previous);
      const cached = await previous;
      // Amortize large trees across bursts of opens. Tiny registries keep immediate
      // edit visibility. Neither path holds a watcher or timer per directory.
      if (cached.versions.size > 32 && performance.now() - cached.checkedAt < 100) return cached.registry;
      if (await this.valid(cached)) {
        cached.checkedAt = performance.now();
        return cached.registry;
      }
      const concurrent = this.scans.get(key);
      if (concurrent && concurrent !== previous) return (await concurrent).registry;
    }
    const scan = this.scan(environment, roots);
    if (this.scans.size >= 32) this.scans.delete(this.scans.keys().next().value!);
    this.scans.set(key, scan);
    try { return (await scan).registry; }
    catch (error) {
      if (this.scans.get(key) === scan) this.scans.delete(key);
      throw error;
    }
  }

  private async valid(scan: Scan): Promise<boolean> {
    const entries = [...scan.versions];
    for (let start = 0; start < entries.length; start += 32) {
      const checked = await Promise.all(entries.slice(start, start + 32).map(async ([path, version]) =>
        (await revision(path).catch(() => undefined)) === version));
      if (checked.includes(false)) return false;
    }
    return true;
  }

  private async scan(environment: LocalEnvironment, roots: readonly SkillRoot[]): Promise<Scan> {
    const registry = new SkillRegistry();
    const versions = new Map<string, string>();
    const reads: Promise<void>[] = [];
    await registry.loadRoots(environment, roots, path => {
      reads.push(revision(path).catch(() => "").then(version => { versions.set(path, version); }));
    });
    await Promise.all(reads);
    return { registry, versions, checkedAt: performance.now() };
  }
}
