import { conversation, get, icon, tasks } from "./conversation.ts";
import type { View } from "./conversation.ts";

type Choice = { name: string; id: string };
const auth = get<HTMLFormElement>("auth");
const create = get<HTMLDialogElement>("create");
const newBot = get<HTMLFormElement>("new-bot");
const compose = get<HTMLFormElement>("compose");
const message = compose.querySelector("textarea")!;
const send = get<HTMLButtonElement>("send");
const timing = compose.querySelector("select")!;
const narrow = matchMedia("(max-width: 900px)");
const sidebar = get("sidebar");
const panel = get("panel");
let token = sessionStorage.getItem("token");
let bot = "";
let active: AbortController | undefined;
let page: View | undefined;
let working = false;
let sending = false;

function notice(message = "") {
  const element = get(create.open ? "form-error" : "notice");
  element.hidden = !message;
  element.textContent = message;
}

async function act(task: () => Promise<unknown>, button?: HTMLButtonElement) {
  if (button?.disabled) return;
  if (button) button.disabled = true;
  notice();
  try { await task(); }
  catch (error) { notice(error instanceof Error ? error.message : "Please try again."); }
  finally { if (button) button.disabled = false; }
}

async function request<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/bots" + path, {
    signal, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && active) signOut();
    throw new Error(data.error ?? "Please retry.");
  }
  return data;
}

const post = (path: string, body = {}) => request("/" + bot + "/" + path, body);
function signOut() {
  active?.abort();
  sessionStorage.removeItem("token");
  sessionStorage.removeItem("bot");
  location.reload();
}

function panes(chats: boolean, details: boolean) {
  sidebar.hidden = !chats;
  panel.hidden = !details;
  get("toggle-chats").setAttribute("aria-expanded", String(chats));
  get("toggle-chats").hidden = chats && !narrow.matches;
  get("profile").setAttribute("aria-expanded", String(details));
  get("shade").hidden = !chats || !narrow.matches;
  get("chat").inert = narrow.matches && (chats || details);
}

function toggleChats() {
  panes(sidebar.hidden, !narrow.matches && !panel.hidden);
  get(sidebar.hidden ? "toggle-chats" : "close-chats").focus();
}

function togglePanel() {
  panes(!narrow.matches && !sidebar.hidden, panel.hidden);
  get(panel.hidden ? "profile" : "close-panel").focus();
}

get("toggle-chats").onclick = get("close-chats").onclick = get("shade").onclick = toggleChats;
get("profile").onclick = get("close-panel").onclick = togglePanel;
narrow.onchange = () => panes(!narrow.matches, !panel.hidden);
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || create.open || get("home").hidden) return;
  if (!panel.hidden) togglePanel();
  else if (!sidebar.hidden) toggleChats();
});

function openRequest(id: string) {
  if (narrow.matches) togglePanel();
  const card = get(id);
  card.focus({ preventScroll: true });
  card.scrollIntoView({ block: "center" });
}

function status(value: string) {
  for (const field of [get("status"), get("panel-status")]) {
    field.textContent = value;
    field.dataset.status = value;
  }
}

function updateComposer() {
  const stop = working && !message.value.trim();
  const label = stop ? "Stop turn" : "Send";
  send.setAttribute("aria-label", label);
  send.title = stop ? "Stop the main turn. Background tasks keep running." : label;
  send.querySelector("use")!.setAttribute("href", stop ? "#square" : "#arrow");
  send.disabled = sending || (!stop && !message.value.trim());
  timing.hidden = !working;
  if (!working) timing.value = "steer";
  message.style.height = "auto";
  message.style.height = message.scrollHeight + "px";
}

message.oninput = updateComposer;
message.onkeydown = event => {
  if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229 && !event.shiftKey) {
    event.preventDefault();
    if (message.value.trim()) compose.requestSubmit();
  }
};

compose.onsubmit = e => {
  e.preventDefault();
  if (send.disabled) return;
  const text = message.value;
  const target = bot;
  sending = true;
  updateComposer();
  void act(async () => {
    try {
      if (!text.trim()) await post("stop");
      else {
        await post("message", { text, mode: timing.value, key: crypto.randomUUID() });
        if (bot === target && message.value === text) {
          message.value = "";
          timing.value = "steer";
        }
      }
    } finally {
      sending = false;
      updateComposer();
    }
  });
};

