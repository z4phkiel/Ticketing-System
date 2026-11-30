// Admin page: urgency-sorted queue, filters, ticket detail with AI analysis, reply, field updates, user roles.
import {
  $, CATEGORY, PRIORITY, STATUS, api, appendMessages, attachControls, busy, categoryChip, ctrlEnterToSend, displayName, fullTime, guard,
  deleteMessage, followBottom, h, icon, imageTimerNotice, imagesGone, initShell, lastUpdate, liveTicket, mergeMessages,
  replaceMessages, syncMessages, priorityBadge, rememberSentImage, renderThread, renderTyping, setupDrawer, setupHeader,
  choose, notify, pager, poller, shortId, stagger, statusBadge, timeAgo, toast, typingBubble, typingNotifier, watchConnection,
} from "./app.js";

const drawer = $("#drawer");
const tbody = $("#queue-body");
const filters = { search: $("#f-search"), status: $("#f-status"), category: $("#f-category"), queue: $("#f-queue") };
const QUEUES = { billing: "Billing", technical: "Technical", account: "Account", general: "General" };
let me = null;
let all = [];
let users = [];
let current = null;

const userName = uid => { const u = users.find(x => x.uid === uid); return u ? displayName(u) : "Unknown"; };
const ownerName = t => t.user_name || (users.some(u => u.uid === t.user_id) ? userName(t.user_id) : "User");

// ---------- Queue ----------

function matches(t) {
  const q = filters.search.value.trim().toLowerCase();
  if (q && ![t.subject, t.body, ownerName(t)].some(v => (v || "").toLowerCase().includes(q))) return false;
  return ["status", "category", "queue"].every(k => !filters[k].value || t[k] === filters[k].value);
}

function renderStats() {
  const count = fn => String(all.filter(fn).length);
  $("#stat-open").textContent = count(t => t.status === "open");
  $("#stat-progress").textContent = count(t => t.status === "in_progress");
  $("#stat-urgent").textContent = count(t => t.priority >= 4 && ["open", "in_progress"].includes(t.status));
  $("#stat-ai").textContent = count(t => t.status === "ai_resolved");
}

function queueRow(t) {
  const tr = h("tr", { tabindex: "0", "data-id": t.id, "aria-label": `${t.subject}, priority ${t.priority}, ${STATUS[t.status]}` },
    h("td", {}, priorityBadge(t.priority)),
    h("td", { class: "subj" },
      h("strong", {}, t.subject),
      h("span", {}, `${ownerName(t)} · ${shortId(t.id)}`,
        t.duplicate_of ? " · duplicate" : "",
        t.duplicate_count ? ` · ${t.duplicate_count} duplicate report${t.duplicate_count > 1 ? "s" : ""}` : "")),
    h("td", {}, categoryChip(t.category)),
    h("td", { class: "hide-sm" }, QUEUES[t.queue] || t.queue),
    h("td", {}, statusBadge(t.status)),
    h("td", { class: "age" }, h("time", { datetime: t.created_at, title: fullTime(t.created_at) }, timeAgo(t.created_at))));
  tr.addEventListener("click", () => openTicket(t.id));
  tr.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openTicket(t.id); } });
  return tr;
}

const queuePages = pager($(".queue-card"), "Queue pages", 20, () => renderQueue());

function renderQueue(animate = true) {
  renderStats();
  const rows = all.filter(matches);
  const pageRows = queuePages.slice(rows);
  tbody.classList.toggle("stagger", animate);
  tbody.replaceChildren(...(rows.length ? pageRows.map(queueRow)
    : [h("tr", { class: "empty-row" }, h("td", { colspan: "6" },
        h("div", { class: "empty" }, icon("inbox"), h("strong", {}, all.length ? "No tickets match these filters" : "The queue is empty"))))]));
  stagger(tbody);
}

let queueCursor = null; // server time of the last queue check
let queueLive = null;
const announced = new Set(); // tickets already shown in the queue at load, or already notified

async function loadQueue() {
  tbody.replaceChildren(...[0, 1, 2].map(() => h("tr", {}, h("td", { colspan: "6" }, h("div", { class: "skeleton line" })))));
  try {
    const data = await api("/api/admin/tickets");
    all = data.tickets;
    all.forEach(t => announced.add(t.id));
    queueCursor = data.now;
    renderQueue();
    startQueueLive();
  } catch (err) {
    tbody.replaceChildren(h("tr", {}, h("td", { colspan: "6" },
      h("div", { class: "empty" }, icon(err.status === 0 ? "wifi-off" : "inbox"),
        h("strong", {}, err.status === 0 ? "You're offline" : "Couldn't load the queue"),
        h("span", {}, err.status === 0 ? "Connect to see tickets." : err.message)))));
  }
}

/** Live queue: every 8 s (30 s in a background tab) fetch only tickets changed since the last check. */
function startQueueLive() {
  queueLive?.stop();
  queueLive = poller(async () => {
    if (!queueCursor) return;
    const data = await api(`/api/admin/tickets?since=${encodeURIComponent(queueCursor)}`, { wakeHintAfter: 60000 });
    queueCursor = data.now;
    applyQueueChanges(data.tickets);
  }, { visible: 8000, hidden: 30000 });
}

