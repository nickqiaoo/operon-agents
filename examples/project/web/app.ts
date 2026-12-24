import type { Project } from "../server/data.ts";
import type { Overview } from "../server/overview.ts";
import type { Thread } from "./view.ts";
import { el, escape, icon, overview, paint, progress, refreshTimes, running, transcript } from "./view.ts";

for (const node of document.querySelectorAll<HTMLElement>("[data-icon]")) {
  node.innerHTML = icon(node.dataset.icon as Parameters<typeof icon>[0]);
  if (node.ariaLabel) node.title = node.ariaLabel;
}

const login = el("#login");
const workspace = el("#workspace");
const sidebar = el("#sidebar");
const panel = el("#panel");
const menu = el<HTMLDetailsElement>("#menu");
const dialog = el<HTMLDialogElement>("dialog");
const notice = el("#notice");
const drawer = matchMedia("(max-width: 1080px)");
const overlay = matchMedia("(max-width: 800px)");
let token = sessionStorage.getItem("project-token") || "";
let projects: Project[] = [];
let demo = false;
let live: AbortController | undefined;
let projectId = "";
let threadId = "";
let snapshot: Overview | undefined;
let action = "";
let returnFocus: HTMLElement | undefined;

function failure(error: unknown) {
  if (error instanceof DOMException && error.name === "AbortError") return;
  const text = error instanceof Error ? error.message : "Please try again.";
  if (dialog.open) el("#form-error").textContent = text;
  else {
    notice.textContent = text;
    notice.hidden = false;
    setTimeout(() => { if (notice.textContent === text) notice.hidden = true; }, 6_000);
  }
}

async function request<T>(path = "", data?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/projects" + path, {
    signal, method: data ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: data ? JSON.stringify(data) : undefined,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Unable to open project");
  return result;
}

function send(data: object) {
  return request<{ thread_id?: string }>("/" + projectId, data);
}

const drafts = new Map<string, string>();

class Conversation {
  private readonly input: HTMLTextAreaElement;
  private readonly form: HTMLFormElement;
  private readonly mode: HTMLSelectElement;
  private readonly button: HTMLButtonElement;
  private readonly scroll: HTMLElement;
  private readonly history: HTMLElement;
  private key = "";
  private working = false;
  private pending = false;
  private html = "";

  constructor(private readonly root: HTMLElement, label: string) {
    root.append(el<HTMLTemplateElement>("#chat").content.cloneNode(true));
    this.form = root.querySelector("form")!;
    this.mode = root.querySelector("select")!;
    this.button = root.querySelector("button")!;
    this.input = root.querySelector("textarea")!;
    this.scroll = root.querySelector(".scroll")!;
    this.history = root.querySelector(".transcript")!;
    this.input.ariaLabel = label;
    this.input.placeholder = root.id === "main-chat" ? "Ask a question or start a task…" : "Message this thread…";
    this.input.oninput = () => {
      if (this.input.value) drafts.set(this.key, this.input.value);
      else drafts.delete(this.key);
      this.controls();
    };
    this.input.onkeydown = event => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        if (this.input.value.trim()) this.form.requestSubmit();
      }
    };
    this.form.onsubmit = event => {
      event.preventDefault();
      void this.submit().catch(failure);
    };
  }

  private controls() {
    const hasText = !!this.input.value.trim();
    const stop = !hasText && this.working;
    this.button.disabled = this.pending || (!hasText && !stop);
    this.button.ariaLabel = this.button.title = stop ? "Stop turn" : "Send";
    this.button.innerHTML = icon(stop ? "stop" : "enter");
    this.mode.hidden = !this.working;
    if (!this.working) this.mode.value = "steer";
    this.input.style.height = "auto";
    this.input.style.height = this.input.scrollHeight + "px";
  }

  async submit(suggestion?: string) {
    if (this.pending) return;
    const key = this.key;
    const value = suggestion ?? this.input.value;
    const text = value.trim();
    if (!text && !this.working) return;
    const thread = key === projectId ? null : key;
    const requestId = crypto.randomUUID();
    this.pending = true;
    this.controls();
    try {
      if (text) {
        await send({ action: "chat", thread, text, key: requestId, mode: this.mode.value });
        if (!suggestion && drafts.get(key) === value) {
          drafts.delete(key);
          if (this.key === key) {
            this.input.value = "";
            this.mode.value = "steer";
          }
        }
      } else await send({ action: "stop", thread, key: requestId });
      if (this.key === key) this.scroll.scrollTop = this.scroll.scrollHeight;
    } finally {
      this.pending = false;
      this.controls();
    }
  }

  render(data: Overview, thread?: Thread) {
    const key = thread?.id ?? data.project.id;
    const changed = this.key !== key;
    const follow = changed || this.scroll.scrollHeight - this.scroll.scrollTop - this.scroll.clientHeight < 36;
    const top = this.scroll.scrollTop;
    if (changed) {
      this.key = key;
      this.input.value = drafts.get(key) ?? "";
      this.mode.value = "steer";
    }
    const active = data.project.status === "active";
    this.form.hidden = !active || !!thread && !thread.firstMessageId;
    this.root.querySelector<HTMLElement>(".locked")!.hidden = active;
    this.working = running((thread ?? data.main).status);
    this.controls();
    const html = transcript(data, thread, demo);
    if (html !== this.html) {
      paint(this.history, html);
      this.html = html;
    }
    this.scroll.scrollTop = follow ? this.scroll.scrollHeight : top;
  }
}

