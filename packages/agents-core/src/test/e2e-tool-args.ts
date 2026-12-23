/** Arguments a model got slightly wrong are repaired against the schema, and only then. */
import assert from "node:assert/strict";
import { z } from "zod";
import { parseToolArgs } from "../tool/support/repair-args.ts";

let passed = 0;
function check(label: string, run: () => void): void {
  run();
  passed += 1;
  console.log(`✅ ${label}`);
}

const schema = z.object({
  path: z.string(),
  limit: z.number().int().positive().optional(),
  ratio: z.number().optional(),
  all: z.boolean().optional(),
  mode: z.enum(["a", "b"]).optional(),
  tags: z.array(z.string()).optional(),
  lines: z.array(z.number()).optional(),
  nested: z.object({ n: z.number(), note: z.string().optional() }).optional(),
  edits: z.array(z.object({ at: z.number() })).optional(),
  cleared: z.string().nullable().optional(),
});
const parse = (rest: Record<string, unknown>) => parseToolArgs(schema, { path: "p", ...rest });

check("valid arguments pass through untouched", () => {
  const args = { limit: 3, tags: ["1"], cleared: null };
  assert.deepEqual(parse(args), { path: "p", ...args });
  assert.deepEqual(parseToolArgs(z.object({ v: z.union([z.string(), z.number()]) }), { v: "80" }), { v: "80" });
});
check("null for an optional field means it was left out", () => {
  assert.deepEqual(parse({ limit: null, mode: null, tags: null, nested: { n: 1, note: null } }), { path: "p", nested: { n: 1 } });
});
check("numbers and booleans in quotes", () => {
  assert.deepEqual(parse({ limit: " 80 ", ratio: "-0.5", all: "false" }), { path: "p", limit: 80, ratio: -0.5, all: false });
  assert.equal(parseToolArgs(schema, { path: 404 }).path, "404");
});
check("one value where a list was asked for", () => {
  assert.deepEqual(parse({ tags: "x", lines: "7", edits: { at: "3" } }), { path: "p", tags: ["x"], lines: [7], edits: [{ at: 3 }] });
});
check("a list or object sent as JSON text", () => {
  assert.deepEqual(parse({ tags: '["x","y"]', nested: '{"n":"2"}' }), { path: "p", tags: ["x", "y"], nested: { n: 2 } });
});
check("the raw arguments are not modified", () => {
  const raw = Object.freeze({ path: "p", nested: Object.freeze({ n: "1", note: null }) });
  assert.deepEqual(parseToolArgs(schema, raw).nested, { n: 1 });
  assert.deepEqual(raw, { path: "p", nested: { n: "1", note: null } });
});
check("what stays wrong is reported as it was sent", () => {
  const reason = (args: unknown): string => {
    try { parseToolArgs(schema, args); } catch (error) { return String(error); }
    return assert.fail("accepted");
  };
  assert.match(reason({ path: null }), /received null/);
  assert.match(reason({}), /received undefined/);
  assert.match(reason({ path: "p", limit: "80 lines" }), /received string/);
  assert.match(reason({ path: "p", limit: "-1" }), /received string/);
  assert.match(reason({ path: "p", mode: "c" }), /mode/);
  assert.match(reason("text"), /received string/);
});
console.log(`\nALL PASS: ${passed}/${passed}`);
