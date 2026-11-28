"use strict";
const config = require("./config"); // loads .env and sets the timezone first
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const S = require("./shared");
const {openDb, getSetting, setSetting, getHours, getTemplate, getBlocked, audit} = require("./db");
const auth = require("./auth");
const {availability, createBooking} = require("./booking");
const {createReminders} = require("./reminders");

const db = openDb(config.dbPath);
const reminders = createReminders(db, config);
const {HttpError} = S;

/* ---------------- security headers ---------------- */
const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "connect-src 'self'",
  "font-src 'none'", "object-src 'none'", "media-src 'none'", "frame-src 'none'", "worker-src 'none'",
  "manifest-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  "require-trusted-types-for 'script'", "trusted-types app-html",
].join("; ");
function securityHeaders(res) {
  res.setHeader("Content-Security-Policy", CSP);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  if (config.secureCookies) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
}

/* ---------------- helpers ---------------- */
function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers});
  res.end(body);
}
function clientIp(req) {
  if (config.trustProxy) { // the proxy appends the real client address last
    const parts = String(req.headers["x-forwarded-for"] || "").split(",").map(s => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1].slice(0, 64);
  }
  return String(req.socket.remoteAddress || "").slice(0, 64);
}
// Only answer for our own hostname (blocks Host-header tricks and DNS rebinding).
function hostAllowed(req) {
  const host = String(req.headers.host || "").toLowerCase();
  if (config.publicOrigin) return host === new URL(config.publicOrigin).host;
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/.test(host);
}
const ownOrigin = req => config.publicOrigin || `http://${req.headers.host}`;
// CSRF: changes are only accepted from our own page.
function checkSameOrigin(req) {
  if (req.headers.origin !== ownOrigin(req)) throw new HttpError(403, "Request blocked");
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin") throw new HttpError(403, "Request blocked");
}
const BODY_LIMIT = 16 * 1024;
function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json(\s*;|$)/i.test(String(req.headers["content-type"] || ""))) return reject(new HttpError(415, "Send JSON"));
    if (Number(req.headers["content-length"] || 0) > BODY_LIMIT) return reject(new HttpError(413, "Request too large"));
    const chunks = []; let size = 0, done = false;
    req.on("data", c => {
      if (done) return;
      size += c.length;
      if (size > BODY_LIMIT) { done = true; req.resume(); reject(new HttpError(413, "Request too large")); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (done) return; done = true;
      try {
        // drop prototype-pollution keys while parsing
        const v = JSON.parse(Buffer.concat(chunks).toString("utf8"),
          (k, val) => (k === "__proto__" || k === "constructor" || k === "prototype") ? undefined : val);
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
        resolve(v);
      } catch { reject(new HttpError(400, "Invalid request")); }
    });
    req.on("error", () => { if (!done) { done = true; reject(new HttpError(400, "Invalid request")); } });
  });
}

/* ---------------- rate limiting (in memory) ---------------- */
const buckets = new Map();
function rateOk(key, max, windowMs) {
  const now = Date.now();
  if (buckets.size > 100000) buckets.clear(); // memory guard
  let b = buckets.get(key);
  if (!b || b.reset <= now) { b = {count: 0, reset: now + windowMs}; buckets.set(key, b); }
  return ++b.count <= max;
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (b.reset <= now) buckets.delete(k); }, 60e3).unref();

/* ---------------- sessions / cookies ---------------- */
const COOKIE = config.secureCookies ? "__Host-sid" : "sid";
function getCookie(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}
function setSessionCookie(res, token, maxAgeSec) {
  const c = [`${COOKIE}=${token}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${maxAgeSec}`];
  if (config.secureCookies) c.push("Secure");
  res.setHeader("Set-Cookie", c.join("; "));
}
const currentSession = req => auth.getSession(db, getCookie(req, COOKIE));

/* ---------------- shaping data for the browser ---------------- */
function bookingForCoach(r) {
  return {
    id: r.id, serviceId: r.service_id, date: r.date, time: r.time, mins: r.mins,
    clientName: r.client_name, clientPhone: r.client_phone, notes: r.notes, status: r.status,
    reminded: r.reminded_at !== null, reminderChannel: r.reminder_channel, reminderError: r.reminder_error,
    demo: r.created_by === "seed",
    isNew: r.status === "confirmed" && r.reminded_at === null && r.created_by === "client" && r.created_at > Date.now() - 24 * 3600e3,
  };
}
function coachData() {
  const from = S.ymd(S.addDays(new Date(), -35)), to = S.ymd(S.addDays(new Date(), 60));
  const rows = db.prepare("SELECT * FROM bookings WHERE date BETWEEN ? AND ? ORDER BY date, time").all(from, to);
  return {
    bookings: rows.map(bookingForCoach),
    settings: {hours: getHours(db), template: getTemplate(db), blocked: getBlocked(db)},
    autoReminders: reminders.configured,
    reminderHoursBefore: config.reminders.hoursBefore,
  };
}
const publicConfig = Object.freeze({coach: config.coach, services: S.SERVICES, bookAheadDays: S.LIMITS.bookAheadDays, timezone: process.env.TZ});