function applyQueueChanges(changed) {
  let dirty = false;
  for (const t of changed) {
    const i = all.findIndex(x => x.id === t.id);
    if (t.archived_at) { if (i > -1) { all.splice(i, 1); dirty = true; } continue; } // archived elsewhere
    if (i === -1) { all.push(t); dirty = true; }
    else if (all[i].updated_at !== t.updated_at) { all[i] = t; dirty = true; }
  }
  if (!dirty) return;
  all.sort((a, b) => b.priority - a.priority || a.created_at.localeCompare(b.created_at));
  renderQueue(false);
  // Announce each new ticket once, after the AI has sorted it (so priority and category are known)
  for (const t of changed) {
    if (announced.has(t.id) || t.status === "pending_ai" || t.archived_at) continue;
    announced.add(t.id);
    tbody.querySelector(`tr[data-id="${CSS.escape(t.id)}"]`)?.classList.add("flash");
    if (t.user_id !== me.uid) announceTicket(t);
  }
}

function announceTicket(t) {
  const how = t.status === "ai_resolved" ? "answered by AI" : t.duplicate_of ? "possible duplicate" : STATUS[t.status] || t.status;
  notify({
    title: `New ticket from ${ownerName(t)}`,
    body: t.subject,
    meta: `P${t.priority} ${PRIORITY[t.priority] || ""} · ${CATEGORY[t.category] || t.category} · ${how}`,
    iconName: "inbox",
    onClick: () => { if (["#users", "#activity", "#archive"].includes(location.hash)) location.hash = "#queue"; openTicket(t.id); },
  });
}

function upsert(ticket) {
  const i = all.findIndex(t => t.id === ticket.id);
  if (ticket.archived_at) { if (i > -1) all.splice(i, 1); } // archived tickets live in the Archive tab
  else if (i === -1) all.push(ticket); else all[i] = ticket;
  all.sort((a, b) => b.priority - a.priority || a.created_at.localeCompare(b.created_at));
  renderQueue(false);
}

// ---------- Ticket drawer (live chat) ----------

let chat = null; // { id, messages, live } for the open ticket
let opening = null;
const scroller = () => $("#drawer-body");
const ctxFor = t => ({
  myUid: me.uid, ownerName: ownerName(t), isStaff: true, imagesGone: imagesGone(t),
  onDelete: t.archived_at ? null : m => chat && deleteMessage(chat.id, m, chat.messages, $("#thread"), ctxFor(current || t)),
});

function stopChat() {
  chat?.live.stop();
  chat = null;
}

async function openTicket(id) {
  stopChat();
  opening = id;
  current = null;
  const cached = all.find(t => t.id === id) || archive.items.find(t => t.id === id);
  if (cached) showTicket(cached);
  try {
    const data = await api(`/api/tickets/${encodeURIComponent(id)}`);
    if (opening !== id || (cached && !drawer.open)) return; // closed while loading
    upsert(data.ticket);
    showTicket(data.ticket);
    startChat(data.ticket, data.messages);
  } catch (err) {
    toast(err.message, "error");
  }
}

function startChat(t, messages) {
  stopChat();
  const list = [];
  mergeMessages(list, messages);
  renderThread($("#thread"), list, ctxFor(t));
  const live = liveTicket(t.id, () => lastUpdate(list), data => {
    applyLive(data.ticket);
    const { fresh, changed } = syncMessages(list, data.messages);
    replaceMessages($("#thread"), changed, ctxFor(data.ticket));
    appendMessages($("#thread"), scroller(), fresh, ctxFor(data.ticket));
    chat.typing = data.typing || [];
    renderTyping($("#typing"), chat.typing, scroller());
    return fresh.length > 0 || changed.length > 0 || chat.typing.length > 0;
  });
  chat = { id: t.id, messages: list, live };
}

/** Live update: refresh badges and the queue row without rebuilding the panel (keeps edits). */
function applyLive(t) {
  const prev = current;
  if (prev && prev.status === t.status && prev.updated_at === t.updated_at) return;
  if (!!prev?.archived_at !== !!t.archived_at) { upsert(t); return showTicket(t); } // archived or restored by another admin
  current = t;
  renderHeader(t, prev);
  upsert(t);
}

