"use strict";
// All settings come from environment variables or a local .env file (never commit .env).
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

// Minimal .env loader (no dependency). Format: KEY=value, # for comments.
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (/^".*"$|^'.*'$/.test(v)) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadEnvFile(path.join(ROOT, ".env"));

const env = process.env;
const bool = v => /^(1|true|yes)$/i.test(String(v || ""));

// Every date/time in the app is the coach's local time.
process.env.TZ = env.TIMEZONE || "Asia/Beirut";

const config = Object.freeze({
  root: ROOT,
  port: Number(env.PORT) || 3000,
  host: env.HOST || "127.0.0.1",
  dbPath: path.resolve(ROOT, env.DB_PATH || "data/booking.db"),
  publicOrigin: (env.PUBLIC_ORIGIN || "").replace(/\/+$/, ""), // e.g. https://book.example.com
  secureCookies: bool(env.SECURE_COOKIES),                     // true when served over HTTPS
  trustProxy: bool(env.TRUST_PROXY),                           // true behind Caddy/nginx
  // Anti-spam: bookings allowed per connection per hour. Strict online (each client has their
  // own address); relaxed when testing on one computer, where every booking shares one address.
  bookingsPerHour: Number(env.BOOKINGS_PER_HOUR) || (env.PUBLIC_ORIGIN ? 5 : 50),
  coach: Object.freeze({
    name: env.COACH_NAME || "Coach Name",
    first: env.COACH_FIRST || "Coach",
    initials: env.COACH_INITIALS || "CN",
    brand: env.BRAND || "Your Clinic",
    tagline: env.TAGLINE || "Athletic Training · Sports Rehab · Injury Prevention",
    whatsapp: (env.COACH_WHATSAPP || "96100000000").replace(/\D/g, ""), // placeholder
    currency: env.CURRENCY || "$",
  }),
  whatsapp: Object.freeze({
    token: env.WHATSAPP_TOKEN || "",
    phoneId: env.WHATSAPP_PHONE_NUMBER_ID || "",
    template: env.WHATSAPP_TEMPLATE || "session_reminder",
    lang: env.WHATSAPP_TEMPLATE_LANG || "en",
    apiVersion: env.WHATSAPP_API_VERSION || "v21.0",
  }),
  reminders: Object.freeze({
    hoursBefore: Number(env.REMINDER_HOURS_BEFORE) || 24,
    quietFrom: 21, // no automatic messages from 9 PM ...
    quietUntil: 8, // ... until 8 AM
    everyMs: 5 * 60e3,
    maxAttempts: 3,
  }),
});

if (config.publicOrigin && !/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(config.publicOrigin)) {
  throw new Error("PUBLIC_ORIGIN must look like https://book.example.com");
}

module.exports = config;
