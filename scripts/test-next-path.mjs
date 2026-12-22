#!/usr/bin/env node
// T31: /login/?next= must only ever lead back to a page on this site. Runs the real
// window.nextPath from layouts/_default/login.html (extracted, run in a sandbox with a fake
// location) against redirect tricks. Also run by check-build.mjs.
//
//   node scripts/test-next-path.mjs

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ORIGIN = "https://labellenailstudio.com";
// [raw query string after "?next=", expected result ("" = refused)]
export const CASES = [
  ["/checkin/", ORIGIN + "/checkin/"],
  ["%2Fcheckin%2F", ORIGIN + "/checkin/"],          // encoded by the check-in page's own link
  ["%2Fcheckin%2F%3Fsignin%3D1", ORIGIN + "/checkin/?signin=1"], // T25: the link now, so the desk takes the new sign-in
  ["/staff/?day=1", ORIGIN + "/staff/?day=1"],
  ["%2Fpunch%2F%3Fc%3De309ffc7a4f2.1hismm.0-MCBN-9Rc2YTxFa5JS-KQ", ORIGIN + "/punch/?c=e309ffc7a4f2.1hismm.0-MCBN-9Rc2YTxFa5JS-KQ"], // T35: a scan while signed out
  ["%2Fpunch%2F%3Fh%3De309ffc7a4f2.1hismm.tavq2g.0-MCBN-9Rc2YTxFa5JS-KQ", ORIGIN + "/punch/?h=e309ffc7a4f2.1hismm.tavq2g.0-MCBN-9Rc2YTxFa5JS-KQ"], // T35: the hold after an idle sign-out
  ["//evil.com", ""],
  ["%2F%2Fevil.com", ""],                           // decodes to //evil.com
  ["/%2F/evil.com", ""],                            // decodes to ///evil.com
  ["/%252F%252Fevil.com", ""],                      // decodes to /%2F%2Fevil.com
  ["/%5Cevil.com", ""],                             // decodes to /\evil.com
  ["%5C%5Cevil.com", ""],
  ["/\\evil.com", ""],
  ["\\\\evil.com", ""],
  ["/.//evil.com", ""],
  ["/..//evil.com", ""],
  ["/a/..//evil.com", ""],
  ["/./%2Fevil.com", ""],
  ["https://evil.com", ""],
  ["https:evil.com", ""],
  ["javascript:alert(1)", ""],
  ["%20//evil.com", ""],
  ["/%09/evil.com", ""],
  ["/login/", ""],
  ["/./login", ""],
  ["/LOGIN/?next=/x", ""],
  ["checkin/", ""],
  ["", ""],
];

export function checkNextPath(root) {
  const html = readFileSync(join(root, "layouts/_default/login.html"), "utf8");
  const m = /window\.nextPath=function\(\)\{[\s\S]*?\n {4}\};/.exec(html);
  if (!m) return ["window.nextPath not found in layouts/_default/login.html"];
  const fails = [];
  for (const [raw, want] of CASES) {
    const ctx = { window: {}, location: { origin: ORIGIN, search: "?next=" + raw }, URL, URLSearchParams };
    let got;
    try { vm.runInNewContext(m[0] + "\nresult = window.nextPath();", ctx); got = ctx.result; } catch (e) { got = "threw " + e.message; }
    if (got !== want) fails.push("next=" + JSON.stringify(raw) + ": got " + JSON.stringify(got) + ", want " + JSON.stringify(want || "refused"));
  }
  return fails;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fails = checkNextPath(join(fileURLToPath(new URL(".", import.meta.url)), ".."));
  for (const f of fails) console.error(f);
  console.log(fails.length ? "test-next-path: " + fails.length + " failure(s)" : "test-next-path: OK (" + CASES.length + " cases)");
  process.exit(fails.length ? 1 : 0);
}