function analysisCard(t) {
  const ai = t.ai || {};
  if (!ai.model && !ai.error) return null;
  const conf = Math.round((ai.confidence || 0) * 100);
  const card = h("section", { class: "card analysis", "aria-label": "AI analysis" },
    h("h3", {}, icon("sparkle"), "AI analysis", ai.overridden ? h("span", { class: "badge chip" }, "Overridden by staff") : null));
  if (ai.error) {
    card.append(h("div", { class: "notice error" }, `AI triage failed, so defaults were used (General, P3). ${ai.error}`));
    return card;
  }
  card.append(...[ // the reasoning line is optional; append would print "null"
    h("dl", { class: "kv" },
      h("div", {}, h("dt", {}, "Category"), h("dd", {}, CATEGORY[ai.category] || ai.category)),
      h("div", {}, h("dt", {}, "Priority"), h("dd", {}, `P${ai.priority} ${PRIORITY[ai.priority] || ""}`)),
      h("div", {}, h("dt", {}, "Confidence"), h("dd", {}, `${conf}%`,
        h("div", { class: "meter", role: "img", "aria-label": `${conf} percent` }, h("i", { style: `--v:${conf / 100}` })))),
      h("div", {}, h("dt", {}, "Can auto-answer"), h("dd", {}, ai.can_auto_resolve ? "Yes" : "No")),
    ),
    ai.reasoning ? h("p", { class: "small" }, h("strong", {}, "Why: "), ai.reasoning) : null,
    h("p", { class: "muted small" }, `${ai.model}${ai.latency_ms ? ` · ${(ai.latency_ms / 1000).toFixed(1)}s` : ""}`),
  ].filter(Boolean));
  if (ai.suggested_response && t.status !== "ai_resolved") {
    card.append(h("div", { class: "label" }, "Suggested reply (only visible to staff)"), h("div", { class: "draft" }, ai.suggested_response));
  }
  return card;
}

function renderHeader(t, prev) {
  $("#drawer-id").textContent = `${shortId(t.id)} · ${ownerName(t)} · ${fullTime(t.created_at)}`;
  $("#drawer-title").textContent = t.subject;
  const status = statusBadge(t.status);
  if (prev && prev.id === t.id && prev.status !== t.status) status.classList.add("pop");
  const chips = [priorityBadge(t.priority), status, categoryChip(t.category),
    (t.assigned_to || !t.archived_at) && h("span", { class: "badge chip" }, t.assigned_to ? `Assigned: ${userName(t.assigned_to)}` : "Unassigned")].filter(Boolean);
  if (!t.archived_at) editChips(t, chips); // archived tickets are read-only
  $("#drawer-badges").replaceChildren(...chips);
  $("#drawer-actions").replaceChildren(...quickActions(t));
  $("#drawer-more").hidden = !!t.archived_at;
  $("#send-close")?.toggleAttribute("hidden", t.status === "closed");
}

/** Builds the whole panel. The conversation is kept in `chat` and redrawn into the new thread element. */
function showTicket(t) {
  const prev = current;
  current = t;
  renderHeader(t, prev);

  const body = $("#drawer-body");
  const parts = [];
  if (t.duplicate_of) {
    const open = h("button", { class: "link-btn", type: "button" }, `Duplicate of ${shortId(t.duplicate_of)}`);
    open.addEventListener("click", () => openTicket(t.duplicate_of));
    const row = h("div", { class: "notice" }, icon("link"), h("div", { style: "flex:1" }, open,
      h("p", { class: "small" }, "The customer was told the issue is already being tracked.")));
    if (t.status !== "closed") {
      const close = h("button", { class: "btn btn-secondary", type: "button", "data-needs-online": true }, "Close as duplicate");
      close.addEventListener("click", () => confirmPatch(close, t, {
        title: "Close as duplicate?", text: `It's closed and stays linked to ${shortId(t.duplicate_of)}.`,
        label: "Close as duplicate", changes: { status: "closed" }, success: "Closed as duplicate." }));
      row.append(close);
    }
    parts.push(row);
  }
  if (t.archived_at) parts.length = 0; // read-only: only the archive notice, analysis and conversation
  parts.push(t.archived_at ? archivedNotice(t) : imageTimerNotice(t));
  if (t.duplicate_count && !t.archived_at) {
    parts.push(h("div", { class: "notice warn" }, icon("layers"),
      h("span", {}, `${t.duplicate_count} other report${t.duplicate_count > 1 ? "s" : ""} linked to this ticket. This may be a wider incident.`)));
  }
  parts.push(analysisCard(t),
    h("section", { "aria-label": "Conversation" }, h("h3", { style: "margin-bottom:12px" }, "Conversation"),
      h("div", { class: "thread", id: "thread" }, h("div", { class: "skeleton line" })), typingBubble()),
    h("details", { class: "small muted" }, h("summary", {}, "Original description"), h("p", { style: "white-space:pre-wrap;margin-top:8px" }, t.body)));
  const keepScroll = drawer.open && prev?.id === t.id ? body.scrollTop : 0;
  body.replaceChildren(...parts.filter(Boolean));
  if (chat && chat.id === t.id) {
    renderThread($("#thread"), chat.messages, ctxFor(t));
    renderTyping($("#typing"), chat.typing || [], null);
  }

  if (!(prev && prev.id === t.id && drawer.open) || !!prev?.archived_at !== !!t.archived_at) renderComposer(t);
  if (!drawer.open) drawer.showModal();
  body.scrollTop = keepScroll;
}