/* ---------------- login ---------------- */
const wait = ms => new Promise(r => setTimeout(r, ms));
async function login(req, res, ip) {
  const body = await readJson(req);
  const now = Date.now(), ipKey = `ip:${ip}`;
  const a = auth.lockState(db, ipKey), g = auth.lockState(db, "global");
  const lockedUntil = Math.max(a.until, g.until);
  if (lockedUntil > now) {
    const secs = Math.ceil((lockedUntil - now) / 1000);
    throw new HttpError(429, `Too many wrong attempts. Try again in ${secs > 90 ? Math.ceil(secs / 60) + " minutes" : secs + " seconds"}.`, {"Retry-After": String(secs)});
  }
  const stored = getSetting(db, "coach_password", null);
  if (!stored) throw new HttpError(503, "The coach account isn't set up yet. Run: npm run setup");
  const pw = typeof body.password === "string" ? body.password : "";
  const ok = pw.length > 0 && pw.length <= S.LIMITS.password && await auth.verifyPassword(pw, stored);
  if (!ok) {
    auth.recordFail(db, ipKey, 5, 60e3);      // 5 tries per address, then 1, 2, 4 ... minutes
    auth.recordFail(db, "global", 50, 60e3);  // slows down attacks spread over many addresses
    audit(db, "anonymous", "login_failed", "", ip);
    await wait(300 + crypto.randomInt(400));
    throw new HttpError(401, "Wrong password");
  }
  auth.clearFails(db, ipKey); auth.clearFails(db, "global");
  auth.destroySession(db, getCookie(req, COOKIE)); // never reuse an old session id
  const token = auth.createSession(db, ip, req.headers["user-agent"]);
  setSessionCookie(res, token, Math.floor(auth.SESSION_ABSOLUTE_MS / 1000));
  audit(db, "coach", "login", "", ip);
  sendJson(res, 200, {ok: true});
}

/* ---------------- API routes ---------------- */
async function api(req, res, url, ip) {
  if (!rateOk(`api:${ip}`, 300, 5 * 60e3)) throw new HttpError(429, "Too many requests. Please wait a minute.", {"Retry-After": "60"});
  const m = req.method, p = url.pathname;
  if (m !== "GET") checkSameOrigin(req);

  if (m === "GET" && p === "/api/public/config") return sendJson(res, 200, publicConfig);
  if (m === "GET" && p === "/api/public/availability") {
    if (!rateOk(`avail:${ip}`, 60, 60e3)) throw new HttpError(429, "Too many requests. Please wait a minute.");
    return sendJson(res, 200, {days: availability(db, url.searchParams.get("service"))});
  }
  if (m === "POST" && p === "/api/public/bookings") {
    const body = await readJson(req);
    const isCoach = !!currentSession(req);
    const r = createBooking(db, body, {isCoach, rateOk: () => rateOk(`book:${ip}`, config.bookingsPerHour, 3600e3)});
    if (r.honeypot) return sendJson(res, 201, {booking: null});
    if (isCoach) audit(db, "coach", "booking_created", r.id, ip);
    return sendJson(res, 201, {booking: r});
  }
  if (m === "POST" && p === "/api/coach/login") return login(req, res, ip);
  if (m === "POST" && p === "/api/coach/logout") {
    auth.destroySession(db, getCookie(req, COOKIE));
    setSessionCookie(res, "", 0);
    return sendJson(res, 200, {ok: true});
  }

  if (p.startsWith("/api/coach/")) {
    if (!currentSession(req)) throw new HttpError(401, "Please log in");
    let mm;
    if (m === "GET" && p === "/api/coach/data") return sendJson(res, 200, coachData());

    if (m === "PATCH" && (mm = p.match(/^\/api\/coach\/bookings\/([a-f0-9]{32})$/))) {
      const body = await readJson(req);
      if (!S.STATUSES.includes(body.status)) throw new HttpError(400, "Invalid status");
      const r = db.prepare("UPDATE bookings SET status = ? WHERE id = ?").run(body.status, mm[1]);
      if (!r.changes) throw new HttpError(404, "Booking not found");
      audit(db, "coach", "status", `${mm[1]} -> ${body.status}`, ip);
      return sendJson(res, 200, {ok: true});
    }
    if (m === "POST" && (mm = p.match(/^\/api\/coach\/bookings\/([a-f0-9]{32})\/reminded$/))) {
      const r = db.prepare("UPDATE bookings SET reminded_at = ?, reminder_channel = 'manual', reminder_error = NULL WHERE id = ? AND status = 'confirmed'")
        .run(Date.now(), mm[1]);
      if (!r.changes) throw new HttpError(404, "Booking not found");
      return sendJson(res, 200, {ok: true});
    }
    if (m === "POST" && (mm = p.match(/^\/api\/coach\/bookings\/([a-f0-9]{32})\/send-reminder$/))) {
      if (!rateOk(`send:${ip}`, 30, 3600e3)) throw new HttpError(429, "Too many sends. Try again later.");
      await reminders.sendNow(mm[1]);
      audit(db, "coach", "reminder_sent", mm[1], ip);
      return sendJson(res, 200, {ok: true});
    }
    if (m === "PUT" && p === "/api/coach/settings") {
      const body = await readJson(req);
      if (body.hours !== undefined) {
        const h = S.validHours(body.hours);
        if (!h) throw new HttpError(400, "Invalid working hours");
        setSetting(db, "hours", h);
      }
      if (body.template !== undefined) {
        const t = S.clean(body.template, S.LIMITS.template, true);
        if (!t) throw new HttpError(400, "The reminder message can't be empty");
        setSetting(db, "template", t);
      }
      audit(db, "coach", "settings", Object.keys(body).join(","), ip);
      return sendJson(res, 200, {ok: true});
    }
    if (m === "POST" && p === "/api/coach/blocked") {
      const body = await readJson(req), d = body.date;
      if (!S.isRealDate(d) || d < S.ymd(new Date()) || d > S.ymd(S.addDays(new Date(), 365))) throw new HttpError(400, "Pick a date within the next year");
      if (getBlocked(db).length >= S.LIMITS.blocked) throw new HttpError(400, "Too many blocked days");
      db.prepare("INSERT OR IGNORE INTO blocked (date) VALUES (?)").run(d);
      audit(db, "coach", "block_day", d, ip);
      return sendJson(res, 200, {ok: true});
    }
    if (m === "DELETE" && (mm = p.match(/^\/api\/coach\/blocked\/(\d{4}-\d{2}-\d{2})$/))) {
      db.prepare("DELETE FROM blocked WHERE date = ?").run(mm[1]);
      audit(db, "coach", "unblock_day", mm[1], ip);
      return sendJson(res, 200, {ok: true});
    }
  }
  throw new HttpError(404, "Not found");
}

