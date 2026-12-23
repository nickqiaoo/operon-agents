import assert from "node:assert/strict";
import { mcpStdioTransport } from "../mcp/sdk-transport.ts";
import { TransportMCPServer } from "../mcp/server.ts";
import { McpToolCatalog } from "../mcp/catalog.ts";

// An independent newline JSON-RPC peer exercises the codec, not a mock of our client.
const peer = String.raw`
const rl = require('node:readline').createInterface({input:process.stdin});
const now = new Date().toISOString();
const task = { taskId:"r1", createdAt:now, lastUpdatedAt:now, ttlMs:null, pollIntervalMs:500 };
const complete = { resultType:"complete", _meta:{"io.modelcontextprotocol/serverInfo":{name:"fixture",version:"1"}} };
const cached = { ...complete, ttlMs:60000, cacheScope:"private" };
const inputSchema = {type:"object", properties:{}};
const tool = name => ({ name, inputSchema });
const inputRequests = { confirm:{method:"elicitation/create",params:{message:"OK?", requestedSchema:inputSchema}} };
const output = {content:[{type:"text",text:"done"}]};
let answered = false, cancelled = false;
function reply(method,p) {
  switch(method) {
    case "server/discover": return { ...cached, supportedVersions:["2026-07-28"],
      capabilities:{ tools:{}, prompts:{}, resources:{}, extensions:{
        "io.modelcontextprotocol/events":{}, "io.modelcontextprotocol/tasks":{} }} };
    case "tools/list": return p.cursor ? {...cached,tools:[tool("form")]} : {...cached,tools:[tool("run")],nextCursor:"page2"};
    case "tools/call":
      if (p.name === "form") return p.inputResponses?.confirm?.action === "accept" && p.requestState === "s"
        ? {...complete,...output} : {resultType:"input_required",inputRequests,requestState:"s"};
      return {...task, resultType:"task", status:"working"};
    case "tasks/get": return {...complete,...task,...(cancelled?{status:"cancelled"}:answered?
      {status:"completed",result:output}:{status:"input_required",inputRequests})};
    case "tasks/update": answered = p.inputResponses?.confirm?.action === "accept"; return complete;
    case "tasks/cancel": cancelled = true; return complete;
    case "prompts/list": return {...cached,prompts:[{name:"intro"}]};
    case "prompts/get": return {...complete,messages:[{role:"user",content:{type:"text",text:"Hello"}}]};
    case "resources/list": return {...cached,resources:[{uri:"test://a",name:"a"}]};
    case "resources/templates/list": return {...cached,resourceTemplates:[{uriTemplate:"test://{x}",name:"x"}]};
    case "resources/read": return {...cached,contents:[{uri:p.uri,text:"data"}]};
    case "events/list": return {...cached,events:[{name:"build",inputSchema,payloadSchema:inputSchema,delivery:["poll","push","webhook"]}]};
    case "events/subscribe": return {...complete,id:"hook",refreshBefore:null,cursor:null};
    case "events/unsubscribe": return complete;
    case "events/poll": return {...complete,cursor:"c1",nextPollMs:30000,events:[
      {name:p.name,eventId:"e1",timestamp:now,data:{ok:true}}]};
    default: throw Error("Unexpected "+method);
  }
}
rl.on('line', line => {
  const {id,method,params} = JSON.parse(line);
  if (id === undefined) return;
  if (method === "events/stream") {
    const notify = (method,params) => console.log(JSON.stringify({jsonrpc:"2.0",method,params:{
      ...params,_meta:{"io.modelcontextprotocol/subscriptionId":id}
    }}));
    notify("notifications/events/active",{heartbeatMs:15000});
    notify("notifications/events/event",{name:params.name,eventId:"p1",timestamp:now,data:{ok:true},cursor:"p1"});
    return;
  }
  const response = {jsonrpc:"2.0",id};
  try {response.result = reply(method,params||{})}
  catch (e) {response.error={code:-32601,message:e.message}}
  console.log(JSON.stringify(response));
});
`;
const transport = mcpStdioTransport({ name: "modern", command: process.execPath, args: ["-e", peer], webhook: { url: "https://receiver.example/mcp" }, toolTimeoutMs: 3000 });
const server = new TransportMCPServer({ name: "modern", transport, startupTimeoutMs: 5000 });
const timer = setTimeout(() => { throw new Error("MCP fixture timed out"); }, 12000);
try {
  await server.connect();
  const client = server.clientView!;
  assert.equal(client.protocolVersion, "2026-07-28");
  const tools = await server.listTools();
  assert.deepEqual(tools.map(t => t.name), ["run", "form"]);
  assert.equal(await server.listTools(), tools);
  assert.equal((await client.prompts!.list())[0]?.name, "intro");
  assert.equal((await client.prompts!.get("intro")).messages.length, 1);
  assert.equal((await client.resources!.list())[0]?.name, "a");
  assert.equal((await client.resources!.templates())[0]?.name, "x");
  assert.equal((await client.resources!.read("test://a")).contents[0]?.text, "data");
  const answers = { confirm: { action: "accept", content: {} } };
  const form = await client.tools.call("form", {});
  assert.equal(form.type, "input_required");
  assert.equal((await client.tools.call("form", {}, { requestState: form.requestState, inputResponses: answers })).type, "complete");
  const run = await client.tools.call("run", {});
  assert.equal(run.type, "task");
  const tasks = client.tasks!;
  const id = run.task.taskId;
  assert.equal((await tasks.get(id)).status, "input_required");
  await tasks.update(id, answers);
  assert.equal((await tasks.get(id)).result?.content[0]?.type, "text");
  await tasks.cancel(id);
  assert.equal((await tasks.get(id)).status, "cancelled");
  const events = client.events!;
  assert.equal((await events.list())[0]?.name, "build");
  const subscription = await events.subscribe({ name: "build", delivery: "poll" });
  try {
    const item = await subscription[Symbol.asyncIterator]().next();
    assert.equal(item.value.eventId, "e1");
    assert.deepEqual(item.value.data, { ok: true });
  } finally { await subscription.cancel(); }
  const push = await events.subscribe({ name: "build", delivery: "push" });
  try {
    const item = await push[Symbol.asyncIterator]().next();
    assert.equal(item.value.eventId, "p1");
    assert.equal(item.value.cursor, "p1");
  } finally { await push.cancel(); }
  const hook = await events.subscribe({ name: "build", delivery: "webhook" });
  try {
    const receive = events.webhookHandler!();
    const invalid = new Request("https://receiver.example/mcp", { method: "POST", body: "{}" });
    assert((await receive(invalid)).status >= 400);
  } finally { await hook.cancel(); }
} finally { clearTimeout(timer); await server.close(); }

let reads = 0;
const catalog = new McpToolCatalog(async () => {
  reads++;
  return { tools: [{ name: "a", inputSchema: { type: "object" } }], ttlMs: 5000 };
}, true);
const first = catalog.list();
assert.equal(first, catalog.list());
catalog.changed();
catalog.changed();
assert.equal(await first, await catalog.list());
assert.equal(reads, 2);
catalog.reset();
const stale = catalog.list();
catalog.reset();
await assert.rejects(stale, /connection changed/);
console.log("✓ MCP modern discovery, pagination, cache, resources, prompts, inputs, tasks and events");