function renderComposer(t) {
  if (t.archived_at) {
    return $("#drawer-foot").replaceChildren(h("p", { class: "muted small" }, "This ticket is archived and read-only. Restore it to reply or make changes."));
  }
  const input = h("textarea", { class: "input", maxlength: "5000", "aria-label": "Message to user", placeholder: "Message the user… (Ctrl+Enter to send)" });
  const send = h("button", { class: "btn", type: "submit", "data-needs-online": true }, icon("send"), "Send");
  const sendClose = h("button", { class: "btn btn-secondary", type: "button", id: "send-close", "data-needs-online": true, hidden: t.status === "closed" },
    icon("check"), "Send & close");
  const actions = [sendClose, send];
  let closeAfter = false;
  const draft = t.ai?.suggested_response;
  if (draft && t.status !== "ai_resolved") {
    const use = h("button", { class: "btn btn-ai", type: "button" }, icon("sparkle"), "Use AI draft");
    use.addEventListener("click", () => { input.value = draft; input.focus(); });
    actions.unshift(use);
  }
  const form = h("form", { class: "composer" });
  const attach = attachControls(input, form);
  form.append(attach.preview, input, h("div", { class: "actions" }, attach.button, attach.input, ...actions));
  sendClose.addEventListener("click", async () => {
    if ((!input.value.trim() && !attach.get()) || send.disabled) return input.focus();
    const ok = await choose({ title: "Send and close this ticket?", text: "Your reply is sent, then the ticket is closed.",
      buttons: [{ label: "Send and close", value: "yes", icon: "send" }, { label: "Cancel", value: "", cls: "btn-ghost" }] });
    if (!ok) return input.focus();
    closeAfter = true;
    form.requestSubmit(send);
  });
  form.addEventListener("submit", async e => {
    e.preventDefault();
    const close = closeAfter;
    closeAfter = false;
    const img = attach.get();
    if ((!input.value.trim() && !img) || send.disabled) return input.focus();
    const body = { body: input.value.trim() };
    if (img) body.image = { data: img.data, type: img.type, width: img.width, height: img.height };
    busy(send, true);
    try {
      const data = await api(`/api/tickets/${t.id}/reply`, { method: "POST", body, wakeHintAfter: img ? 20000 : 6000 });
      input.value = "";
      if (img) { rememberSentImage(data.messages, me.uid, img.url); attach.clear(); }
      applyLive(data.ticket);
      if (chat) {
        appendMessages($("#thread"), scroller(), mergeMessages(chat.messages, data.messages), ctxFor(data.ticket), true);
        chat.live.kick();
      }
      if (close && data.ticket.status !== "closed") await patch(null, t.id, { status: "closed" }, "Reply sent and ticket closed.");
    } catch (err) {
      toast(err.message, "error");
    } finally {
      busy(send, false);
      input.focus();
    }
  });
  ctrlEnterToSend(input);
  input.addEventListener("input", typingNotifier(t.id));
  $("#drawer-foot").replaceChildren(form);
  send.disabled = !navigator.onLine;
}

async function patch(btn, id, changes, success) {
  if (btn) busy(btn, true);
  try {
    const data = await api(`/api/admin/tickets/${encodeURIComponent(id)}`, { method: "PATCH", body: changes });
    if (chat) mergeMessages(chat.messages, data.messages);
    upsert(data.ticket);
    showTicket(data.ticket);
    toast(success, "success");
  } catch (err) {
    if (btn) busy(btn, false);
    toast(err.message, "error");
  }
}

// ---------- Ticket actions: header badges, quick actions, More menu. Every change is confirmed first. ----------

/** Asks before saving, so a stray click or tap never changes a ticket. */
async function confirmPatch(btn, t, { title, text, label, changes, success }) {
  const ok = await choose({ title, text, buttons: [{ label, value: "yes" }, { label: "Cancel", value: "", cls: "btn-ghost" }] });
  if (ok) await patch(btn, t.id, changes, success);
}

/** Turns a header badge into a dropdown. The badge keeps showing the saved value until the change is confirmed. */
function editChip(badge, label, pairs, value, onPick) {
  const sel = h("select", { "aria-label": label, "data-needs-online": true },
    ...pairs.map(([v, text]) => h("option", { value: v, selected: v === String(value) }, text)));
  sel.addEventListener("change", () => {
    const v = sel.value;
    sel.value = String(value);
    sel.blur();
    onPick(v, pairs.find(p => p[0] === v)[1]);
  });
  badge.classList.add("badge-edit");
  badge.append(icon("chevron", "icon icon-sm"), sel);
}

