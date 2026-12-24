type Account = { id: string; account: string; status: "connected" | "reconnect" | "disconnected" };
type Home = { accounts: Account[]; chats: { id: string; title: string }[]; mailOrigin: string };
type Chat = {
  messages: { role: "user" | "assistant"; text: string }[];
  approval?: { id: string; account: string; to: string; subject: string; body: string };
  busy: boolean;
  error?: string;
};

function get<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

const narrow = matchMedia("(max-width: 760px)");
const compose = get<HTMLFormElement>("compose");
const message = compose.querySelector("textarea")!;
const send = compose.querySelector("button")!;
const conversation = get("scroll");
let token = sessionStorage.getItem("token") ?? "";
let chat = sessionStorage.getItem("chat") ?? "";
let home: Home;
let view: Chat | undefined;
let poll: number | undefined;
let posting = false;

function notice(text = "") {
  get("notice").hidden = !text;
  get("notice").textContent = text;
}

async function act(task: () => Promise<void>) {
  notice();
  try { await task(); }
  catch (error) { notice(error instanceof Error ? error.message : "Please try again."); }
}

function signOut() {
  sessionStorage.removeItem("token");
  sessionStorage.removeItem("chat");
  location.reload();
}

async function api<T>(path: string, body?: object): Promise<T> {
  const response = await fetch("/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 401 && sessionStorage.getItem("token")) signOut();
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Please try again.");
  return data;
}

function sidebar(open: boolean) {
  const drawer = open && narrow.matches;
  get("sidebar").hidden = !open && narrow.matches;
  get("shade").hidden = !drawer;
  document.querySelector("main")!.inert = drawer;
  get("open-sidebar").setAttribute("aria-expanded", String(drawer));
  if (drawer) get("close-sidebar").focus();
}

get("open-sidebar").onclick = () => sidebar(true);
get("close-sidebar").onclick = get("shade").onclick = () => sidebar(false);
narrow.onchange = () => sidebar(false);
document.onkeydown = event => {
  if (event.key === "Escape") {
    notice();
    sidebar(false);
  }
};

function connect(id?: string) {
  void act(async () => {
    const { url } = await api<{ url: string }>("connect", { id });
    location.assign(url);
  });
}

function accountRow(account: Account) {
  const connected = account.status === "connected";
  const row = document.createElement("section");
  const info = document.createElement("div");
  const name = document.createElement("strong");
  name.textContent = account.account;
  const status = document.createElement("span");
  status.textContent = { connected: "Connected", reconnect: "Needs authorization", disconnected: "Disconnected" }[account.status];
  status.className = account.status;
  info.append(name, status);
  const button = document.createElement("button");
  button.textContent = connected ? "Disconnect" : "Reconnect";
  button.setAttribute("aria-label", button.textContent + " " + account.account);
  if (connected) button.className = "connected-action";
  button.onclick = () => {
    if (!connected) return connect(account.id);
    void act(async () => {
      await api("disconnect", { id: account.id });
      await refreshHome();
      render();
    });
  };
  row.append(info, button);
  return row;
}

async function refreshHome() {
  home = await api<Home>("home");
  get<HTMLAnchorElement>("sent").href = home.mailOrigin + "/";
  get("accounts").replaceChildren(...home.accounts.map(accountRow));
  get("chats").replaceChildren(...home.chats.map(({ id, title }) => {
    const button = document.createElement("button");
    button.textContent = title;
    button.dataset.id = id;
    button.onclick = () => act(() => openChat(id));
    return button;
  }));
  markChat();
}

function markChat() {
  for (const item of get("chats").querySelectorAll("button")) {
    item.setAttribute("aria-current", item.dataset.id === chat ? "page" : "false");
  }
}

function updateComposer() {
  message.style.height = "auto";
  message.style.height = message.scrollHeight + "px";
  const blocked = posting || (!!chat && !view) || !!view?.busy || !!view?.approval;
  send.disabled = blocked || !message.value.trim();
  get<HTMLButtonElement>("search-mail").disabled = blocked;
  get<HTMLButtonElement>("reply-mail").disabled = blocked;
  get<HTMLButtonElement>("allow").disabled = get<HTMLButtonElement>("deny").disabled = posting;
}

function render() {
  const connected = home.accounts.some(a => a.status === "connected");
  const items = view?.messages ?? [];
  const waiting = view?.approval;
  const empty = !items.length && !waiting && !view?.busy && !view?.error;
  get("welcome").hidden = !empty || (!!chat && !view);
  get("greeting").textContent = connected ? "What’s in your inbox?" : "Bring your mail together";
  get("intro").hidden = get("first").hidden = connected;
  get("search-mail").hidden = !connected;
  compose.hidden = !chat && !connected;
  get("status").textContent = waiting ? "Waiting for approval" : view?.busy ? "Working…" : "Ready";
  get("messages").replaceChildren(...items.map(item => {
    const bubble = document.createElement("p");
    bubble.className = item.role;
    bubble.textContent = item.text;
    return bubble;
  }));
  get("approval").hidden = !waiting;
  if (waiting) {
    get("from").textContent = waiting.account;
    get("to").textContent = waiting.to;
    get("subject").textContent = waiting.subject;
    get("body").textContent = waiting.body;
  }
  get("error").textContent = view?.error ?? "";
  const last = items.at(-1);
  const question = items.findLast(m => m.role === "user")?.text ?? "";
  get("reply-mail").hidden = !!(waiting || view?.busy || view?.error)
    || !home.accounts.some(a => a.account === "work@example.test" && a.status === "connected")
    || last?.role !== "assistant" || !/search|搜/i.test(question) || !/work@example\.test\n.+ · /.test(last.text);
  updateComposer();
}

async function refresh(id: string, jump = false) {
  const next = await api<Chat>("chats/" + id);
  if (chat !== id) return;
  const nearEnd = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 80;
  view = next;
  render();
  if (jump || nearEnd) conversation.scrollTop = conversation.scrollHeight;
  if (next.busy && !next.approval) {
    poll = window.setTimeout(() => act(() => refresh(id)), 450);
  } else {
    await refreshHome();
  }
}

async function openChat(id: string) {
  clearTimeout(poll);
  sidebar(false);
  chat = id;
  sessionStorage.setItem("chat", id);
  markChat();
  message.value = "";
  view = undefined;
  render();
  if (id) await refresh(id, true);
}

async function newChat() {
  if (!home.accounts.some(a => a.status === "connected")) {
    sidebar(true);
    throw new Error("Connect an account first.");
  }
  const { id } = await api<{ id: string }>("chats", {});
  await openChat(id);
}

function post(path: "message" | "respond", body: object) {
  if (posting) return;
  posting = true;
  updateComposer();
  void act(async () => {
    try {
      if (!chat) await newChat();
      const id = chat;
      await api("chats/" + id + "/" + path, body);
      if (chat !== id) return;
      if (path === "message") message.value = "";
      await refresh(id, true);
    } finally {
      posting = false;
      updateComposer();
    }
  });
}

message.oninput = updateComposer;
message.onkeydown = event => {
  if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229 && !event.shiftKey) {
    event.preventDefault();
    if (!send.disabled) compose.requestSubmit();
  }
};
compose.onsubmit = event => {
  event.preventDefault();
  if (!send.disabled) post("message", { text: message.value.trim() });
};
for (const id of ["search-mail", "reply-mail"]) {
  get(id).onclick = () => post("message", { text: get(id).textContent });
}
get("deny").onclick = () => post("respond", { id: view?.approval?.id, result: "deny" });
get("allow").onclick = () => post("respond", { id: view?.approval?.id, result: "allow" });
get("connect").onclick = get("first").onclick = () => connect();
get("new-chat").onclick = () => act(newChat);
get("logout").onclick = signOut;

async function start() {
  await refreshHome();
  sessionStorage.setItem("token", token);
  get<HTMLInputElement>("token").value = "";
  get("login").hidden = true;
  get("home").hidden = false;
  await openChat(home.chats.some(c => c.id === chat) ? chat : home.chats[0]?.id ?? "");
  const error = new URLSearchParams(location.search).get("error");
  if (error) {
    notice(error);
    history.replaceState(null, "", "/");
  }
}

get("auth").onsubmit = event => {
  event.preventDefault();
  token = get<HTMLInputElement>("token").value.trim();
  void act(start);
};
sidebar(false);
if (token) void act(start);
