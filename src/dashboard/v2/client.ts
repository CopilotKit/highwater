/// <reference lib="dom" />
import { createHash } from "node:crypto";

/**
* v2's one script, served same-origin at CLIENT_SRC (the CSP allows 'self' only, never inline). Progressive
* enhancement: every control is a plain link that works without it.
*
* - The control row (.ctl: month, grain, basis) sticks under the top bar; the script measures the bar (--toph) and
*   marks the row .stuck once it is, for its shadow.
* - A link in the row (‹ prev, the month list, next ›, Daily/Weekly/Monthly, Accrued/Cash) fetches the same
*   server-rendered page and swaps <main id="main"> in place: every chart, KPI and list redraws, what is at the top
*   of the view stays where it was (keepAnchor, not the raw scroll position), any open <details> (Excluded, table
*   views) are kept, the URL is pushed (back and forward swap too), and
*   #hw-live announces the period. Sorts and "Show all" are URL parameters, which the links already keep.
* - ← and → step a month back and forward, unless focus is in a field.
* - Anything unexpected (a redirect to sign in, an error, no #main) falls back to a normal page load.
* Each swap is logged to the console as `highwater month_swap {href, why, ms, shown}`; the server logs the fetch as
* `web_page` with `via: "swap"` (the X-Highwater-Swap header). After a swap it fires `highwater:swap` on document.
*
* It is written as one self-contained function: its source text is the script (no imports, no outer names).
*/
export function monthSwitch(): void {
  const SWAP_HEADER = "X-Highwater-Swap";
  const log = (event: string, detail: Record<string, unknown>) => console.info(`highwater ${event}`, JSON.stringify(detail));
  const main = () => document.getElementById("main");
  const live = () => document.getElementById("hw-live");
  const topBar = document.querySelector<HTMLElement>(".top");
  const topHeight = () => (topBar ? topBar.offsetHeight : 0);
  let inflight: AbortController | null = null;

  const measure = () => document.documentElement.style.setProperty("--toph", `${topHeight()}px`);
  const markStuck = () => {
    const bar = document.querySelector<HTMLElement>(".ctl");
    if (bar) bar.classList.toggle("stuck", window.scrollY > 0 && bar.getBoundingClientRect().top <= topHeight() + 0.5);
  };
  let queued = false;
  const onScroll = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      markStuck();
    });
  };

  /** A stable key per <details> in main (not the month list): its nearest id'd ancestor, its class, its place. */
  const detailsKeys = (root: HTMLElement) => {
    const seen = new Map<string, number>();
    return Array.from(root.querySelectorAll("details"))
      .filter((d) => !d.closest(".mnav"))
      .map((d) => {
        const base = `${d.parentElement?.closest("[id]")?.id ?? ""}|${d.className}`;
        const n = seen.get(base) ?? 0;
        seen.set(base, n + 1);
        return { d, key: `${base}#${n}` };
      });
  };
  const periodOf = (root: ParentNode) => root.querySelector(".mnav summary")?.textContent?.trim() ?? "";

  /**
   * What is at the top of the view: the id'd elements in main (outside the control row) whose bottom is below the
   * sticky row, in page order, and where each one's top is in the view. A swap puts the first of them the new page
   * still has back at the same place, so a section above it that only one month has (the current month's close-up
   * card) never moves what is being read.
   */
  const anchorsOf = (root: HTMLElement): { id: string; top: number }[] => {
    const bar = root.querySelector<HTMLElement>(".ctl");
    const line = bar ? bar.getBoundingClientRect().bottom : topHeight();
    return Array.from(root.querySelectorAll<HTMLElement>("[id]"))
      .filter((e) => !e.closest(".ctl") && e.getBoundingClientRect().bottom > line)
      .map((e) => ({ id: e.id, top: e.getBoundingClientRect().top }));
  };

  /**
   * Scroll so the first of `anchors` the page has is where it was in the view. When the new page is too short for
   * that, main gets just enough room at its end (min-height, cleared on the next swap): the browser would otherwise
   * clamp the scroll and move everything. Returns the anchor used and how far it had drifted.
   */
  const keepAnchor = (region: HTMLElement, anchors: { id: string; top: number }[]): { id: string | null; drift: number } => {
    const a = anchors.find((x) => document.getElementById(x.id));
    const el = a ? document.getElementById(a.id) : null;
    if (!a || !el) return { id: null, drift: 0 };
    const drift = el.getBoundingClientRect().top - a.top;
    const target = window.scrollY + drift;
    const room = target - (document.documentElement.scrollHeight - window.innerHeight);
    if (room > 0) region.style.minHeight = `${region.offsetHeight + Math.ceil(room)}px`;
    if (drift) window.scrollTo(0, target);
    return { id: a.id, drift };
  };

  async function go(href: string, how: { push: boolean; focus: string | null; why: string }): Promise<void> {
    const region = main();
    if (!region) {
      location.assign(href);
      return;
    }
    inflight?.abort();
    const ctrl = new AbortController();
    inflight = ctrl;
    const y = window.scrollY;
    const anchors = y > 0 ? anchorsOf(region) : [];
    const open = new Set(detailsKeys(region).filter((x) => x.d.open).map((x) => x.key));
    const t0 = performance.now();
    const status = live();
    region.setAttribute("aria-busy", "true");
    if (status) status.textContent = "Loading…";
    const fallback = (why: string, extra: Record<string, unknown> = {}) => {
      log("month_swap_fallback", { href, why, ...extra });
      location.assign(href);
    };
    try {
      const res = await fetch(href, { headers: { [SWAP_HEADER]: "1" }, credentials: "same-origin", redirect: "manual", signal: ctrl.signal });
      if (res.type === "opaqueredirect" || !res.ok) return fallback("not a page", { status: res.status, type: res.type });
      const doc = new DOMParser().parseFromString(await res.text(), "text/html");
      const next = doc.getElementById("main");
      if (!next) return fallback("no #main");
      if (ctrl !== inflight) return;
      region.style.minHeight = "";
      region.replaceChildren(...Array.from(next.childNodes));
      for (const x of detailsKeys(region)) if (open.has(x.key)) x.d.open = true;
      document.title = doc.title;
      const foot = document.querySelector(".foot");
      const nextFoot = doc.querySelector(".foot");
      if (foot && nextFoot) foot.textContent = nextFoot.textContent;
      if (how.push) history.pushState({ highwater: 1 }, "", href);
      window.scrollTo(0, y);
      // Keep what was at the top of the view in place; at the top of the page, or without one, the raw position.
      const kept = keepAnchor(region, anchors);
      const target = (how.focus && region.querySelector<HTMLElement>(how.focus)) || (how.focus ? region.querySelector<HTMLElement>(".ctl .mnav summary") : null);
      target?.focus({ preventScroll: true });
      markStuck();
      document.dispatchEvent(new CustomEvent("highwater:swap", { detail: { href } }));
      const shown = periodOf(region);
      if (status) status.textContent = `Showing ${shown}`;
      log("month_swap", { href, why: how.why, ms: Math.round(performance.now() - t0), shown, kept: open.size, anchor: kept.id, drift: Math.round(kept.drift), y: Math.round(window.scrollY) });
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      fallback("fetch failed", { error: String(e) });
    } finally {
      if (ctrl === inflight) {
        region.removeAttribute("aria-busy");
        inflight = null;
      }
    }
  }

  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>(".ctl a[href]") : null;
    if (!a || a.origin !== location.origin || a.pathname !== location.pathname) return;
    e.preventDefault();
    a.closest("details")?.removeAttribute("open");
    const step = a.dataset.step;
    const param = a.closest<HTMLElement>("[data-param]")?.dataset.param;
    const focus = step ? `.ctl a[data-step="${step}"]` : param ? `.ctl [data-param="${param}"] a` : ".ctl .mnav summary";
    void go(a.href, { push: true, focus, why: step ?? param ?? "menu" });
  });

  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const t = e.target;
    if (t instanceof HTMLElement && (t.isContentEditable || t.closest("input, textarea, select"))) return;
    const a = document.querySelector<HTMLAnchorElement>(`.ctl a[data-step="${e.key === "ArrowLeft" ? "prev" : "next"}"]`);
    if (!a) return;
    e.preventDefault();
    void go(a.href, { push: true, focus: null, why: e.key === "ArrowLeft" ? "key prev" : "key next" });
  });

  // Back and forward swap in place too; the scroll stays where it is.
  history.scrollRestoration = "manual";
  addEventListener("popstate", () => void go(location.href, { push: false, focus: null, why: "history" }));
  addEventListener("resize", () => {
    measure();
    markStuck();
  });
  addEventListener("scroll", onScroll, { passive: true });
  measure();
  markStuck();
}

