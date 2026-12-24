import type { Overview } from "../server/overview.ts";

export type Thread = Overview["threads"][number];

export const el = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
export const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

const paths = {
  project: "M3 7l2 2 4-5M3 16l2 2 4-5M13 7h8M13 16h8",
  overview: "M3 6l2 2 4-5M13 6h8M4 14h5v5H4zM13 16.5h8",
  side: "M4 4h16q1 0 1 1v14q0 1-1 1H4q-1 0-1-1V5q0-1 1-1ZM9 4v16",
  plus: "M12 4v16M4 12h16",
  close: "M5 5l14 14M19 5 5 19",
  back: "M20 12H4m7-7-7 7 7 7",
  more: "M12 5h.01M12 12h.01M12 19h.01",
  archive: "M3 4h18v4H3zM5 8v12h14V8m-9 4h4",
  logout: "M10 4H4v16h6M9 12h12m-5-5 5 5-5 5",
  threads: "M4 14a7 7 0 1 1 4 2L3 17zM10 19a7 7 0 0 0 7 1l4 1-1-4a7 7 0 0 0-2-8",
  chevron: "M6 9l6 6 6-6",
  enter: "M20 5v9H4m5-5-5 5 5 5",
  stop: "M6 6h12v12H6z",
  sent: "M20 18c0-6-4-9-10-9H4m5-5L4 9l5 5",
  working: "M21 12a9 9 0 1 1-9-9",
  idle: "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
  failed: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v6m0 3v.1",
  waiting: "M7 12V5a1.5 1.5 0 0 1 3 0v6-8a1.5 1.5 0 0 1 3 0v8-6a1.5 1.5 0 0 1 3 0v7-4a1.5 1.5 0 0 1 3 0v7a7 7 0 0 1-13 4l-3-6a1.6 1.6 0 0 1 3-1l1 2",
};

export function icon(name: keyof typeof paths) {
  return `<svg aria-hidden="true" class="${name}" viewBox="0 0 24 24"><path d="${paths[name]}"/></svg>`;
}

export function running(status: string) {
  return status === "running" || status === "rescheduling";
}

const groups = ["Waiting on you", "Working", "Idle"];

export function progress(t: Thread) {
  const latest = t.messages.at(-1)?.text || "";
  const approval = t.approvals[0];
  if (approval) return { group: 0, symbol: "waiting", label: "Needs approval", text: approval.detail || approval.title } as const;
  const error = t.lastError || (!running(t.status) && t.report?.error);
  if (error) return { group: 0, symbol: "failed", label: "Failed", text: error } as const;
  if (running(t.status) || t.status === "starting") {
    return { group: 1, symbol: "working", label: "Working", text: latest || "Starting thread…" } as const;
  }
  const label = t.status === "terminated" ? "Archived" : t.report?.status === "stopped" ? "Stopped" : "Idle";
  return { group: 2, symbol: "idle", label, text: latest || t.report?.text || "No messages yet" } as const;
}

// Keep the composers, disclosure controls and scroll containers mounted during updates.
export function paint(node: HTMLElement, html: string) {
  const focused = document.activeElement;
  const key = focused instanceof HTMLButtonElement && node.contains(focused) ? focused.dataset : null;
  node.innerHTML = html;
  if (key) {
    const match = [...node.querySelectorAll("button")].find(b =>
      b.dataset.click === key.click && b.dataset.id === key.id && b.dataset.event === key.event);
    match?.focus({ preventScroll: true });
  }
}

