"use strict";
// Attacks a RUNNING server and checks every attack fails. Run it against a TEST database:
//   BASE=http://127.0.0.1:3000 TEST_PASSWORD=... npm run test:security
// Note: the last test deliberately triggers the login lockout for this IP for ~1 minute.
const net = require("node:net");
const BASE = (process.env.BASE || "http://127.0.0.1:3000").replace(/\/+$/, "");
const PW = process.env.TEST_PASSWORD || "";
const ORIGIN = BASE;
let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => { cond ? pass++ : fail++; console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  (" + extra + ")" : ""}`); };

async function req(method, path, {body, headers = {}, raw, cookie} = {}) {
  const h = {...headers};
  if (body !== undefined || raw !== undefined) h["Content-Type"] = h["Content-Type"] || "application/json";
  if (method !== "GET" && !("Origin" in h)) h.Origin = ORIGIN;
  if (cookie) h.Cookie = cookie;
  const res = await fetch(BASE + path, {method, headers: h, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined, redirect: "manual"});
  let data = null; const text = await res.text(); try { data = JSON.parse(text); } catch {}
  return {status: res.status, data, text, headers: res.headers};
}
// raw HTTP for things fetch won't send (fake Host header, traversal paths)
function rawHttp(lines) {
  const u = new URL(BASE);
  return new Promise(resolve => {
    const s = net.connect(Number(u.port) || 80, u.hostname, () => s.write(lines.join("\r\n") + "\r\n\r\n"));
    let out = ""; s.on("data", d => out += d); s.on("end", () => resolve(out)); s.on("error", () => resolve(out));
    setTimeout(() => s.destroy(), 3000);
  });
}
const statusOf = r => Number((r.match(/^HTTP\/1\.1 (\d{3})/) || [])[1] || 0);

(async () => {
  console.log(`Target: ${BASE}\n`);

  // 1. headers
  const home = await req("GET", "/");
  const csp = home.headers.get("content-security-policy") || "";
  ok("CSP blocks inline/third-party scripts", csp.includes("script-src 'self'") && !csp.includes("unsafe"));
  ok("Trusted Types required", csp.includes("require-trusted-types-for 'script'"));
  ok("Framing blocked", home.headers.get("x-frame-options") === "DENY" && csp.includes("frame-ancestors 'none'"));
  ok("nosniff + no-referrer", home.headers.get("x-content-type-options") === "nosniff" && home.headers.get("referrer-policy") === "no-referrer");

  // 2. path traversal / source / database download
  for (const p of ["/../server/config.js", "/..%2f..%2f.env", "/%2e%2e/%2e%2e/data/booking.db", "/server/server.js", "/.env", "/data/booking.db", "/package.json", "/public/../.env"]) {
    const st = statusOf(await rawHttp([`GET ${p} HTTP/1.1`, `Host: ${new URL(BASE).host}`, "Connection: close"]));
    ok(`No file leak: ${p}`, st === 404 || st === 400, String(st));
  }

  // 3. host header / DNS rebinding
  ok("Unknown Host header refused", statusOf(await rawHttp(["GET / HTTP/1.1", "Host: evil.example", "Connection: close"])) === 421);

  // 4. coach API without / with fake session
  ok("Coach data needs login", (await req("GET", "/api/coach/data")).status === 401);
  ok("Forged session cookie refused", (await req("GET", "/api/coach/data", {cookie: "sid=" + "A".repeat(43)})).status === 401);
  ok("Cancel booking without login refused", (await req("PATCH", "/api/coach/bookings/" + "a".repeat(32), {body: {status: "cancelled"}})).status === 401);

  // 5. CSRF
  const avail = await req("GET", "/api/public/availability?service=rehab");
  const days = avail.data.days.filter(d => d.open && d.slots.some(s => s.free));
  const lastDay = days[days.length - 1], freeSlots = lastDay.slots.filter(s => s.free);
  const good = {serviceId: "rehab", date: lastDay.date, time: freeSlots[0].time, name: "Security Test", phone: "96100000999", notes: ""};
  ok("Booking from another website (Origin) blocked", (await req("POST", "/api/public/bookings", {body: good, headers: {Origin: "https://evil.example"}})).status === 403);
  ok("Booking with no Origin blocked", (await req("POST", "/api/public/bookings", {body: good, headers: {Origin: ""}})).status === 403);
  ok("Form-style (text/plain) post blocked", (await req("POST", "/api/public/bookings", {raw: JSON.stringify(good), headers: {"Content-Type": "text/plain"}})).status === 415);

  // 6. malformed / oversized / pollution
  ok("Broken JSON rejected", (await req("POST", "/api/public/bookings", {raw: "{not json"})).status === 400);
  ok("Huge body rejected", (await req("POST", "/api/public/bookings", {raw: JSON.stringify({...good, notes: "x".repeat(100000)})})).status === 413);
  const pol = await req("POST", "/api/public/bookings", {raw: '{"__proto__":{"isAdmin":true},"constructor":{"prototype":{"x":1}}}'});
  ok("Prototype pollution body harmless", pol.status === 400 && ({}).isAdmin === undefined);

  // 7. injection in each field (validation runs before the rate limiter)
  const bad = [
    ["XSS in name", {name: "<script>alert(1)</script>"}],
    ["Attribute break in name", {name: 'Karim" onmouseover="alert(1)'}],
    ["SQL injection in name", {name: "Robert'); DROP TABLE bookings;--"}],
    ["SQL injection in service", {serviceId: "rehab' OR '1'='1"}],
    ["SQL injection in date", {date: "2026-12-01' OR '1'='1"}],
    ["Impossible date", {date: "2026-02-31"}],
    ["Time not on the grid", {time: "10:15"}],
    ["javascript: as phone", {phone: "javascript:alert(1)"}],
    ["Object instead of string", {name: {toString: "x"}}],
    ["Past date", {date: "2020-01-01"}],
  ];
  for (const [n, patch] of bad) {
    const r = await req("POST", "/api/public/bookings", {body: {...good, ...patch}});
    ok(`Rejected: ${n}`, r.status === 400, `${r.status} ${r.data && r.data.error}`);
  }
  ok("Availability with SQL injection in service", (await req("GET", "/api/public/availability?service=rehab%27%20OR%201%3D1--")).status === 400);
  ok("Public availability has no names/phones", !/clientName|client_name|961\d{7}/.test(avail.text));

  // 8. logged-in checks
  if (!PW) { console.log("\n(skipping logged-in tests: set TEST_PASSWORD)"); }
  else {
    const lr = await req("POST", "/api/coach/login", {body: {password: PW}});
    const setCookie = lr.headers.get("set-cookie") || "";
    ok("Coach login works", lr.status === 200);
    ok("Session cookie is HttpOnly + SameSite=Strict", /HttpOnly/i.test(setCookie) && /SameSite=Strict/i.test(setCookie));
    const cookie = setCookie.split(";")[0];

    // stored XSS: notes keep text but lose the brackets; the page escapes on display anyway
    const x = await req("POST", "/api/public/bookings", {cookie, body: {...good, time: freeSlots[0].time, notes: '<img src=x onerror=alert(1)><script>alert(2)</script>‮exe.jpg'}});
    ok("Booking with hostile notes accepted as plain text", x.status === 201, String(x.status));
    const data = (await req("GET", "/api/coach/data", {cookie})).data;
    const stored = data.bookings.find(b => b.id === (x.data.booking || {}).id);
    ok("Stored notes contain no < > or bidi tricks", stored && !/[<>‮]/.test(stored.notes), stored && stored.notes);

    // double booking race: same slot 6 times at once
    const slot2 = freeSlots.find(s => s.time !== freeSlots[0].time && Math.abs(toMin(s.time) - toMin(freeSlots[0].time)) >= 60);
    const race = await Promise.all(Array.from({length: 6}, (_, i) =>
      req("POST", "/api/public/bookings", {cookie, body: {...good, time: slot2.time, phone: `9610000098${i}`}})));
    ok("Race: exactly one of 6 simultaneous bookings wins", race.filter(r => r.status === 201).length === 1, race.map(r => r.status).join(","));

    // cleanup: cancel what the test created
    const mine = (await req("GET", "/api/coach/data", {cookie})).data.bookings.filter(b => b.clientName === "Security Test" && b.status === "confirmed");
    for (const b of mine) await req("PATCH", `/api/coach/bookings/${b.id}`, {cookie, body: {status: "cancelled"}});
    ok("Coach can't set an invalid status", (await req("PATCH", `/api/coach/bookings/${mine[0].id}`, {cookie, body: {status: "hacked"}})).status === 400);
    ok("Coach can't save bad hours", (await req("PUT", "/api/coach/settings", {cookie, body: {hours: {1: [3, 99]}}})).status === 400);
    await req("POST", "/api/coach/logout", {cookie});
    ok("Logged-out cookie no longer works", (await req("GET", "/api/coach/data", {cookie})).status === 401);
  }

  // 9. anonymous booking spam: rate limit per connection
  const spam = [];
  for (let i = 0; i < 60 && !spam.includes(429); i++) spam.push((await req("POST", "/api/public/bookings", {body: {...good, time: "06:00"}})).status);
  ok("Booking spam gets rate-limited (429)", spam.includes(429), `blocked after ${spam.length - 1} attempts`);

  // 10. password guessing (run last: locks this IP for a minute)
  const guesses = [];
  for (let i = 0; i < 7; i++) guesses.push((await req("POST", "/api/coach/login", {body: {password: "guess" + i}})).status);
  ok("Password guessing locks out (429)", guesses.slice(5).every(s => s === 429), guesses.join(","));
  if (PW) ok("Even the right password is refused during lockout", (await req("POST", "/api/coach/login", {body: {password: PW}})).status === 429);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

function toMin(t) { const [h, m] = t.split(":").map(Number); return h * 60 + m; }
