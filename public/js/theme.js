// Applies the saved theme, mode and text size before the page draws, so the page never flashes the wrong look.
// Loaded as a normal blocking script in <head>; app.js and the settings page call window.setTheme / setStyle / setTextSize.
// Theme (the look: Classic, Glass, ...) and mode (light or dark) are separate: every theme has a light and a dark version.
(() => {
  const root = document.documentElement;
  const media = matchMedia("(prefers-color-scheme: dark)");
  const BAR = { // theme -> browser bar colour [light, dark]
    classic: ["#2563EB", "#0B1220"], glass: ["#6366F1", "#1E1B4B"], paper: ["#F6F1E7", "#1C1814"],
    bold: ["#FFD23F", "#0F0F0F"], soft: ["#F4F1FB", "#17151F"],
  };
  const get = key => localStorage.getItem(key);
  if (BAR[get("theme")]) { localStorage.setItem("style", get("theme")); localStorage.removeItem("theme"); } // "theme" briefly held "glass"
  const apply = () => {
    const mode = ["light", "dark"].includes(get("theme")) ? get("theme") : media.matches ? "dark" : "light"; // nothing saved = follow the device
    const style = BAR[get("style")] ? get("style") : "classic";
    root.dataset.theme = mode; // the attribute name predates themes: it holds the mode
    if (style === "classic") delete root.dataset.style; else root.dataset.style = style;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", BAR[style][mode === "dark" ? 1 : 0]);
    document.dispatchEvent(new CustomEvent("themechange", { detail: { dark: mode === "dark", mode, style } }));
  };
  const applyText = () => { // small, large or larger; nothing = default
    const size = get("textSize");
    if (size) root.dataset.text = size; else delete root.dataset.text;
  };
  apply();
  applyText();
  media.addEventListener("change", () => { if (!get("theme")) apply(); });
  // another tab changed a setting: follow it
  window.addEventListener("storage", e => { if (e.key === "theme" || e.key === "style") apply(); if (e.key === "textSize") applyText(); });
  // mode: true/false (the dark mode switches) or "light", "dark", "system"
  window.setTheme = t => {
    t = t === true ? "dark" : t === false ? "light" : t;
    if (t === "light" || t === "dark") localStorage.setItem("theme", t); else localStorage.removeItem("theme");
    apply();
  };
  window.setStyle = s => { // "classic", "glass", "paper", "bold", "soft"
    if (BAR[s] && s !== "classic") localStorage.setItem("style", s); else localStorage.removeItem("style");
    apply();
  };
  window.setTextSize = size => {
    if (["small", "large", "larger"].includes(size)) localStorage.setItem("textSize", size); else localStorage.removeItem("textSize");
    applyText();
  };
})();