/**
* The bar tooltip, for every chart column bar() draws (html.ts): a small tag with the period, the column's total in
* bold, its series largest first with their colors, any notes, and the basis when it is not the default.
*
* - It shows at once (no native title delay) on hover anywhere in the column's full-height hit area, and on focus.
*   The column is highlighted (.on) while it is active.
* - Each chart is one tab stop; ← → move between its columns (Home and End to the ends), Escape hides the tag. Those keys
*   are taken here, so on a column they never switch the month (monthSwitch skips a handled event).
* - The tag sits beside the column, flipping to its left near the right edge, and stays inside the viewport.
* - The events are delegated from document, so the columns the month switch swaps in work with no re-binding; on
*   `highwater:swap` the tag is hidden and the charts counted again.
* Logged to the console as `highwater bar_tips {charts, bars, why}` when the page loads and after each swap.
*
* Self-contained like monthSwitch: its source text is the script.
*/
export function barTips(): void {
  const log = (event: string, detail: Record<string, unknown>) => console.info(`highwater ${event}`, JSON.stringify(detail));
  const GAP = 10;
  const tip = document.createElement("div");
  tip.id = "hw-tip";
  tip.className = "tip";
  tip.setAttribute("role", "tooltip");
  tip.hidden = true;
  document.body.append(tip);
  let active: SVGGElement | null = null;
  let lastY: number | null = null;

  const barOf = (t: EventTarget | null) => (t instanceof Element ? t.closest<SVGGElement>(".bars g.bar") : null);
  const el = (tag: string, cls: string, text = "") => {
    const e = document.createElement(tag);
    e.className = cls;
    e.textContent = text;
    return e;
  };
  const list = (raw: string | undefined): unknown[] => {
    try {
      const v: unknown = JSON.parse(raw ?? "[]");
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  };

  /** The tag's content, built as text nodes (never parsed as markup). */
  const fill = (b: SVGGElement) => {
    const d = b.dataset;
    const parts: HTMLElement[] = [el("div", "per", d.tip ?? ""), el("div", "tot", d.total ?? "")];
    for (const r of list(d.rows)) {
      if (!Array.isArray(r) || r.length < 3) continue;
      const row = el("div", "r");
      const sw = el("i", "");
      sw.style.background = String(r[1]);
      sw.dataset.c = String(r[1]); // the dark scheme's shade for a color too dark on it (html.ts DARK_SHADES)
      row.append(sw, el("span", "", String(r[0])), el("b", "", String(r[2])));
      parts.push(row);
    }
    for (const n of list(d.notes)) parts.push(el("div", "nt", String(n)));
    if (d.basis) parts.push(el("div", "bs", d.basis));
    tip.replaceChildren(...parts);
  };

  /** Beside the column (right, or left near the edge), level with the pointer or a third down the column. */
  const place = (b: SVGGElement) => {
    const hit = b.querySelector(".hit") ?? b;
    const r = hit.getBoundingClientRect();
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    let left = r.right + GAP;
    if (left + w > vw - GAP) left = r.left - GAP - w;
    left = Math.max(GAP, Math.min(left, vw - GAP - w));
    const y = lastY ?? r.top + r.height / 3;
    const top = Math.max(GAP, Math.min(y - h / 2, vh - GAP - h));
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  };

  const show = (b: SVGGElement, y: number | null) => {
    lastY = y;
    if (active !== b) {
      active?.classList.remove("on");
      b.classList.add("on");
      active = b;
      fill(b);
    }
    tip.hidden = false;
    place(b);
  };
  const hide = () => {
    active?.classList.remove("on");
    active = null;
    lastY = null;
    tip.hidden = true;
  };

  document.addEventListener("pointerover", (e) => {
    const b = barOf(e.target);
    if (b) show(b, e.clientY);
  });
  document.addEventListener("pointermove", (e) => {
    const b = barOf(e.target);
    if (b) show(b, e.clientY);
  });
  document.addEventListener("pointerout", (e) => {
    // Into another column (or within this one): pointerover takes it from there.
    if (!active || barOf(e.relatedTarget)) return;
    if (document.activeElement === active) {
      lastY = null;
      place(active);
      return;
    }
    hide();
  });
  document.addEventListener("focusin", (e) => {
    const b = barOf(e.target);
    if (b) show(b, null);
  });
  document.addEventListener("focusout", (e) => {
    if (barOf(e.target) && !barOf(e.relatedTarget)) hide();
  });
  document.addEventListener("keydown", (e) => {
    const b = barOf(e.target);
    if (!b || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "Escape") {
      hide();
      return;
    }
    const all = Array.from(b.closest("svg")?.querySelectorAll<SVGGElement>("g.bar") ?? []);
    const i = all.indexOf(b);
    const j = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : -2;
    if (j === -2) return;
    e.preventDefault();
    const next = all[Math.max(0, Math.min(j, all.length - 1))];
    if (!next || next === b) return;
    b.setAttribute("tabindex", "-1");
    next.setAttribute("tabindex", "0");
    next.focus();
  });
  // A scroll moves the column under a fixed tag: follow it.
  addEventListener("scroll", () => active && place(active), { passive: true });
  addEventListener("resize", () => active && place(active));

  const count = (why: string) => log("bar_tips", { charts: document.querySelectorAll("svg.bars").length, bars: document.querySelectorAll(".bars g.bar").length, why });
  document.addEventListener("highwater:swap", () => {
    hide();
    count("swap");
  });
  count("load");
}

/**
* The [X] on each personal-looking charge (views.ts markCompanyButton; admins only, and only with reviews on): a
* click marks the charge as company (POST /api/charges/:id/review, dashboard/review.ts, {"verdict":"business"}).
*
* - On success the row leaves the list at once (its holder's header too when it was the last), #hw-live says so, and
*   the section (#pc) is fetched again and swapped in place, so the counts and subtotals are the server's. Focus goes
*   to the next row's [X], else to the section.
* - On failure the row stays, the [X] works again, and the reason is shown in the row (role="alert").
* No confirmation: the answer is one click, and a reviewer can still change it in the config (reviewed_charges win).
* Logged to the console as `highwater mark_company {id, ms}` or `highwater mark_company_failed {id, status, error}`.
*
* Self-contained like monthSwitch: its source text is the script.
*/
export function markCompany(): void {
  const SWAP_HEADER = "X-Highwater-Swap";
  const log = (event: string, detail: Record<string, unknown>) => console.info(`highwater ${event}`, JSON.stringify(detail));
  const say = (text: string) => {
    const live = document.getElementById("hw-live");
    if (live) live.textContent = text;
  };

  /** The section again from the server (counts and subtotals), swapped in place; on any failure the page keeps what it has. */
  const refresh = async (focusAfter: string | null) => {
    try {
      const res = await fetch(location.href, { headers: { [SWAP_HEADER]: "1" }, credentials: "same-origin", redirect: "manual" });
      if (!res.ok) return;
      const next = new DOMParser().parseFromString(await res.text(), "text/html").getElementById("pc");
      const now = document.getElementById("pc");
      if (!next || !now) return;
      now.replaceWith(next);
      const target = (focusAfter && next.querySelector<HTMLElement>(`button.pcx[data-review="${CSS.escape(focusAfter)}"]`)) || null;
      if (target) target.focus();
      else if (document.activeElement === document.body) {
        const h = next.querySelector<HTMLElement>("h2");
        if (h) {
          h.tabIndex = -1;
          h.focus();
        }
      }
    } catch {
      // The row is already gone; the next page load shows the rest.
    }
  };

  async function mark(b: HTMLButtonElement): Promise<void> {
    const id = b.dataset.review ?? "";
    const row = b.closest("tr");
    const cell = b.parentElement;
    cell?.querySelector(".pcx-err")?.remove();
    b.setAttribute("aria-busy", "true");
    b.disabled = true;
    const t0 = performance.now();
    let status = 0;
    try {
      const res = await fetch(`/api/charges/${encodeURIComponent(id)}/review`, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ verdict: "business" }) });
      status = res.status;
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const error = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : `HTTP ${res.status}`;
        throw new Error(error);
      }
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      b.removeAttribute("aria-busy");
      b.disabled = false;
      const msg = document.createElement("span");
      msg.className = "pcx-err";
      msg.setAttribute("role", "alert");
      msg.textContent = `Not marked: ${error}`;
      cell?.append(msg);
      b.focus();
      log("mark_company_failed", { id, status, error, ms: Math.round(performance.now() - t0) });
      return;
    }
    const label = b.getAttribute("aria-label") ?? "Marked as company";
    // The next row's [X], for focus once the section is swapped in.
    const rows = Array.from(document.querySelectorAll<HTMLButtonElement>("#pc button.pcx[data-review]"));
    const after = rows[rows.indexOf(b) + 1] ?? rows[rows.indexOf(b) - 1] ?? null;
    const head = row?.previousElementSibling;
    const lastOfHolder = head?.classList.contains("pgrp") && (!row?.nextElementSibling || row.nextElementSibling.classList.contains("pgrp"));
    row?.remove();
    if (lastOfHolder) head?.remove();
    after?.focus();
    say(`${label.replace(/^Mark as company: /, "")} marked as company.`);
    log("mark_company", { id, ms: Math.round(performance.now() - t0) });
    await refresh(after?.dataset.review ?? null);
  }

  document.addEventListener("click", (e) => {
    const b = e.target instanceof Element ? e.target.closest<HTMLButtonElement>("button.pcx[data-review]") : null;
    if (!b || b.getAttribute("aria-busy") === "true") return;
    e.preventDefault();
    void mark(b);
  });
}

