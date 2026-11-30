// Settings page: theme, mode, text size, and notifications. Stored on this device.
import {
  $, guard, h, homeFor, initShell, loadPush, pushOffered, setupHeader, switchStyle, switchTheme, togglePush, watchConnection,
} from "./app.js";

const THEMES = [ // [id, name, description]; each has a light and a dark version
  ["classic", "Classic", "The original look"],
  ["glass", "Glass", "Frosted panels"],
  ["paper", "Paper", "Warm, editorial"],
  ["bold", "Bold", "Hard edges, high contrast"],
  ["soft", "Soft", "Rounded and calm"],
];

/** A tiny page drawn with the theme's own tokens: light version on the left, dark on the right. */
const mock = (style, mode) => h("span", { class: "theme-preview", "data-preview": mode, "data-preview-style": style === "classic" ? null : style },
  h("span", { class: "tp-bar" }),
  h("span", { class: "tp-card" }, h("span", { class: "tp-title" }, "Aa"), h("span", { class: "tp-line" }), h("span", { class: "tp-line short" })),
  h("span", { class: "tp-pill" }));

$("#theme-choices").replaceChildren(...THEMES.map(([id, name, blurb]) => h("label", { class: "choice" },
  h("input", { type: "radio", name: "style", value: id }),
  h("span", { class: "theme-preview tp-split", "aria-hidden": "true" }, mock(id, "light"), mock(id, "dark")),
  h("span", { class: "choice-label" }, name, h("small", {}, blurb)))));

const check = (name, value) => { for (const r of document.getElementsByName(name)) r.checked = r.value === value; };
const show = () => {
  check("style", localStorage.getItem("style") || "classic");
  check("mode", localStorage.getItem("theme") || "system"); // the "theme" key holds the mode
  check("text", localStorage.getItem("textSize") || "default");
};

for (const r of document.getElementsByName("style")) r.addEventListener("change", () => switchStyle(r.value, r.closest(".choice")));
for (const r of document.getElementsByName("mode")) r.addEventListener("change", () => switchTheme(r.value, r.closest(".choice")));
for (const r of document.getElementsByName("text")) r.addEventListener("change", () => window.setTextSize(r.value));
document.addEventListener("themechange", show); // also changed from the account menu or another tab
window.addEventListener("storage", e => { if (e.key === "textSize") show(); });
show();

// ---------- Start ----------

const me = await guard();
setupHeader(me);
initShell();
watchConnection();
const home = homeFor(me.role);
$("#home-link").href = home;
$("#back-link").href = home;
$("#back-link").textContent = me.role === "admin" ? "Back to queue" : "Back to tickets";

if (pushOffered(me)) { // notifications are for ticket owners (AI answers, IT replies)
  $("#notify-section").hidden = false;
  const sw = $("#push-switch");
  sw.addEventListener("click", () => togglePush(sw));
  const push = await loadPush();
  sw.setAttribute("aria-checked", String(!!push?.pushEnabled()));
  $("#push-hint").textContent = push ? await push.unsupportedReason() || "" : "Notifications couldn't load. Check your connection and reload.";
}
