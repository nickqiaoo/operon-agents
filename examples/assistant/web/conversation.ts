import type { Bots } from "../server/bots.ts";

export type View = Awaited<ReturnType<Bots["snapshot"]>>;
type Approval = View["approvals"][number];
type Task = View["tasks"][number];
type Respond = (id: string, answer: string, button: HTMLButtonElement) => void;

export function get<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export function icon(symbol: string) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", "#" + symbol);
  svg.setAttribute("aria-hidden", "true");
  svg.append(use);
  return svg;
}

function stamp(at: string | number) {
  const date = new Date(at);
  const today = date.toDateString() === new Date().toDateString();
  return date.toLocaleString(undefined, { dateStyle: today ? undefined : "medium", timeStyle: "short" });
}

function question(item: Approval, respond: Respond) {
  const form = el("form", "", "question");
  const questions = item.questions!;
  for (const [index, q] of questions.entries()) {
    const group = el("fieldset");
    group.append(el("legend", q.question));
    if (q.multiSelect) group.append(el("small", "Select all that apply."));
    const custom = el("input");
    custom.type = "text";
    custom.name = String(index);
    custom.placeholder = "Write your own answer";
    custom.setAttribute("aria-label", custom.placeholder);
    custom.maxLength = 16000;
    for (const option of q.options) {
      const label = el("label", "", "option");
      const choice = el("input");
      choice.type = q.multiSelect ? "checkbox" : "radio";
      choice.name = String(index);
      choice.value = option.label;
      if (!q.multiSelect) {
        choice.onchange = () => { custom.value = ""; };
        custom.addEventListener("input", () => { choice.checked = false; });
      }
      const content = el("span", option.label);
      if (option.description) content.append(el("small", option.description));
      label.append(choice, content, icon("check"));
      group.append(label);
    }
    group.append(custom);
    form.append(group);
  }
  const submit = el("button", "Submit answer", "primary");
  submit.disabled = true;
  form.append(submit);
  function values() {
    const data = new FormData(form);
    return questions.map((_, i) => data.getAll(String(i)).map(v => String(v).trim()).filter(Boolean).join(", "));
  }
  form.oninput = () => { submit.disabled = !values().every(Boolean); };
  form.onsubmit = event => {
    event.preventDefault();
    const answers = values();
    if (!answers.every(Boolean)) return;
    const reply = questions.length === 1 ? answers[0]! : questions.map((q, i) => q.question + " " + answers[i]).join("\n");
    respond(item.id, reply, submit);
  };
  return form;
}

function permission(item: Approval, name: string, respond: Respond) {
  const card = el("article", "", "approval");
  const mail = item.name === "send_mail";
  const title = mail ? name + " wants to send a demo email" : name + " requests approval";
  const head = el("h3");
  head.append(icon(mail ? "mail" : "pending"), title);
  const details = el("div", "", "details");
  details.append(el("strong", item.title.replace(/^Send demo email to /, "To  ")), el("p", item.detail));
  const actions = el("div", "", "actions");
  for (const label of ["Deny", "Allow"]) {
    const button = el("button", label, label === "Allow" ? "primary" : "");
    button.onclick = () => respond(item.id, label.toLowerCase(), button);
    actions.append(button);
  }
  card.append(head, details, actions);
  return card;
}

function messages(chat: View["chat"]) {
  const list = get("messages");
  const nodes: HTMLElement[] = [];
  let lastTime = 0;
  for (const message of chat) {
    const at = message.at ? Date.parse(message.at) : Date.now();
    if (at - lastTime > 5 * 60_000 || new Date(at).toDateString() !== new Date(lastTime).toDateString()) {
      nodes.push(el("time", stamp(at)));
    }
    lastTime = at;
    const mine = "disposition" in message;
    const bubble = el("article", message.text, mine ? "mine" : "reply");
    bubble.dataset.id = message.id;
    if (mine && message.disposition === "pending") bubble.append(el("small", "Queued"));
    nodes.push(bubble);
  }
  list.replaceChildren(...nodes);
}

const scroll = get("conversation");
const jump = get("jump");
let unread = 0;
function atBottom() {
  return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 35;
}

function read() {
  unread = 0;
  jump.hidden = true;
}

