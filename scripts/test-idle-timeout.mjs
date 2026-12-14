#!/usr/bin/env node
// T25: the idle sign-out logic in layouts/partials/idle-timeout.html, run in node with stubs: a
// fake clock and timers, localStorage shared by several "tabs" (with storage events), and a fake
// /api/auth/ping with latency. Checks the warning, the sign-out, tabs agreeing, and above all
// that the number of requests stays bounded (Workers Free: 100k requests a day). Also run by
// check-build.mjs.
//
//   node scripts/test-idle-timeout.mjs

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const TIMINGS = { warnMs: 3000, pingGapMs: 1000, tickMs: 200, checkGapMs: 1000 };

// A browser: one clock, one timer queue, one localStorage, any number of tabs.
function browser(code, server) {
  let now = 1_000_000, seq = 0;
  const timers = new Map(); // id -> { at, fn, every }
  const store = new Map(), tabs = [], log = [];
  const setT = (fn, ms, every) => { const id = ++seq; timers.set(id, { at: now + Math.max(0, ms || 0), fn, every }); return id; };
  const clear = (id) => timers.delete(id);
  const localStorage = (tab) => ({
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      store.set(k, String(v));
      for (const t of tabs) if (t !== tab) for (const h of t.win.handlers.storage || []) setT(() => h({ key: k }), 0);
    },
  });
  function tab() {
    const t = {};
    const els = {}, el = (id) => (els[id] = els[id] || { id, textContent: "", hidden: true, handlers: {},
      classList: { add: (c) => { if (c === "hide") els[id].hidden = true; }, remove: (c) => { if (c === "hide") els[id].hidden = false; }, contains: () => els[id].hidden },
      addEventListener: (n, h) => { (els[id].handlers[n] = els[id].handlers[n] || []).push(h); } });
    const doc = { hidden: false, handlers: {}, getElementById: el, addEventListener: (n, h) => { (doc.handlers[n] = doc.handlers[n] || []).push(h); } };
    const win = { handlers: {}, __lbIdleTest: TIMINGS, addEventListener: (n, h) => { (win.handlers[n] = win.handlers[n] || []).push(h); } };
    const fetch = (url, opts) => new Promise((resolve) => {
      const method = (opts && opts.method) || "GET";
      log.push({ tab: tabs.indexOf(t), method, at: now });
      setT(() => {
        const r = server(method, now);
        if (r === "network") return resolve(Promise.reject(new Error("offline")));
        resolve({ status: r.status, json: async () => r.body || {} });
      }, server.latency || 20);
    }).then((x) => x);
    const ctx = { window: win, document: doc, localStorage: localStorage(t), fetch, Date: { now: () => now }, JSON, String, Math, Number, Infinity,
      setTimeout: (fn, ms) => setT(fn, ms), clearTimeout: clear, setInterval: (fn, ms) => setT(fn, ms, ms), clearInterval: clear };
    vm.runInNewContext(code, ctx);
    t.win = win; t.doc = doc; t.el = el;
    t.signedOut = [];
    t.idle = win.LBIdle({ api: "https://api.test", onSignedOut: (note) => t.signedOut.push(note) });
    t.warning = () => !el("idleWarn").hidden;
    t.stay = () => el("idleStay").handlers.click.forEach((h) => h());
    t.act = () => (doc.handlers.pointerdown || []).forEach((h) => h());
    tabs.push(t);
    return t;
  }
  // Advance the clock, running due timers and letting promises settle after each.
  async function run(ms, every) {
    const end = now + ms;
    let nextEvery = every ? now + every.ms : Infinity;
    for (;;) {
      await new Promise((r) => setImmediate(r));
      let next = null;
      for (const [id, x] of timers) if (!next || x.at < next[1].at) next = [id, x];
      const at = Math.min(next ? next[1].at : Infinity, nextEvery);
      if (at > end) break;
      now = Math.max(now, at);
      if (at === nextEvery) { every.fn(); nextEvery += every.ms; continue; }
      const [id, x] = next;
      if (x.every) x.at = now + x.every; else timers.delete(id);
      x.fn();
    }
    now = end;
    await new Promise((r) => setImmediate(r));
  }
  return { tab, run, log, now: () => now, store };
}