function age(at: string) {
  const minutes = Math.floor((Date.now() - Date.parse(at)) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h";
  return Math.floor(minutes / 1440) + "d";
}

export function refreshTimes() {
  for (const time of document.querySelectorAll("time")) time.textContent = age(time.dateTime);
}

const sections = groups.map(label => {
  const group = document.createElement("details");
  group.open = true;
  group.innerHTML = `<summary>${icon("chevron")}${label} <span></span></summary><div></div>`;
  el("#groups").append(group);
  return group;
});

export function overview(threads: Thread[]) {
  const focus = document.activeElement;
  const selectedId = focus instanceof HTMLButtonElement && focus.classList.contains("thread") ? focus.dataset.id : undefined;
  const rows = groups.map(() => [] as string[]);
  for (const thread of threads) {
    const { group, symbol, label, text } = progress(thread);
    rows[group]!.push(`<button class="thread" data-click="thread" data-id="${escape(thread.id)}">
      <span class="title">${escape(thread.title)}</span>
      <span class="preview"><span class="${symbol}">${label}</span> · ${escape(text)}</span>
      <time datetime="${escape(thread.updatedAt)}">${age(thread.updatedAt)}</time></button>`);
  }
  const count = rows[0]!.length;
  el("#waiting").textContent = count ? String(count) : "";
  el("#toggle").classList.toggle("attention", count > 0);
  el("#summary").textContent = !threads.length ? "Track progress and see which threads need your input."
    : count === 1 ? "1 thread is waiting on you." : count ? count + " threads are waiting on you."
    : "No threads are waiting on you.";
  el("#empty").hidden = !!threads.length;
  for (const [i, section] of sections.entries()) {
    const items = rows[i]!;
    section.hidden = !items.length;
    section.querySelector("span")!.textContent = String(items.length);
    section.querySelector("div")!.innerHTML = items.join("");
  }
  if (selectedId) {
    const row = [...document.querySelectorAll<HTMLButtonElement>("#groups .thread")].find(b => b.dataset.id === selectedId);
    if (row?.closest("details")?.open) row.focus({ preventScroll: true });
    else row?.closest("details")?.querySelector("summary")?.focus({ preventScroll: true });
  }
}

function dayLabel(at?: string | null) {
  const date = at ? new Date(at) : new Date();
  return date.toDateString() === new Date().toDateString() ? "Today" :
    date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function card(thread: Thread, compact: boolean, event: string) {
  const attrs = `data-click="thread" data-id="${escape(thread.id)}" data-event="${escape(event)}"`;
  const title = escape(thread.title);
  if (compact) return `<button class="sent" ${attrs}>${icon("sent")}Sent to ${title}</button>`;
  const { symbol, text, label } = progress(thread);
  return `<article class="card">
    <div class="symbol" aria-label="${label}" title="${label}">${icon(symbol)}</div>
    <div><h3>${title}</h3><p class="preview">${escape(text)}</p>
    <button ${attrs} aria-label="View thread: ${title}">View thread</button></div></article>`;
}

export function transcript(data: Overview, thread: Thread | undefined, demo: boolean) {
  const chat = thread ?? data.main;
  const parts: string[] = [];
  let day = "";
  for (const m of chat.messages) {
    const label = dayLabel(m.at);
    if (day !== label) {
      day = label;
      parts.push(`<div class="date">${escape(day)}</div>`);
    }
    if (m.action) {
      const target = data.threads.find(t => t.id === m.threadId);
      if (target) parts.push(card(target, m.action === "send", m.id));
    } else {
      const author = m.author === "Coordinator" ? "<small>Coordinator</small>" : "";
      parts.push(`<div class="message${m.author === "You" ? " mine" : ""}">${author}${escape(m.text)}${m.queued ? "<small>Queued</small>" : ""}</div>`);
    }
  }
  if (!thread && !parts.length && data.project.status === "active") {
    const suggestion = demo ? "Change login to OTP and add tests" : "Make a plan for this project";
    parts.push(`<div class="date">Today</div><div class="greeting">Hi there,<br>Let’s get started on ${escape(data.project.name)}.</div>
      <button class="suggestion" data-click="suggest">${icon("project")}${suggestion}</button>`);
  }
  if (chat.lastError) parts.push(`<p class="error">${escape(chat.lastError)}</p>`);
  for (const a of chat.approvals) {
    parts.push(`<article class="approval"><h3>${escape(a.title)}</h3><p>${escape(a.detail)}</p>
      <div><button data-click="deny" data-id="${escape(a.id)}">Deny</button>
      <button class="primary" data-click="approve" data-id="${escape(a.id)}">Approve</button></div></article>`);
  }
  if (running(chat.status)) parts.push(`<div class="thinking">${icon("working")}Working…</div>`);
  return parts.join("");
}
