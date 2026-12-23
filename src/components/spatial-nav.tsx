"use client";
import { useEffect } from "react";
import { type Box, type Dir, pickNext } from "@/lib/spatial";
import { TV_UA } from "@/lib/trailer-policy";
import { glideTo, glideToTop } from "./glide";

const KEY_DIR: Record<string, Dir> = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };
/** Remote "back" buttons: generic, Tizen (10009), webOS (461), Android TV (4). */
const BACK_KEY = new Set(["BrowserBack", "GoBack", "XF86Back"]);
const BACK_CODE = new Set([10009, 461]);
const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex], [data-focusable]';

export const TV_STORAGE_KEY = "rift.tv";
export const isTvMode = () => document.documentElement.classList.contains("tv");
export function setTvMode(on: boolean) {
  document.documentElement.classList.toggle("tv", on);
  try { on ? localStorage.setItem(TV_STORAGE_KEY, "1") : localStorage.removeItem(TV_STORAGE_KEY); } catch { /* private mode */ }
  // The server needs to know too: on a TV, Watch opens without asking which app.
  document.cookie = `rift_tv=${on ? "1; Max-Age=31536000" : "; Max-Age=0"}; path=/; SameSite=Lax`;
}

/** Bars and panels that stay put while the page scrolls. */
const FIXED = "nav, [data-fixed]";
/** A held key repeats ~30 times a second; moving that fast is unreadable and more than a TV can draw. */
const REPEAT_MS = 70;

/** Cheap test on attributes only; `shown` below asks for the style and runs on the chosen element alone. */
const maybeFocusable = (el: HTMLElement) =>
  !el.hasAttribute("disabled") && !(el.getAttribute("tabindex") === "-1" && !el.hasAttribute("data-focusable")) && !(el instanceof HTMLInputElement && el.type === "hidden");
const shown = (el: HTMLElement) => {
  if (el.closest('[inert], [aria-hidden="true"]')) return false;
  const s = getComputedStyle(el);
  return s.visibility !== "hidden" && s.display !== "none";
};
const usable = (el: HTMLElement) => { const r = el.getBoundingClientRect(); return maybeFocusable(el) && r.width >= 2 && r.height >= 2 && shown(el); };

interface Candidate { el: HTMLElement; box: Box }

function candidates(active: Element | null): Candidate[] {
  // An open modal traps navigation.
  const modals = document.querySelectorAll<HTMLElement>('[aria-modal="true"]');
  const scope: ParentNode = modals.length ? modals[modals.length - 1] : document;
  // The buttons of an expanded card are only part of the grid while focus is inside that card (reach them with Down).
  const activeRoot = active?.closest("[data-card-root]") ?? null;
  const activeRow = active?.closest("[data-row]") ?? null;
  const lanes = new Map<Element, { left: number; right: number }>();
  const out: Candidate[] = [];
  for (const el of scope.querySelectorAll<HTMLElement>(FOCUSABLE)) {
    if (!maybeFocusable(el)) continue;
    const actions = el.closest("[data-card-actions]");
    if (actions && actions.closest("[data-card-root]") !== activeRoot) continue;
    const { left, top, right, bottom } = el.getBoundingClientRect();
    if (right - left < 2 || bottom - top < 2) continue;
    // Only other carousels count as one wide line; inside the current one, Up/Down stay within the selected card.
    const own = el.closest("[data-row]");
    const row = own === activeRow ? null : own;
    let lane = row ? lanes.get(row) : undefined;
    if (row && !lane) { const r = row.getBoundingClientRect(); lane = { left: r.left, right: r.right }; lanes.set(row, lane); }
    out.push({ el, box: { left, top, right, bottom, lane } });
  }
  return out;
}

/** Best visible candidate in that direction. */
function pick(from: Box, pool: Candidate[], dir: Dir): HTMLElement | null {
  let left = pool;
  for (;;) {
    const i = pickNext(from, left.map((c) => c.box), dir);
    if (i < 0) return null;
    if (shown(left[i].el)) return left[i].el;
    left = left.filter((_, n) => n !== i);
  }
}