const main = new Conversation(el("#main-chat"), "Project message");
const detail = new Conversation(el("#thread-chat"), "Thread message");

function layout() {
  const showDrawer = drawer.matches && !sidebar.hidden;
  const showOverlay = overlay.matches && !panel.hidden;
  el("#shade").hidden = !showDrawer;
  el("main").inert = showDrawer || showOverlay;
  panel.inert = showDrawer;
  el("main [data-click=sidebar]").hidden = !sidebar.hidden;
  el("#toggle").setAttribute("aria-expanded", String(!panel.hidden));
}

function resetLayout() {
  sidebar.hidden = drawer.matches;
  panel.hidden = !projectId || (overlay.matches && !threadId);
  layout();
}
drawer.onchange = resetLayout;
overlay.onchange = resetLayout;

function showPanel(id = "") {
  if (!threadId && id) returnFocus = document.activeElement as HTMLElement;
  threadId = id;
  panel.hidden = false;
  layout();
  if (snapshot) renderPanel(snapshot);
  el(id ? "[data-click=back]" : "[data-click=close]").focus();
}

function closePanel() {
  panel.hidden = true;
  threadId = "";
  layout();
  el("#toggle").focus();
}

function renderPanel(data: Overview) {
  const thread = data.threads.find(t => t.id === threadId);
  el("#overview").hidden = !!thread;
  el("#detail").hidden = !thread;
  el("[data-click=start]").hidden = data.project.status !== "active";
  overview(data.threads);
  if (thread) {
    const { label, symbol } = progress(thread);
    el(".thread-name h2").textContent = thread.title;
    const status = el(".thread-name small");
    status.textContent = label;
    status.className = symbol;
    detail.render(data, thread);
  }
}

function projectList() {
  const group = (title: string, items: Project[]) => items.length ? `<h2>${title}</h2>` + items.map(p =>
    `<button data-click="select" data-id="${escape(p.id)}" class="${p.status}" aria-current="${p.id === projectId}">
       <span class="mark">${icon(p.status === "active" ? "project" : "archive")}</span>
       <span class="title">${escape(p.name)}</span>
     </button>`).join("") : "";
  paint(el("#projects"), group("Projects", projects.filter(p => p.status === "active")) +
    group("Archived", projects.filter(p => p.status !== "active")));
}

function render(data: Overview) {
  const p = data.project;
  if (snapshot?.project.status !== p.status) {
    projects = projects.map(item => item.id === p.id ? p : item);
    projectList();
    el("[data-click=archive]").hidden = p.status !== "active";
  }
  snapshot = data;
  menu.hidden = false;
  el("#main-chat").hidden = false;
  main.render(data);
  renderPanel(data);
}

async function subscribe(id: string, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      const response = await fetch("/api/projects/" + id + "/live", {
        signal, headers: { Authorization: "Bearer " + token },
      });
      if (!response.ok) throw new Error("Subscription failed");
      const reader = response.body!.getReader();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done || signal.aborted) break;
          if (new TextDecoder().decode(chunk.value).trim() === ": heartbeat") continue;
          const data = await request<Overview>("/" + id, undefined, signal);
          if (signal.aborted) return;
          el("#connection").textContent = "";
          render(data);
        }
      } finally { await reader.cancel(); }
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof TypeError)) failure(error);
    }
    if (!signal.aborted) {
      el("#connection").textContent = "Reconnecting…";
      await new Promise(resolve => setTimeout(resolve, 1_000));
    }
  }
}

function select(project?: Project) {
  live?.abort();
  live = new AbortController();
  snapshot = undefined;
  projectId = project?.id ?? "";
  sessionStorage.setItem("project-id", projectId);
  threadId = "";
  if (drawer.matches) sidebar.hidden = true;
  panel.hidden = !project || overlay.matches;
  menu.open = false;
  el("#main-chat").hidden = true;
  el("#detail").hidden = true;
  el("#overview").hidden = false;
  el("#start").hidden = !!project;
  el("#name").textContent = project?.name || "Projects";
  el("#toggle").hidden = !project;
  menu.hidden = true;
  el("#connection").textContent = "";
  el("#overview .scroll").scrollTop = 0;
  for (const section of document.querySelectorAll<HTMLDetailsElement>("#groups details")) section.open = true;
  overview([]);
  projectList();
  layout();
  if (project) void subscribe(project.id, live.signal);
  else modal("new");
}