/**
* The "Always accrue" switch on each month-end row (views.ts monthEndView; admins only, with the review login): a click
* sets or clears the mark (POST /api/month-end/always-accrue, dashboard/v2/index.ts alwaysAccrueEndpoint), then the page
* loads again, so the row sits where the server's total puts it. On failure the reason is shown by the switch (role="alert").
* Logged to the console as `highwater always_accrue {service, always, ms}` or `highwater always_accrue_failed {service, status, error}`.
* The "Prepaid" switch (button.pp) works the same way: POST /api/month-end/prepaid {service, prepaid}
* (prepaidCreditsEndpoint), logged as `highwater prepaid_credits {service, prepaid, ms}` or `highwater prepaid_credits_failed`.
*
* Self-contained like monthSwitch: its source text is the script.
*/
export function alwaysAccrue(): void {
  const log = (event: string, detail: Record<string, unknown>) => console.info(`highwater ${event}`, JSON.stringify(detail));
  async function flip(b: HTMLButtonElement): Promise<void> {
    const pp = b.classList.contains("pp");
    const service = (pp ? b.dataset.prepaidService : b.dataset.alwaysService) ?? "";
    const on = (pp ? b.dataset.prepaid : b.dataset.always) !== "1";
    const key = pp ? "prepaid" : "always";
    const event = pp ? "prepaid_credits" : "always_accrue";
    b.parentElement?.querySelector(".aa-err")?.remove();
    b.setAttribute("aria-busy", "true");
    b.disabled = true;
    const t0 = performance.now();
    let status = 0;
    try {
      const res = await fetch(pp ? "/api/month-end/prepaid" : "/api/month-end/always-accrue", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ service, [key]: on }) });
      status = res.status;
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : `HTTP ${res.status}`);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      b.removeAttribute("aria-busy");
      b.disabled = false;
      const msg = document.createElement("span");
      msg.className = "aa-err";
      msg.setAttribute("role", "alert");
      msg.textContent = ` Not changed: ${error}`;
      b.parentElement?.append(msg);
      log(`${event}_failed`, { service, status, error });
      return;
    }
    log(event, { service, [key]: on, ms: Math.round(performance.now() - t0) });
    location.reload();
  }
  document.addEventListener("click", (e) => {
    const b = e.target instanceof Element ? e.target.closest<HTMLButtonElement>("button.aa[data-always-service], button.pp[data-prepaid-service]") : null;
    if (!b || b.getAttribute("aria-busy") === "true") return;
    e.preventDefault();
    void flip(b);
  });
}

/** The script's text, served at CLIENT_SRC: the tooltip first, so its arrow keys win over the month keys. */
export const CLIENT_JS = `"use strict";(${barTips.toString()})();(${monthSwitch.toString()})();(${markCompany.toString()})();(${alwaysAccrue.toString()})();\n`;
/** Where the page loads it: versioned by its content, so a deploy is never served a stale copy. */
export const CLIENT_SRC = `/assets/v2.js?v=${createHash("sha256").update(CLIENT_JS).digest("hex").slice(0, 12)}`;