function findNext(active: HTMLElement, list: Candidate[], dir: Dir): HTMLElement | null {
  const from = boxOf(active);
  const others = list.filter((c) => c.el !== active);
  const row = active.closest("[data-row]");
  if (dir === "left" || dir === "right") {
    // In a carousel, only move to things on the same line; at the end of the row stay there.
    return pick(from, row ? others.filter((c) => c.box.top < from.bottom && c.box.bottom > from.top) : others, dir);
  }
  // Up / down. A fixed bar covers the page, so by distance it is always "closer" than content that is scrolled out of
  // view (this is how the hero got lost). Walk through the content first and leave it only at its very end.
  const bar = active.closest(FIXED);
  if (!bar) {
    const next = pick(from, others.filter((c) => !c.el.closest(FIXED)), dir);
    if (next) return entry(next, active);
    const fixed = pick(from, others, dir);
    if (dir === "up" && fixed) glideToTop();
    return fixed;
  }
  return pick(from, others.filter((c) => c.el.closest(FIXED) === bar), dir) ?? pick(from, others.filter((c) => inView(c.el)), dir) ?? pick(from, others, dir);
}

/** Coming into the hero from outside selects its main button, whatever the column. */
function entry(next: HTMLElement, active: HTMLElement): HTMLElement {
  const hero = next.closest("[data-hero]");
  return (hero && !hero.contains(active) && hero.querySelector<HTMLElement>("[data-autofocus]")) || next;
}

/** Previous / next card of the same carousel, by order instead of by measuring the page: this is what a held key runs. */
function siblingCard(active: HTMLElement | null, dir: Dir): HTMLElement | null | undefined {
  if ((dir !== "left" && dir !== "right") || !active?.hasAttribute("data-card")) return undefined;
  const row = active.closest("[data-row]");
  if (!row) return undefined;
  const cards = [...row.querySelectorAll<HTMLElement>("a[data-card], button[data-card]")];
  const i = cards.indexOf(active);
  return i < 0 ? undefined : cards[i + (dir === "right" ? 1 : -1)] ?? null;
}

const boxOf = (el: Element): Box => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; };

/** Whether the focused element wants this arrow key for itself (text caret, native slider, dropdown…). */
function ownsKey(el: Element | null, dir: Dir): boolean {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || (el as HTMLElement).isContentEditable) return true;
  if (el instanceof HTMLInputElement) {
    const t = el.type;
    if (t === "range") return dir === "left" || dir === "right";
    if (t === "number") return dir === "up" || dir === "down" || dir === "left" || dir === "right";
    if (["text", "search", "email", "password", "url", "tel"].includes(t)) {
      if (dir === "up" || dir === "down") return false;
      // Let the caret move; hand over once it sits at the edge so you can leave the field.
      const atStart = el.selectionStart === 0 && el.selectionEnd === 0;
      const atEnd = el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
      return dir === "left" ? !atStart : !atEnd;
    }
  }
  return false;
}

/** Nearest ancestor (inside the page) that scrolls vertically on its own: a dialog, a side panel, a menu. */
function ownScroller(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    if (p.scrollHeight > p.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(p).overflowY)) return p;
  }
  return null;
}

function focusEl(el: HTMLElement, jump = false) {
  el.focus({ preventScroll: true });
  if (el.closest("nav, [data-player-ui]")) return; // these never need scrolling
  if (el.closest(FIXED) || (!el.closest("[data-row]") && ownScroller(el))) {
    el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: jump ? "instant" : "smooth" });
    return;
  }
  glideTo(el, jump);
}

/* ---- going back puts the selection on the card you left ---- */

interface Spot { href: string; row: string | null }
const spots = new Map<string, Spot>();
const pageKey = () => location.pathname + location.search;
const rowTitle = (el: Element) => el.closest("[data-row]")?.getAttribute("data-row") || null;

function findSpot(s: Spot): HTMLElement | null {
  const links = [...document.querySelectorAll<HTMLElement>("main a[href]")].filter((a) => a.getAttribute("href") === s.href);
  return links.find((a) => rowTitle(a) === s.row) ?? null;
}