function editChips(t, [prio, status, category, assignee]) {
  const priorities = [5, 4, 3, 2, 1].map(p => [String(p), `P${p} ${PRIORITY[p]}`]);
  const statuses = Object.entries(STATUS).filter(([k]) => k !== "pending_ai" || t.status === "pending_ai");
  const admins = [["", "Unassigned"], ...users.filter(u => u.role === "admin").map(u => [u.uid, displayName(u)])];
  if (t.assigned_to && !admins.some(([uid]) => uid === t.assigned_to)) admins.push([t.assigned_to, userName(t.assigned_to)]);
  const ask = (field, name, from, value, to) => confirmPatch(null, t, {
    title: `Change ${name} to ${to}?`, text: `It's ${from} now.`, label: `Change ${name}`,
    changes: { [field]: value }, success: `${name[0].toUpperCase()}${name.slice(1)} changed to ${to}.` });
  editChip(prio, "Priority", priorities, t.priority, (v, to) => ask("priority", "priority", `P${t.priority} ${PRIORITY[t.priority]}`, Number(v), to));
  editChip(status, "Status", statuses, t.status, (v, to) => ask("status", "status", STATUS[t.status], v, to));
  editChip(category, "Category", Object.entries(CATEGORY), t.category, (v, to) => ask("category", "category", CATEGORY[t.category] || t.category, v, to));
  editChip(assignee, "Assignee", admins, t.assigned_to || "", (v, to) => confirmPatch(null, t, {
    title: v ? `Assign to ${to}?` : "Unassign this ticket?",
    text: t.assigned_to ? `It's assigned to ${userName(t.assigned_to)} now.` : "It's unassigned now.",
    label: v ? "Assign" : "Unassign", changes: { assigned_to: v || null }, success: v ? `Assigned to ${to}.` : "Ticket unassigned." }));
}

/** One-click next steps for the ticket's status (each still confirmed). */
function quickActions(t) {
  if (t.archived_at || t.status === "pending_ai") return [];
  const action = (iconName, label, opts) => {
    const b = h("button", { class: "btn btn-secondary", type: "button", "data-needs-online": true }, icon(iconName), label);
    b.addEventListener("click", () => confirmPatch(b, t, opts));
    return b;
  };
  const from = `It's ${STATUS[t.status]} now`;
  return [
    t.status === "open" && action("zap", "Start working", {
      title: "Start working on this ticket?", text: `${from}. It moves to In progress${t.assigned_to ? "" : " and is assigned to you"}.`,
      label: "Start working", changes: t.assigned_to ? { status: "in_progress" } : { status: "in_progress", assigned_to: me.uid },
      success: "Ticket is in progress." }),
    t.status === "in_progress" && t.assigned_to !== me.uid && action("user", "Assign to me", {
      title: "Assign this ticket to you?", text: t.assigned_to ? `It's assigned to ${userName(t.assigned_to)} now.` : "It's unassigned now.",
      label: "Assign to me", changes: { assigned_to: me.uid }, success: "Assigned to you." }),
    ["ai_resolved", "closed"].includes(t.status) && action("refresh", "Reopen", {
      title: "Reopen this ticket?", text: `${from}. It moves back to Open.`, label: "Reopen", changes: { status: "open" }, success: "Ticket reopened." }),
    t.status !== "closed" && action("check", "Close ticket", {
      title: "Close this ticket?", text: `${from}. The user can still see it.`, label: "Close ticket", changes: { status: "closed" }, success: "Ticket closed." }),
  ].filter(Boolean);
}

/** The More button: queue, duplicate link, archive. */
async function moreActions(t) {
  const choice = await choose({
    title: "More actions", text: `${shortId(t.id)} · ${t.subject}`,
    buttons: [
      { label: `Change queue (${QUEUES[t.queue] || t.queue})`, value: "queue", cls: "btn-secondary", icon: "layers" },
      { label: t.duplicate_of ? `Unlink from ${shortId(t.duplicate_of)}` : "Mark as duplicate", value: "dup", cls: "btn-secondary", icon: "link" },
      { label: "Archive ticket", value: "archive", cls: "btn-danger", icon: "trash" },
      { label: "Cancel", value: "", cls: "btn-ghost" }],
  });
  if (choice === "queue") {
    const queue = await choose({
      title: "Move to which queue?", text: `It's in the ${QUEUES[t.queue] || t.queue} queue now.`,
      buttons: [...Object.entries(QUEUES).filter(([k]) => k !== t.queue).map(([k, v]) => ({ label: v, value: k, cls: "btn-secondary" })),
        { label: "Cancel", value: "", cls: "btn-ghost" }],
    });
    if (queue) patch(null, t.id, { queue }, `Moved to the ${QUEUES[queue]} queue.`);
  } else if (choice === "dup" && t.duplicate_of) {
    confirmPatch(null, t, { title: `Unlink from ${shortId(t.duplicate_of)}?`, text: "It will no longer count as a duplicate.",
      label: "Unlink", changes: { duplicate_of: null }, success: "Duplicate link removed." });
  } else if (choice === "dup") {
    markDuplicate(t);
  } else if (choice === "archive") {
    archiveTicket(t);
  }
}

