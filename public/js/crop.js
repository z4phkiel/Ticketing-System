// Profile photo cropper: drag to move; pinch, scroll, the slider or +/- to zoom; twist or Rotate to turn; inside a round frame.
// cropPhoto(file) resolves to a 256x256 JPEG data URL (photo metadata such as GPS is dropped), or null if cancelled.
import { choose, h, icon } from "./app.js";

const OUT = 256;   // saved size, matches the server's avatar limit
const VIEW = 1280; // longest side of the on-screen copy; the saved crop is drawn from the full photo

export async function cropPhoto(file) {
  if (!file.type.startsWith("image/")) throw new Error("Please choose an image file.");
  if (file.size > 15e6) throw new Error("That image is over 15 MB. Please choose a smaller one.");
  let photo;
  try {
    photo = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new Error("That file couldn't be read as an image.");
  }
  try {
    return await crop(photo);
  } finally {
    photo.close();
  }
}

async function crop(photo) {
  const fit = Math.min(1, VIEW / Math.max(photo.width, photo.height));
  const iw = Math.round(photo.width * fit), ih = Math.round(photo.height * fit);
  const view = Object.assign(document.createElement("canvas"), { width: iw, height: ih });
  view.style.width = `${iw}px`;
  view.style.height = `${ih}px`;
  view.getContext("2d").drawImage(photo, 0, 0, iw, ih);

  const ring = h("span", { class: "crop-ring", "aria-hidden": "true" });
  const stage = h("div", { class: "crop-stage", tabindex: "0", role: "group",
    "aria-label": "Photo position. Arrow keys move it, plus and minus zoom, R rotates, 0 resets." }, view, ring);
  const zoom = h("input", { type: "range", min: "0", max: "1000", step: "1", "aria-label": "Zoom" });
  const less = h("button", { class: "btn btn-ghost btn-icon crop-step", type: "button", "aria-label": "Zoom out" }, "−");
  const more = h("button", { class: "btn btn-ghost btn-icon crop-step", type: "button", "aria-label": "Zoom in" }, "+");
  const rotateBtn = h("button", { class: "btn btn-secondary", type: "button" }, icon("rotate"), "Rotate");
  const reset = h("button", { class: "link-btn", type: "button" }, "Reset");
  const result = choose({
    title: "Crop your photo",
    text: "Drag to move it. Pinch or scroll to zoom. Twist with two fingers, or use Rotate, to turn it.",
    body: h("div", { class: "crop" }, stage, h("div", { class: "crop-zoom" }, less, zoom, more), h("div", { class: "crop-tools" }, rotateBtn, reset)),
    buttons: [{ label: "Save photo", value: "save" }, { label: "Cancel", value: "", cls: "btn-ghost" }],
  });

  // State in stage pixels: the photo's centre (cx, cy), zoom s (stage px per photo px) and angle a (radians).
  // The crop is the square the ring sits in.
  const S = stage.clientWidth, M = ring.offsetLeft, C = S - 2 * M, mid = S / 2, QUARTER = Math.PI / 2;
  const fill = t => C * (Math.abs(Math.cos(t)) + Math.abs(Math.sin(t))) / Math.min(iw, ih); // zoom that fills the frame at angle t
  const minS = C / Math.hypot(iw, ih), maxS = fill(0) * 6; // from "whole photo fits at any angle" to 6x the fill zoom
  let s, a = 0, cx, cy;
  const rot = ([x, y], t) => [x * Math.cos(t) - y * Math.sin(t), x * Math.sin(t) + y * Math.cos(t)];
  const corners = [[M, M], [M + C, M], [M, M + C], [M + C, M + C]];
  const clamp = (v, [lo, hi]) => Math.min(hi, Math.max(lo, v));
  const rubber = d => (1 - 1 / (d * 0.55 / C + 1)) * C; // resistance past the edge, like iOS
  const band = (v, [lo, hi]) => (v < lo ? lo - rubber(lo - v) : v > hi ? hi + rubber(v - hi) : v);
  // Where the centre may be, measured along the photo's own (rotated) sides: covering the frame when the photo is
  // big enough, otherwise staying inside it. Each side is independent, so clamping and the rubber band stay simple.
  const ranges = () => {
    const q = corners.map(p => rot(p, -a));
    return [[0, iw], [1, ih]].map(([i, len]) => {
      const lo = Math.min(...q.map(p => p[i])), hi = Math.max(...q.map(p => p[i])), half = s * len / 2;
      return [Math.min(hi - half, lo + half), Math.max(hi - half, lo + half)];
    });
  };
  const placed = f => { const r = ranges(), q = rot([cx, cy], -a); return rot([f(q[0], r[0]), f(q[1], r[1])], a); };

  const draw = animate => { // no tween while a finger or the slider is held; ease back into place after
    stage.classList.toggle("settling", animate);
    const [x, y] = placed(band);
    view.style.transform = `translate(${x}px, ${y}px) rotate(${a}rad) scale(${s}) translate(${-iw / 2}px, ${-ih / 2}px)`;
    zoom.value = String(Math.round(1000 * Math.log(s / minS) / Math.log(maxS / minS)));
  };
  const settle = animate => { [cx, cy] = placed(clamp); draw(animate); };
  const zoomTo = (next, fx = mid, fy = mid) => { // keeps the point under the fingers / pointer still
    next = clamp(next, [minS, maxS]);
    cx = fx + (cx - fx) * next / s;
    cy = fy + (cy - fy) * next / s;
    s = next;
  };
  const filled = () => s >= fill(a) * 0.999;
  const refill = (fx = mid, fy = mid) => { if (s < fill(a)) zoomTo(fill(a), fx, fy); }; // zoom in just enough to leave no gap
  const turn = (d, fx = mid, fy = mid) => { // rotates about a point
    const [dx, dy] = rot([cx - fx, cy - fy], d);
    cx = fx + dx;
    cy = fy + dy;
    a += d;
  };
  const quarter = dir => { // next quarter turn; a photo that filled the frame keeps filling it
    const was = filled();
    turn((dir > 0 ? Math.floor(a / QUARTER + 1e-6) + 1 : Math.ceil(a / QUARTER - 1e-6) - 1) * QUARTER - a);
    if (was) refill();
  };
  const straighten = () => { const q = Math.round(a / QUARTER) * QUARTER; if (Math.abs(a - q) < Math.PI / 30) turn(q - a); }; // within 6 degrees
  const home = () => { a = Math.round(a / (4 * QUARTER)) * 4 * QUARTER; s = fill(0); cx = cy = mid; }; // upright again, the short way round
  home();
  draw(false);

  // One pointer drags; two pinch, twist and drag together. Pointer capture keeps a drag that ends outside the window
  // from closing it.
  const points = new Map();
  // keepFilled: the photo filled the frame when the second finger landed. Real fingers never hold a steady spread,
  // so every twist carries a small pinch; the frame stays filled unless the fingers clearly pinch out (pinch < 0.9).
  let last = null, twisted = false, keepFilled = false, pinch = 1;
  const local = e => { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const gesture = () => {
    const p = [...points.values()];
    const g = { x: p.reduce((t, q) => t + q.x, 0) / p.length, y: p.reduce((t, q) => t + q.y, 0) / p.length, d: 0, t: 0 };
    if (p.length > 1) { g.d = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y); g.t = Math.atan2(p[1].y - p[0].y, p[1].x - p[0].x); }
    return g;
  };
  stage.addEventListener("pointerdown", e => {
    if (points.size === 2) return; // ignore a third finger
    try { stage.setPointerCapture(e.pointerId); } catch { /* synthetic events have no capture */ }
    if (!points.size) twisted = false;
    points.set(e.pointerId, local(e));
    if (points.size === 2) { keepFilled = filled(); pinch = 1; }
    last = gesture();
    stage.classList.add("dragging");
  });
  stage.addEventListener("pointermove", e => {
    if (!points.has(e.pointerId)) return;
    points.set(e.pointerId, local(e));
    const g = gesture();
    if (g.d && last.d) {
      const dt = Math.atan2(Math.sin(g.t - last.t), Math.cos(g.t - last.t)); // shortest way round
      if (dt) { turn(dt, g.x, g.y); twisted = true; }
      pinch *= g.d / last.d;
      zoomTo(s * g.d / last.d, g.x, g.y);
      if (keepFilled && pinch > 0.9) refill(g.x, g.y);
    }
    cx += g.x - last.x;
    cy += g.y - last.y;
    last = g;
    draw(false);
  });
  const lift = e => {
    if (!points.delete(e.pointerId)) return;
    last = points.size ? gesture() : null;
    if (points.size) return;
    stage.classList.remove("dragging");
    if (twisted) straighten(); // a pinch nearly always twists a little by accident
    settle(true);
  };
  stage.addEventListener("pointerup", lift);
  stage.addEventListener("pointercancel", lift);
  stage.addEventListener("wheel", e => {
    e.preventDefault();
    const p = local(e);
    zoomTo(s * Math.exp(-e.deltaY * 0.0015), p.x, p.y);
    settle(true);
  }, { passive: false });

  zoom.addEventListener("input", () => { zoomTo(minS * (maxS / minS) ** (zoom.value / 1000)); settle(false); });
  less.addEventListener("click", () => { zoomTo(s / 1.25); settle(true); });
  more.addEventListener("click", () => { zoomTo(s * 1.25); settle(true); });
  rotateBtn.addEventListener("click", () => { quarter(1); settle(true); });
  reset.addEventListener("click", () => { home(); settle(true); });
  stage.addEventListener("keydown", e => { // keyboard changes are instant: no animation on key presses
    const step = e.shiftKey ? 32 : 8;
    const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (move) { cx += move[0]; cy += move[1]; } else if (e.key === "+" || e.key === "=") zoomTo(s * 1.25);
    else if (e.key === "-") zoomTo(s / 1.25);
    else if (e.key === "r" || e.key === "R") quarter(e.shiftKey ? -1 : 1);
    else if (e.key === "0") home();
    else return;
    e.preventDefault();
    settle(false);
  });

  if (await result !== "save") return null;
  const canvas = Object.assign(document.createElement("canvas"), { width: OUT, height: OUT });
  const g = canvas.getContext("2d");
  g.fillStyle = "#fff"; // empty space and transparent PNGs become white in a JPEG
  g.fillRect(0, 0, OUT, OUT);
  g.imageSmoothingQuality = "high";
  const k = OUT / C; // the frame's corner is (M, M) on screen and (0, 0) in the saved image
  g.translate((cx - M) * k, (cy - M) * k);
  g.rotate(a);
  g.scale(s * k, s * k);
  g.drawImage(photo, -iw / 2, -ih / 2, iw, ih); // full-resolution photo, same framing
  return canvas.toDataURL("image/jpeg", 0.85);
}