// A server: the session is idle after limitMs without a POST; GET reports what is left.
function server(limitMs, opts = {}) {
  let last = null;
  const s = (method, now) => {
    if (s.mode === "network") return "network";
    if (s.mode === "old") return { status: 404, body: { error: "not found" } };
    if (last === null) last = now;
    if (s.gone || now - last >= limitMs + (s.slack || 0)) { s.gone = true; return { status: 401, body: { error: "unauthorized", reason: "idle", idle_minutes: 30 } }; }
    if (method === "POST") last = now;
    return { status: 200, body: { ok: true, idle_minutes: 30, idle_left_ms: Math.max(0, last + limitMs - now) } };
  };
  Object.assign(s, opts);
  return s;
}

export async function checkIdleTimeout(root) {
  const html = readFileSync(join(root, "layouts/partials/idle-timeout.html"), "utf8");
  const m = /<script>([\s\S]*?)<\/script>/.exec(html);
  if (!m) return ["no <script> in layouts/partials/idle-timeout.html"];
  const code = m[1], fails = [];
  const ok = (c, msg) => { if (!c) fails.push(msg); };
  const count = (b, f) => b.log.filter(f).length;

  // 1. One tab, no activity: warning in the last 3 s, a status check at the limit, signed out.
  {
    const srv = server(6000), b = browser(code, srv), a = b.tab();
    a.idle.start();
    await b.run(2500); ok(!a.warning(), "1: no warning with time left");
    await b.run(1000); ok(a.warning(), "1: warning in the last 3 s");
    await b.run(4000);
    ok(a.signedOut.length === 1 && /30 minutes without activity/.test(a.signedOut[0]), "1: signed out with the reason: " + JSON.stringify(a.signedOut));
    ok(count(b, (x) => x.method === "GET") >= 1, "1: checked with the server first");
    ok(b.log.length <= 4, "1: requests bounded (" + b.log.length + ")");
    await b.run(60000); ok(b.log.length <= 4, "1: nothing after signing out (" + b.log.length + ")");
  }

  // 2. Stay signed in.
  {
    const srv = server(6000), b = browser(code, srv), a = b.tab();
    a.idle.start(); await b.run(4000);
    ok(a.warning(), "2: warning");
    a.act(); await b.run(300); ok(a.warning(), "2: activity during the warning does not dismiss it");
    a.stay(); await b.run(300); ok(!a.warning(), "2: Stay signed in dismisses it");
    await b.run(2000); ok(a.signedOut.length === 0, "2: still signed in");
  }

  // 3. REGRESSION (review 1): another tab signed out but the logout failed (server still 200):
  //    the other tab checks once, then stops. 20 ms latency, 30 s.
  {
    const srv = server(600000), b = browser(code, srv), a = b.tab(), c = b.tab();
    a.idle.start(); c.idle.start(); await b.run(500);
    c.idle.signedOut(); // Sign out clicked; the logout request fails, the session lives on
    const before = count(b, (x) => x.tab === 0 && x.method === "GET");
    await b.run(30000);
    const gets = count(b, (x) => x.tab === 0 && x.method === "GET") - before;
    ok(gets >= 1 && gets <= 2, "3: the other tab checked " + gets + " time(s) in 30 s (want 1-2)");
    ok(a.signedOut.length === 0, "3: and stays signed in (the server says so)");
  }

  // 4. REGRESSION (review 1): sign out then sign in again in one tab while the other was frozen.
  {
    const srv = server(600000), b = browser(code, srv), a = b.tab(), c = b.tab();
    a.idle.start(); c.idle.start(); await b.run(500);
    c.idle.signedOut(); c.idle.start(); // signed in again before tab A got to run
    await b.run(30000);
    const gets = count(b, (x) => x.method === "GET");
    ok(gets <= 2, "4: " + gets + " status checks in 30 s (want <= 2)");
    ok(a.signedOut.length === 0 && c.signedOut.length === 0, "4: both still signed in");
  }

  // 5. Sign out in one tab really ended the session: the other follows with one check.
  {
    const srv = server(600000), b = browser(code, srv), a = b.tab(), c = b.tab();
    a.idle.start(); c.idle.start(); await b.run(500);
    c.idle.signedOut(); srv.gone = true;
    await b.run(5000);
    ok(a.signedOut.length === 1, "5: the other tab follows");
    ok(count(b, (x) => x.method === "GET") === 1, "5: with one check");
  }

  // 6. Activity in one tab keeps the other alive; pings bounded by the gap.
  {
    const srv = server(6000), b = browser(code, srv), a = b.tab(), c = b.tab();
    a.idle.start(); c.idle.start();
    let warned = false;
    await b.run(20000, { ms: 100, fn: () => { c.act(); if (a.warning()) warned = true; } });
    ok(!warned && a.signedOut.length === 0, "6: the untouched tab never warned");
    const posts = count(b, (x) => x.method === "POST");
    ok(posts <= 24, "6: " + posts + " pings in 20 s of constant activity, 2 tabs (gap 1 s)");
    await b.run(10000);
    ok(a.signedOut.length === 1 && c.signedOut.length === 1, "6: idle afterwards: both signed out");
  }

  // 7. At the limit the server says no time is left (its slack is not the page's): sign out.
  {
    const srv = server(6000, { slack: 120000 }), b = browser(code, srv), a = b.tab();
    a.idle.start(); await b.run(8000);
    ok(a.signedOut.length === 1, "7: signed out at the page's deadline, though the server would still accept");
  }

  // 8. The server cannot be reached at the limit: retries are spaced, then signed out locally.
  {
    const srv = server(6000), b = browser(code, srv), a = b.tab();
    a.idle.start(); await b.run(1000); srv.mode = "network";
    await b.run(60000);
    const gets = count(b, (x) => x.method === "GET");
    ok(gets >= 2 && gets <= 6, "8: " + gets + " checks while offline (spaced)");
    ok(a.signedOut.length === 1, "8: signed out after the grace period");
  }

  // 9. An older Worker without /api/auth/ping (404): no warning, no checks, pings only on activity.
  {
    const srv = server(6000, { mode: "old" }), b = browser(code, srv), a = b.tab();
    a.idle.start();
    await b.run(30000, { ms: 500, fn: () => a.act() });
    await b.run(60000);
    ok(!a.warning() && a.signedOut.length === 0, "9: nothing happens");
    ok(count(b, (x) => x.method === "GET") === 0, "9: no status checks");
    ok(count(b, (x) => x.method === "POST") <= 32, "9: pings bounded (" + count(b, (x) => x.method === "POST") + ")");
  }

  // 10. A deadline left in localStorage from an earlier sign-in does not flash a warning.
  {
    const srv = server(600000), b = browser(code, srv);
    b.store.set("lb_idle", JSON.stringify({ deadline: 1, out: 1 }));
    const a = b.tab(); a.idle.start();
    await b.run(5000);
    ok(!a.warning() && a.signedOut.length === 0 && count(b, (x) => x.method === "GET") === 0, "10: a stale deadline is ignored");
  }
  return fails;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fails = await checkIdleTimeout(join(fileURLToPath(new URL(".", import.meta.url)), ".."));
  for (const f of fails) console.error(f);
  console.log(fails.length ? "test-idle-timeout: " + fails.length + " failure(s)" : "test-idle-timeout: OK (10 scenarios)");
  process.exit(fails.length ? 1 : 0);
}