/* ---------------- static files (fixed allow-list, no path joining from the URL) ---------------- */
const PUBLIC_DIR = path.join(config.root, "public");
const STATIC = Object.freeze({
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
});
async function serveStatic(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, {Allow: "GET, HEAD"}); return res.end(); }
  const entry = Object.prototype.hasOwnProperty.call(STATIC, url.pathname) ? STATIC[url.pathname] : null;
  if (!entry) { res.writeHead(404, {"Content-Type": "text/plain; charset=utf-8"}); return res.end("Not found"); }
  const body = await fs.promises.readFile(path.join(PUBLIC_DIR, entry[0]));
  res.writeHead(200, {"Content-Type": entry[1], "Cache-Control": "no-cache", "Content-Length": body.length});
  res.end(req.method === "HEAD" ? undefined : body);
}

/* ---------------- server ---------------- */
async function handle(req, res) {
  securityHeaders(res);
  const ip = clientIp(req);
  try {
    if (!hostAllowed(req)) throw new HttpError(421, "Unknown host");
    if (typeof req.url !== "string" || !req.url.startsWith("/") || req.url.startsWith("//") || req.url.length > 2048)
      throw new HttpError(400, "Bad request");
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) return await api(req, res, url, ip);
    return await serveStatic(req, res, url);
  } catch (e) {
    if (res.headersSent) return res.destroy();
    if (e instanceof HttpError) return sendJson(res, e.status, {error: e.message}, e.headers);
    console.error("[error]", e); // details stay in the server log
    return sendJson(res, 500, {error: "Something went wrong. Please try again."});
  }
}

const server = http.createServer({maxHeaderSize: 8192}, handle);
server.headersTimeout = 10000;  // slow-request (slowloris) protection
server.requestTimeout = 15000;
server.keepAliveTimeout = 5000;
server.maxRequestsPerSocket = 100;
server.on("clientError", (err, socket) => { if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); });

server.listen(config.port, config.host, () => {
  console.log(`Coach booking running at http://${config.host === "0.0.0.0" ? "localhost" : config.host}:${config.port}`);
  if (!getSetting(db, "coach_password", null)) console.log("! No coach password yet. Run: npm run setup");
  if (!config.secureCookies) console.log("! SECURE_COOKIES is off: fine for local testing, turn it on behind HTTPS.");
  console.log(`Anti-spam: up to ${config.bookingsPerHour} bookings per connection per hour.`);
  reminders.start();
});

function shutdown() { server.close(() => { db.close(); process.exit(0); }); setTimeout(() => process.exit(0), 3000).unref(); }
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