get("example").onclick = () => {
  if (message.value.trim()) return message.focus();
  message.value = get("example").textContent!;
  updateComposer();
  compose.requestSubmit();
};

function render(data: View) {
  working = data.status === "running" || data.status === "rescheduling";
  const busy = working || data.tasks.some(t => t.status === "queued" || t.status === "running");
  status(data.stopped ? "Stopped" : data.approvals.length ? "Waiting for you" : busy ? "Working" : "Connected");
  get("role").textContent = data.bot.role;
  updateComposer();
  conversation(data, page, (target, answer, button) => {
    void act(() => post("respond", { target, answer, key: crypto.randomUUID() }), button);
  });
  if (JSON.stringify(page?.tasks) !== JSON.stringify(data.tasks) || JSON.stringify(page?.approvals) !== JSON.stringify(data.approvals)) {
    tasks(data, openRequest, (id, button) => void act(() => post("tasks/" + id + "/stop"), button));
  }
  page = data;
}

// Subscribe first, then read the latest state on each invalidation or reconnect.
async function live(id: string, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      const response = await fetch("/api/bots/" + id + "/stream", { signal, headers: { authorization: "Bearer " + token } });
      if (signal.aborted) return;
      if (response.status === 401) { signOut(); return; }
      if (response.status === 404) { await list(); return; }
      if (!response.ok) throw new Error();
      const reader = response.body!.getReader();
      try {
        while (!signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done || signal.aborted) break;
          if (new TextDecoder().decode(chunk.value).trim() === ": keepalive") continue;
          const data = await request<View>("/" + id, undefined, signal);
          if (signal.aborted) return;
          render(data);
        }
      } finally { await reader.cancel(); }
    } catch {
      if (signal.aborted) return;
    }
    status("Reconnecting");
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
}

function openBot(choice: Choice) {
  active?.abort();
  active = new AbortController();
  bot = choice.id;
  sessionStorage.setItem("bot", bot);
  page = undefined;
  working = false;
  compose.reset();
  for (const id of ["messages", "approvals", "errors", "jobs", "role"]) get(id).replaceChildren();
  for (const id of ["name", "full-name"]) get(id).textContent = choice.name;
  get("greeting").hidden = get("jump").hidden = true;
  for (const item of get("bots").querySelectorAll("button")) item.setAttribute("aria-current", String(item.value === bot));
  panes(!narrow.matches && !sidebar.hidden, false);
  status("Reconnecting");
  updateComposer();
  notice();
  if (!narrow.matches) message.focus();
  void live(bot, active.signal);
}

function add() {
  newBot.reset();
  create.showModal();
  notice();
}

async function list(selected = sessionStorage.getItem("bot")) {
  const choices = await request<Choice[]>("");
  sessionStorage.setItem("token", token!);
  get("bots").replaceChildren(...choices.map(choice => {
    const button = document.createElement("button");
    const name = document.createElement("span");
    name.textContent = choice.name;
    const avatar = icon("avatar");
    avatar.classList.add("portrait");
    button.append(avatar, name);
    button.value = choice.id;
    button.onclick = () => {
      if (choice.id !== bot) openBot(choice);
      else if (narrow.matches) toggleChats();
    };
    return button;
  }));
  get("login").hidden = true;
  get("home").hidden = false;
  panes(!narrow.matches, false);
  const target = choices.find(b => b.id === selected) ?? choices[0];
  if (target) openBot(target);
  else add();
}

auth.onsubmit = event => {
  event.preventDefault();
  token = String(new FormData(auth).get("token")).trim();
  void act(() => list(), auth.querySelector("button")!);
};
newBot.onsubmit = event => {
  event.preventDefault();
  void act(async () => {
    const result = await request<{ id: string }>("", Object.fromEntries(new FormData(newBot)));
    await list(result.id);
    create.close();
  }, newBot.querySelector<HTMLButtonElement>(".primary")!);
};
get("cancel").onclick = () => create.close();
create.onclose = () => { if (!bot && !get("bots").children.length) signOut(); };
get("add").onclick = add;
get("logout").onclick = signOut;
if (token) void act(() => list());
