import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
/** What a tool call needs to run. Everything that assembles, extends or connects a session is
 *  built on top, so a reference the other way — a type included — ties the two into one lump. */
const FOUNDATION = ["protocol", "store", "llm", "tool", "conversation", "permission"];
const ABOVE = ["agent", "loop", "capabilities", "mcp", "mcp-apps", "plugins", "config", "commands", "ui"];

function imports(file: string): string[] {
  const source = readFileSync(file, "utf8");
  return [...source.matchAll(/(?:from\s+|import\s*\(?\s*)["'](\.[^"']+)["']/g)].map(match => relative(root, resolve(dirname(file), match[1]!)));
}

test("the layers a tool call runs on never reach up into the layers built on them", () => {
  const violations: string[] = [];
  for (const layer of FOUNDATION) {
    for (const entry of readdirSync(join(root, layer), { recursive: true, encoding: "utf8" })) {
      if (!entry.endsWith(".ts")) continue;
      const file = join(root, layer, entry);
      for (const target of imports(file)) {
        if (ABOVE.includes(target.split("/")[0]!)) violations.push(relative(root, file) + " -> " + target);
      }
    }
  }
  assert.deepEqual(violations, []);
});