/** Arrow-key / D-pad navigation for the whole app (TV remotes send arrow keys + Enter). Mounted once in the root layout. */
export function SpatialNav() {
  useEffect(() => {
    // TV browsers get the 10-foot UI automatically; anyone can toggle it from the account menu or with ?tv=1 / ?tv=0.
    const q = new URLSearchParams(location.search).get("tv");
    let stored = false;
    try { stored = localStorage.getItem(TV_STORAGE_KEY) === "1"; } catch { /* ignore */ }
    if (q === "0") setTvMode(false);
    else if (stored) setTvMode(true); // also refreshes the cookie
    else if (q === "1" || TV_UA.test(navigator.userAgent)) document.documentElement.classList.add("tv");

    let keyboard = false; // the last input was a key: only then is there a selection worth restoring
    let lastMove = 0;
    let restoring = 0;

    const onFocus = (e: FocusEvent) => {
      const a = (e.target as HTMLElement | null)?.closest?.<HTMLElement>("main a[href]");
      if (a) spots.set(pageKey(), { href: a.getAttribute("href")!, row: rowTitle(a) });
    };
    const onPointer = () => { keyboard = false; restoring++; };
    const onPop = () => {
      const spot = keyboard ? spots.get(pageKey()) : undefined;
      const run = ++restoring;
      if (!spot) return;
      const until = performance.now() + 4000; // rows stream in one after the other
      const look = () => {
        if (run !== restoring) return;
        const el = findSpot(spot);
        if (el && usable(el)) { focusEl(el, true); return; }
        if (performance.now() < until) setTimeout(look, 60);
      };
      setTimeout(look, 60);
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return;
      keyboard = true;

      if (BACK_KEY.has(e.key) || BACK_CODE.has(e.keyCode) || (e.key === "Backspace" && isTvMode() && !ownsText(document.activeElement))) {
        e.preventDefault();
        history.back();
        return;
      }

      const active = document.activeElement as HTMLElement | null;
      // "/" jumps to the search box, like on most sites.
      if (e.key === "/" && !ownsText(active) && !document.querySelector('[aria-modal="true"]')) {
        const box = [...document.querySelectorAll<HTMLElement>("[data-search]")].find(usable);
        if (box) { e.preventDefault(); if (box instanceof HTMLInputElement) box.focus(); else box.click(); return; }
      }
      // Remote "OK" on non-native focusables.
      if ((e.key === "Enter" || e.key === " ") && active?.hasAttribute("data-focusable") && !active.matches("a,button,input,select,textarea,summary")) {
        e.preventDefault();
        active.click();
        return;
      }

      const dir = KEY_DIR[e.key];
      if (!dir || e.shiftKey) return;
      if (ownsKey(active, dir)) return;
      restoring++; // moving on by hand cancels a pending restore

      if (e.repeat && e.timeStamp - lastMove < REPEAT_MS) { e.preventDefault(); return; }
      lastMove = e.timeStamp;

      const sibling = siblingCard(active, dir);
      if (sibling !== undefined && !(sibling === null && dir === "left")) {
        e.preventDefault();
        if (sibling) focusEl(sibling);
        return;
      }

      // An expanded card (a selected card, after a moment): Down enters its buttons, Up leaves them back to the card.
      const root = active?.closest<HTMLElement>("[data-card-root]");
      if (root && root.hasAttribute("data-expanded")) {
        if (dir === "down" && active?.hasAttribute("data-card")) {
          const first = [...root.querySelectorAll<HTMLElement>("[data-card-actions] " + FOCUSABLE.split(", ").join(", [data-card-actions] "))].find(usable);
          if (first) { e.preventDefault(); first.focus({ preventScroll: true }); return; }
        }
        if (dir === "up" && active?.closest("[data-card-actions]")) {
          const card = root.querySelector<HTMLElement>("[data-card]");
          if (card) { e.preventDefault(); card.focus({ preventScroll: true }); return; }
        }
      }

      const list = candidates(active);
      if (!list.length) return;

      e.preventDefault();
      if (!active || !list.some((c) => c.el === active)) {
        // Nothing (valid) focused yet: start at the page's primary action if it is on screen, else the first thing that is.
        const all = list.map((c) => c.el).filter(shown);
        const start = all.find((el) => el.hasAttribute("data-autofocus") && inView(el)) ?? all.find((el) => el.closest("main") && inView(el)) ?? all.find(inView) ?? all[0];
        if (start) focusEl(start);
        return;
      }
      const next = findNext(active, list, dir);
      if (next) focusEl(next);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("focusin", onFocus);
    window.addEventListener("pointerdown", onPointer, { passive: true });
    window.addEventListener("popstate", onPop);
    return () => {
      restoring++;
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("focusin", onFocus);
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("popstate", onPop);
    };
  }, []);
  return null;
}

const ownsText = (el: Element | null) => !!el && (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit", "range"].includes(el.type)) || (el as HTMLElement).isContentEditable);
const inView = (el: HTMLElement) => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth; };
