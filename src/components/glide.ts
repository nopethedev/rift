// Keeps the selected element on screen for keyboard / remote navigation.
//
// `scrollIntoView({ behavior: "smooth" })` restarts its animation on every call, so while an arrow key is held down the
// row never catches up and the selection runs off the screen. This is one animation loop that chases whatever is
// selected right now: moving the selection only changes the target. The target is re-read every frame, because a
// neighbouring card may still be shrinking back from its 16:9 preview.

const TAU_MS = 60; // time constant of the chase: ~95% of the way after 180 ms
const SETTLE_MS = 450; // keep following for this long, longer than the card's width transition

let frame = 0;
let target: HTMLElement | null = null;
let instant = false;
let started = 0;
let last = 0;
let listening = false;

/** Scroll offset that brings [start, end] into a viewport of `size`, moving as little as possible. `margin` is kept free on both sides. */
export function nearestOffset(current: number, start: number, end: number, size: number, marginStart: number, marginEnd: number, max: number): number {
  let want = current;
  if (end > size - marginEnd) want = current + end - (size - marginEnd);
  if (start - (want - current) < marginStart) want = current + start - marginStart; // the start edge wins when both can't fit
  return Math.min(Math.max(0, want), Math.max(0, max));
}

/** Next position on the way to `want`: a fraction of the distance, at least one pixel so rounding can't stall it. */
export function chase(current: number, want: number, dt: number): number {
  const d = want - current;
  if (Math.abs(d) <= 1) return want;
  const step = d * (1 - Math.exp(-dt / TAU_MS));
  return current + (Math.abs(step) < 1 ? Math.sign(d) : step);
}

export function stopGlide() {
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  target = null;
}

function wantedY(el: HTMLElement): number {
  if (el.closest("[data-hero]")) return 0; // the hero always shows completely
  const r = el.getBoundingClientRect();
  const margin = el.hasAttribute("data-card") ? innerHeight * 0.28 : 96; // cards keep their row title and the next row in view
  return nearestOffset(scrollY, r.top, r.bottom, innerHeight, margin, margin, document.documentElement.scrollHeight - innerHeight);
}

function step(now: number) {
  frame = 0;
  const el = target;
  if (!el?.isConnected) { target = null; return; }
  const dt = Math.min(50, Math.max(1, now - last));
  last = now;

  // read everything first, then write
  const row = el.closest<HTMLElement>("[data-row]");
  const y = scrollY;
  const wantY = wantedY(el);
  let x = 0, wantX = 0;
  if (row) {
    const r = el.getBoundingClientRect(), box = row.getBoundingClientRect();
    x = row.scrollLeft;
    // Watch rows keep the selected card at the left edge (it grows to the right); other carousels centre it.
    const off = row.dataset.anchor === "start" ? r.left - box.left - (parseFloat(getComputedStyle(row).paddingLeft) || 0) : (r.left + r.right) / 2 - (box.left + box.right) / 2;
    wantX = Math.min(Math.max(0, x + off), row.scrollWidth - row.clientWidth);
  }
  const dx = Math.abs(wantX - x), dy = Math.abs(wantY - y);
  if (row && dx >= 1) row.scrollTo({ left: instant ? wantX : chase(x, wantX, dt), behavior: "instant" });
  if (dy >= 1) window.scrollTo({ top: instant ? wantY : chase(y, wantY, dt), behavior: "instant" });
  if (dx < 1 && dy < 1 && now - started > SETTLE_MS) { target = null; return; }
  if (now - started > 3000) { target = null; return; }
  frame = requestAnimationFrame(step);
}

/** Bring `el` into view and keep it there until it settles. `jump` skips the animation. */
export function glideTo(el: HTMLElement, jump = false) {
  if (!listening) {
    listening = true;
    // The user's own scrolling always wins.
    for (const type of ["wheel", "touchstart", "pointerdown"]) window.addEventListener(type, stopGlide, { passive: true });
  }
  target = el;
  instant = jump || matchMedia("(prefers-reduced-motion: reduce)").matches;
  started = performance.now();
  if (!frame) { last = started; frame = requestAnimationFrame(step); }
}

/** Scroll the page back to the top (the selection moved from the content up to the fixed bar). */
export function glideToTop() {
  stopGlide();
  if (scrollY > 0) window.scrollTo({ top: 0, behavior: "smooth" });
}