scroll.onscroll = () => { if (atBottom()) read(); };
jump.onclick = () => {
  scroll.scrollTop = scroll.scrollHeight;
  read();
  get("compose").querySelector("textarea")!.focus({ preventScroll: true });
};

export function conversation(data: View, previous: View | undefined, respond: Respond) {
  const follow = !previous || atBottom();
  const anchor = !follow && Array.from(scroll.querySelectorAll<HTMLElement>("article[data-id]"))
    .find(node => node.offsetTop + node.offsetHeight > scroll.scrollTop);
  const offset = anchor ? anchor.offsetTop - scroll.scrollTop : 0;
  get("hello").textContent = "Hi, I’m " + data.bot.name + ".";
  get("greeting").hidden = !!(data.chat.length || data.approvals.length || data.errors.length);
  if (JSON.stringify(previous?.chat) !== JSON.stringify(data.chat)) messages(data.chat);
  const approvals = get("approvals");
  for (const card of Array.from(approvals.children)) {
    if (!data.approvals.some(item => item.id === card.id)) card.remove();
  }
  // Leave existing question forms mounted when other messages arrive.
  for (const item of data.approvals) {
    if (get(item.id)) continue;
    const card = item.questions ? question(item, respond) : permission(item, data.bot.name, respond);
    card.id = item.id;
    card.tabIndex = -1;
    approvals.append(card);
  }
  get("errors").textContent = data.errors.at(-1) ?? "";
  if (!previous || follow) {
    read();
    scroll.scrollTop = scroll.scrollHeight;
  } else {
    if (anchor && !anchor.isConnected) {
      const next = Array.from(scroll.querySelectorAll<HTMLElement>("article[data-id]")).find(n => n.dataset.id === anchor.dataset.id);
      if (next) scroll.scrollTop = next.offsetTop - offset;
    }
    const seen = new Set([...previous.chat, ...previous.approvals].map(row => row.id));
    unread += [...data.chat, ...data.approvals].filter(row => !seen.has(row.id)).length;
    jump.hidden = !unread;
    jump.querySelector("span")!.textContent = unread + (unread === 1 ? " message" : " messages");
  }
}

const states = {
  waiting_user: "Waiting for you", running: "Working", queued: "Queued",
  completed: "Completed", aborted: "Stopped", error: "Failed",
};
function rank(task: Task) {
  if (task.status === "waiting_user") return 0;
  return task.status === "queued" || task.status === "running" ? 1 : 2;
}

export function tasks(data: View, open: (id: string) => void, stop: (id: string, button: HTMLButtonElement) => void) {
  const jobs = get("jobs");
  const focused = jobs.contains(document.activeElement) ? document.activeElement?.getAttribute("aria-label") : null;
  const rows = [...data.tasks].sort((a, b) => rank(a) - rank(b) || b.createdAt - a.createdAt).map(task => {
    const approval = data.approvals.find(a => a.taskId === task.taskId);
    const row = el("div", "", "job " + task.status);
    const content = approval ? el("button", "", "jump") : el("div");
    if (approval) {
      content.setAttribute("aria-label", "Open request for " + task.title);
      content.onclick = () => open(approval.id);
    }
    const state = states[task.status];
    const glyph = icon(rank(task) === 1 ? "working" : task.status === "completed" ? "check" : task.status === "aborted" ? "square" : "pending");
    const info = el("div", "", "info");
    const summary = el("span", task.summary || state);
    summary.title = summary.textContent;
    info.append(el("strong", task.title), summary, el("time", stamp(task.createdAt)));
    content.append(glyph, info);
    row.append(content);
    if (rank(task) < 2) {
      const button = el("button", "", "icon stop");
      button.setAttribute("aria-label", "Stop task " + task.title);
      button.title = "Stop task";
      button.append(icon("square"));
      button.onclick = () => stop(task.taskId, button);
      row.append(button);
    }
    return row;
  });
  jobs.replaceChildren(...(rows.length ? rows : [el("p", "No background tasks yet.")]));
  if (focused) Array.from(jobs.querySelectorAll("button")).find(b => b.getAttribute("aria-label") === focused)?.focus({ preventScroll: true });
}