async function load(current = sessionStorage.getItem("project-id")) {
  const result = await request<{ projects: Project[]; demo: boolean; userId: string }>();
  projects = result.projects;
  demo = result.demo;
  sessionStorage.setItem("project-token", token);
  login.hidden = true;
  workspace.hidden = false;
  const name = result.userId[0]!.toUpperCase() + result.userId.slice(1);
  el("#account").textContent = name;
  el("#avatar").textContent = name[0]!;
  el("#welcome").textContent = "Welcome back, " + name + ".";
  sidebar.hidden = drawer.matches;
  select(projects.find(p => p.id === current) ?? projects[0]);
}

function modal(kind: string) {
  action = kind;
  let title = "New project";
  let confirm = "Create project";
  let fields = "";
  if (kind === "new") {
    fields = `<label>Name<span class="name-input"><span class="mark">${icon("project")}</span>
      <input name="name" required maxlength="100" placeholder="API performance"></span></label>
      <label>Goal <small>(optional)</small><textarea name="goal" maxlength="8000" placeholder="What should this project achieve?"></textarea></label>
      <label>Rules <small>(optional)</small><textarea name="rules" maxlength="8000" placeholder="How should the team work?"></textarea></label>`;
  } else if (kind === "start") {
    title = "New thread";
    confirm = "Start thread";
    fields = `<label>Title<input name="title" required maxlength="160"></label>
      <label>Task<textarea name="prompt" required maxlength="32000"></textarea></label>`;
  } else if (kind === "brief") {
    title = "Goal and rules";
    confirm = "Done";
    fields = `<div><h3>Goal</h3><p>${escape(snapshot!.project.goal || "No goal specified.")}</p></div>
      <div><h3>Rules</h3><p>${escape(snapshot!.project.rules || "No rules specified.")}</p></div>`;
  } else {
    title = "Archive project?";
    confirm = "Archive";
    fields = "<p>This stops all work and discards pending assignments. You can still read the conversations.</p>";
  }
  el("#fields").innerHTML = fields;
  el("#modal-title").textContent = title;
  el("#confirm").textContent = confirm;
  el("#form-error").textContent = "";
  el("dialog footer [data-click=cancel]").hidden = kind === "brief";
  dialog.showModal();
  dialog.querySelector<HTMLElement>("input,textarea")?.focus();
}

async function click(button: HTMLButtonElement) {
  const { click: op, id } = button.dataset;
  menu.open = false;
  switch (op) {
    case "logout":
      sessionStorage.removeItem("project-token");
      sessionStorage.removeItem("project-id");
      location.reload();
      break;
    case "sidebar":
      sidebar.hidden = !sidebar.hidden;
      layout();
      el(sidebar.hidden ? "main [data-click=sidebar]" : "#sidebar [data-click=sidebar]").focus();
      break;
    case "new": case "archive": case "brief": case "start": modal(op); break;
    case "select": select(projects.find(p => p.id === id)); break;
    case "cancel": dialog.close(); break;
    case "overview": if (panel.hidden) showPanel(); else closePanel(); break;
    case "close": closePanel(); break;
    case "thread": showPanel(id); break;
    case "back":
      showPanel();
      if (returnFocus?.isConnected && !returnFocus.closest("[inert]")) returnFocus.focus({ preventScroll: true });
      break;
    case "suggest": await main.submit(button.textContent!); break;
    case "approve": case "deny":
      await send({ action: "approve", thread: threadId, target: id, allow: op === "approve", key: crypto.randomUUID() });
      break;
  }
}

document.addEventListener("click", event => {
  const target = event.target as Element;
  if (!menu.contains(target)) menu.open = false;
  if (target === el("#shade")) el("#sidebar [data-click=sidebar]").click();
  const button = target.closest<HTMLButtonElement>("button[data-click]");
  if (!button) return;
  if (button.dataset.click === "approve" || button.dataset.click === "deny") button.disabled = true;
  void click(button).catch(failure).finally(() => { button.disabled = false; });
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || dialog.open || event.isComposing) return;
  if (menu.open) {
    menu.open = false;
    el("#menu summary").focus();
  } else if (drawer.matches && !sidebar.hidden) el("#sidebar [data-click=sidebar]").click();
  else if (!panel.hidden) closePanel();
  else if (!sidebar.hidden) el("#sidebar [data-click=sidebar]").click();
});

async function submit(form: HTMLFormElement) {
  const fields = Object.fromEntries(new FormData(form)) as Record<string, string>;
  if (form.id === "access") {
    token = fields.token!.trim();
    await load();
  } else if (action === "new") {
    const project = await request<Project>("", fields);
    projects.unshift(project);
    dialog.close();
    select(project);
  } else if (action === "brief") dialog.close();
  else {
    const result = await send({ action, ...fields, ...(action === "start" ? { key: crypto.randomUUID() } : {}) });
    dialog.close();
    if (result.thread_id) showPanel(result.thread_id);
  }
}

for (const form of document.querySelectorAll<HTMLFormElement>("#access, #modal")) {
  form.onsubmit = event => {
    event.preventDefault();
    const button = form.querySelector<HTMLButtonElement>("button.primary")!;
    if (button.disabled) return;
    button.disabled = true;
    void submit(form).catch(failure).finally(() => { button.disabled = false; });
  };
}

setInterval(refreshTimes, 60_000);
if (token) void load().catch(failure);