async function markDuplicate(t) {
  const input = h("input", { class: "input", autocomplete: "off", autofocus: true, "aria-label": "Original ticket ID", placeholder: "Original ticket ID, e.g. #AB12CD" });
  const choice = await choose({
    title: "Mark as a duplicate?", text: "Link this ticket to the original. You can then close it as a duplicate.", body: input,
    buttons: [{ label: "Mark as duplicate", value: "dup", icon: "link" }, { label: "Cancel", value: "", cls: "btn-ghost" }],
  });
  const typed = input.value.trim().replace(/^#/, "");
  if (choice !== "dup") return;
  if (!typed) return toast("Enter the original ticket's ID.", "info");
  // short IDs (#AB12CD) are matched against the loaded queue; anything else is sent as a full ID
  const original = all.find(x => x.id === typed || shortId(x.id) === `#${typed.toUpperCase()}`)?.id || typed;
  patch(null, t.id, { duplicate_of: original }, `Marked as a duplicate of ${shortId(original)}.`);
}

// ---------- Users ----------

async function loadUsers() {
  try {
    users = (await api("/api/admin/users")).users;
  } catch (err) {
    if (err.status !== 0) toast(err.message, "error");
  }
  renderUsers();
}

function renderUsers() {
  const body = $("#users-body");
  body.classList.add("stagger");
  body.replaceChildren(...usersPages.slice(users).map(u => {
    const self = u.uid === me.uid;
    const role = h("select", { class: "input", "aria-label": `Role for ${displayName(u)}`, disabled: self, "data-needs-online": !self },
      h("option", { value: "user", selected: u.role === "user" }, "User"),
      h("option", { value: "admin", selected: u.role === "admin" }, "Support staff"));
    role.addEventListener("change", async () => {
      try {
        const data = await api(`/api/admin/users/${encodeURIComponent(u.uid)}`, { method: "PATCH", body: { role: role.value } });
        Object.assign(u, data.user);
        toast(`${displayName(u)} is now ${role.value === "admin" ? "support staff" : "a user"}.`, "success");
      } catch (err) {
        role.value = u.role;
        toast(err.message, "error");
      }
    });
    return h("tr", {},
      h("td", { class: "uname" }, displayName(u), self ? h("span", { class: "muted small" }, " (you)") : null),
      h("td", { class: "muted small hide-sm" }, u.created_at ? new Date(u.created_at).toLocaleDateString() : "–"),
      h("td", {}, role));
  }));
  stagger(body);
}

// ---------- Views ----------

// ---------- Activity log ----------

const activity = { entries: [], live: null, loaded: false, more: false };
const ACTIVITY_PAGE = 20;
// Next on the last loaded page first fetches the next 50 older entries from the server
const activityPages = pager($("#activity-list").parentElement, "Activity pages", ACTIVITY_PAGE, async () => {
  if (activity.more && activity.entries.length <= (activityPages.page - 1) * ACTIVITY_PAGE) await loadActivity(true);
  renderActivity();
});
const FIELD = { status: "Status", priority: "Priority", category: "Category", queue: "Queue", assigned_to: "Assignee", duplicate_of: "Duplicate of" };
const ROLE = { admin: "Support staff", user: "User" };

function actorName(e) {
  if (e.by_name && e.by_name !== e.by) return e.by_name;
  if (e.by === "make_admin.py") return "Setup script";
  if (e.by === "system") return "System";
  return users.some(u => u.uid === e.by) ? userName(e.by) : e.by_name || "Unknown user";
}

function fieldValue(key, v) {
  if (v === null || v === undefined || v === "") return key === "assigned_to" ? "Unassigned" : "none";
  if (key === "status") return STATUS[v] || v;
  if (key === "priority") return `P${v} ${PRIORITY[v] || ""}`.trim();
  if (key === "category") return CATEGORY[v] || v;
  if (key === "queue") return QUEUES[v] || v;
  if (key === "assigned_to") return userName(v);
  if (key === "duplicate_of") return shortId(v);
  return String(v);
}

/** Turns one log entry into { text, details } for display. */
function describe(e) {
  switch (e.action) {
    case "ticket_created": {
      const how = e.ai_error ? "AI triage failed, sent to staff" : e.status === "ai_resolved" ? "answered by AI" : "sent to staff";
      return { text: "submitted a ticket", details: [`AI: ${CATEGORY[e.category] || e.category} · P${e.priority} · ${how}`] };
    }
    case "ticket_update": {
      const keys = Object.keys(e.after || {}).filter(k => FIELD[k]);
      const details = keys.map(k => `${FIELD[k]}: ${fieldValue(k, e.before?.[k])} → ${fieldValue(k, e.after[k])}`);
      const closed = e.after?.status === "closed";
      return { text: closed ? "closed a ticket" : "updated a ticket", details };
    }
    case "reopen": return { text: "reopened a ticket", details: ["The AI answer didn't solve the problem"] };
    case "message_delete": {
      const own = e.author && e.author === e.by;
      return { text: own ? "deleted their message for everyone" : `removed a message by ${e.author_name || "another user"}`, details: [] };
    }
    case "role_change":
      return { text: `changed ${e.user_name || userName(e.user_id)}'s role`, details: [`${ROLE[e.before] || e.before} → ${ROLE[e.after] || e.after}`] };
    case "profile_update": return { text: "changed their username", details: [`${e.before?.name} → ${e.after?.name}`] };
    case "ticket_recovered": return { text: "moved a ticket to the queue", details: ["AI triage was interrupted by a server restart"] };
    case "ticket_archived": return { text: "archived a ticket", details: [`Deleted permanently on ${fullTime(e.delete_after)} unless restored`] };
    case "ticket_restored": return { text: "restored a ticket from the archive", details: [] };
    case "ticket_deleted": return { text: "permanently deleted an archived ticket", details: [`${ARCHIVE_DAYS} days after it was archived`] };
    case "images_deleted": return { text: "deleted the images of a closed ticket", details: ["3 days after the ticket was closed"] };
    default: return { text: e.action.replace(/_/g, " "), details: [] };
  }
}

function activityItem(e) {
  const who = actorName(e);
  const { text, details } = describe(e);
  const system = e.by === "system" || e.by === "make_admin.py";
  let ticketLink = null;
  if (e.ticket_id) {
    const subject = e.ticket_subject || all.find(t => t.id === e.ticket_id)?.subject || "";
    ticketLink = h("button", { class: "link-btn activity-ticket", type: "button" }, `${shortId(e.ticket_id)}${subject ? ` · ${subject}` : ""}`);
    ticketLink.addEventListener("click", () => openTicket(e.ticket_id));
  }
  return h("li", { class: "activity-item", "data-id": e.id },
    h("span", { class: `avatar${system ? " system" : ""}`, "aria-hidden": "true" }, system ? icon("refresh", "icon icon-sm") : who[0].toUpperCase()),
    h("div", { class: "activity-body" },
      h("p", {}, h("strong", {}, who), ` ${text}`, ticketLink ? " " : "", ticketLink),
      details.length ? h("ul", { class: "activity-details" }, ...details.map(d => h("li", {}, d))) : null),
    h("time", { datetime: e.at, title: fullTime(e.at) }, timeAgo(e.at)));
}

function renderActivity(fresh = []) {
  const list = $("#activity-list");
  list.setAttribute("aria-busy", "false");
  const shown = activityPages.slice(activity.entries, activity.more);
  const isNew = new Set(fresh.map(e => e.id));
  list.replaceChildren(...(activity.entries.length
    ? shown.map(e => isNew.has(e.id) ? Object.assign(activityItem(e), { className: "activity-item flash" }) : activityItem(e))
    : [h("li", { class: "empty" }, icon("inbox"), h("strong", {}, "No activity yet"))]));
}

async function loadActivity(older = false) {
  const before = older ? activity.entries.at(-1)?.at : null;
  try {
    const data = await api(`/api/admin/activity?limit=50${before ? `&before=${encodeURIComponent(before)}` : ""}`);
    activity.entries = older ? [...activity.entries, ...data.entries] : data.entries;
    activity.more = data.more;
    activity.loaded = true;
    if (!older) renderActivity(); // the pager renders after loading older entries
  } catch (err) {
    if (!older) $("#activity-list").replaceChildren(h("li", { class: "empty" }, icon("inbox"), h("strong", {}, "Couldn't load activity"), h("span", {}, err.message)));
    else toast(err.message, "error");
  }
}

/** While the Activity tab is open, new entries appear at the top every 10 s. */
function startActivityLive() {
  activity.live?.stop();
  activity.live = poller(async () => {
    const newest = activity.entries[0]?.at;
    if (!newest) return loadActivity();
    const data = await api(`/api/admin/activity?after=${encodeURIComponent(newest)}`);
    if (!data.entries.length) return;
    const known = new Set(activity.entries.map(e => e.id));
    const fresh = data.entries.filter(e => !known.has(e.id));
    activity.entries = [...fresh, ...activity.entries];
    renderActivity(fresh); // new entries go on page 1, highlighted
  }, { visible: 10000, hidden: 60000 });
}

// ---------- Users list pages ----------

const usersPages = pager($("#users-body").closest(".card"), "User pages", 20, () => renderUsers());

// ---------- Archive (soft delete) ----------

const ARCHIVE_DAYS = 30;
const archive = { items: [] };
const archivePages = pager($("#archive-list").parentElement, "Archive pages", 20, () => renderArchive());
const daysLeft = t => Math.max(0, Math.ceil((new Date(t.delete_after) - Date.now()) / 864e5));

async function archiveTicket(t) {
  const choice = await choose({
    title: "Archive this ticket?",
    text: `It leaves the queue and the user's list right away. Everything in it (messages and images) is deleted permanently after ${ARCHIVE_DAYS} days. You can restore it from the Archive until then.`,
    buttons: [{ label: "Archive ticket", value: "archive", cls: "btn-danger", icon: "trash" }, { label: "Cancel", value: "", cls: "btn-ghost" }],
  });
  if (choice !== "archive") return;
  try {
    const { ticket } = await api(`/api/admin/tickets/${encodeURIComponent(t.id)}/archive`, { method: "POST" });
    upsert(ticket);
    archive.items.unshift(ticket);
    drawer.close();
    toast(`Ticket archived. It will be deleted permanently on ${fullTime(ticket.delete_after)}.`, "success", 7000);
  } catch (err) {
    toast(err.message, "error");
  }
}

function restoreBtn(t, after) {
  const btn = h("button", { class: "btn btn-secondary", type: "button", "data-needs-online": true }, icon("refresh"), "Restore");
  btn.addEventListener("click", async () => {
    busy(btn, true);
    try {
      const { ticket } = await api(`/api/admin/tickets/${encodeURIComponent(t.id)}/restore`, { method: "POST" });
      archive.items = archive.items.filter(x => x.id !== t.id);
      upsert(ticket);
      renderArchive();
      after?.(ticket);
      toast("Ticket restored to the queue.", "success");
    } catch (err) {
      busy(btn, false);
      toast(err.message, "error");
    }
  });
  return btn;
}

function archivedNotice(t) {
  return h("div", { class: "notice warn" }, icon("trash"),
    h("div", { style: "flex:1" },
      h("strong", {}, `Archived by ${t.archived_by_name || "IT staff"} ${timeAgo(t.archived_at)}.`),
      h("p", { class: "small" }, `Everything in this ticket is deleted permanently on ${fullTime(t.delete_after)} (in ${daysLeft(t)} days).`)),
    restoreBtn(t, ticket => showTicket(ticket)));
}

function archiveItem(t) {
  const days = daysLeft(t);
  const open = h("button", { class: "link-btn activity-ticket", type: "button" }, `${shortId(t.id)} · ${t.subject}`);
  open.addEventListener("click", () => openTicket(t.id));
  return h("li", { class: "activity-item" },
    h("span", { class: "avatar system", "aria-hidden": "true" }, icon("trash", "icon icon-sm")),
    h("div", { class: "activity-body" }, h("p", {}, h("strong", {}, t.archived_by_name || "IT staff"), " archived ", open),
      h("ul", { class: "activity-details" }, h("li", {}, `Opened by ${ownerName(t)} · archived ${timeAgo(t.archived_at)}`))),
    h("div", { class: "archive-side" },
      h("span", { class: `badge no-dot ${days <= 3 ? "prio-5" : "chip"}` }, days ? `Deleted in ${days} day${days === 1 ? "" : "s"}` : "Deleting soon"),
      restoreBtn(t)));
}

function renderArchive() {
  const list = $("#archive-list");
  list.setAttribute("aria-busy", "false");
  const shown = archivePages.slice(archive.items);
  list.replaceChildren(...(archive.items.length ? shown.map(archiveItem)
    : [h("li", { class: "empty" }, icon("inbox"), h("strong", {}, "The archive is empty"),
        h("span", {}, "Archived tickets appear here for 30 days before they're deleted."))]));
}

async function loadArchive() {
  try {
    archive.items = (await api("/api/admin/archive")).tickets;
    renderArchive();
  } catch (err) {
    $("#archive-list").replaceChildren(h("li", { class: "empty" }, icon("inbox"), h("strong", {}, "Couldn't load the archive"), h("span", {}, err.message)));
  }
}

// ---------- Views ----------

const VIEWS = {
  queue: ["Support queue", "Sorted by urgency: highest priority first, then oldest."],
  users: ["Users and roles", "Promote teammates to support staff. You can't remove your own admin role."],
  activity: ["Activity log", "Every change to tickets and roles, with who made it. Newest first."],
  archive: ["Archive", "Deleted permanently after 30 days, with all messages and images."],
};

function route() {
  const view = { "#users": "users", "#activity": "activity", "#archive": "archive" }[location.hash] || "queue";
  for (const v of Object.keys(VIEWS)) {
    $(`#${v}-view`).hidden = v !== view;
    $(`#nav-${v}`).toggleAttribute("aria-current", v === view);
  }
  $(`#nav-${view}`).setAttribute("aria-current", "page");
  $(".seg").dataset.view = view;
  [$("#view-title").textContent, $("#view-sub").textContent] = VIEWS[view];
  if (view === "users") renderUsers();
  if (view === "archive") loadArchive();
  if (view === "activity") {
    if (!activity.loaded) loadActivity();
    startActivityLive();
  } else {
    activity.live?.stop();
  }
}

// ---------- Start ----------

me = await guard("admin");
setupHeader(me);
initShell();
setupDrawer(drawer);
followBottom(scroller());
drawer.addEventListener("close", () => { stopChat(); opening = null; });
$("#drawer-more").addEventListener("click", () => { if (current && !current.archived_at) moreActions(current); });
Object.values(filters).forEach(el => el.addEventListener("input", () => { queuePages.reset(); renderQueue(false); }));
window.addEventListener("hashchange", route);
let wasOffline = !navigator.onLine;
watchConnection(online => {
  if (online && wasOffline) { loadQueue(); loadUsers(); }
  wasOffline = !online;
});
route();
await loadUsers();
loadQueue();
