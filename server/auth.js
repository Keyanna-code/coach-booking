"use strict";
// Coach login: scrypt-hashed password, random session tokens (only their hash is stored),
// idle + absolute expiry, and exponential lockout after failed logins.
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const scrypt = promisify(crypto.scrypt);

const SCRYPT = Object.freeze({N: 32768, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024});
const SESSION_ABSOLUTE_MS = 12 * 3600e3;
const SESSION_IDLE_MS = 30 * 60e3;

const COMMON = new Set(["password","password1","password123","1234567890","qwertyuiop","iloveyou12","123456789a",
  "lebanon123","basketball","football12","trainer123","coach12345","welcome123","admin12345"]);

// `personal`: words that must not make up the password (coach name, brand, ...)
function passwordProblem(pw, personal = []) {
  if (typeof pw !== "string" || pw.length < 10) return "Password must be at least 10 characters.";
  if (pw.length > 128) return "Password must be at most 128 characters.";
  const flat = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
  const p = flat(pw), words = personal.map(flat).filter(w => w.length >= 3);
  if (COMMON.has(pw.toLowerCase()) || /^(.)\1+$/.test(pw) ||
      words.some(w => p.replace(/\d+/g, "") === w || p === w)) return "That password is too easy to guess.";
  return null;
}

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(pw, salt, SCRYPT.keylen, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${hash.toString("base64")}`;
}
async function verifyPassword(pw, stored) {
  const parts = String(stored).split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4], "base64"), expected = Buffer.from(parts[5], "base64");
  const got = await scrypt(pw, salt, expected.length, {N, r, p, maxmem: SCRYPT.maxmem});
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

const sha256 = s => crypto.createHash("sha256").update(s).digest("hex");

function createSession(db, ip, ua) {
  const token = crypto.randomBytes(32).toString("base64url");
  const now = Date.now();
  db.prepare("DELETE FROM sessions WHERE expires_at < ? OR last_seen < ?").run(now, now - SESSION_IDLE_MS);
  db.prepare("INSERT INTO sessions (id_hash, created_at, expires_at, last_seen, ip, ua) VALUES (?, ?, ?, ?, ?, ?)")
    .run(sha256(token), now, now + SESSION_ABSOLUTE_MS, now, String(ip).slice(0, 64), String(ua || "").slice(0, 200));
  return token;
}
function getSession(db, token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const now = Date.now(), id = sha256(token);
  const s = db.prepare("SELECT * FROM sessions WHERE id_hash = ?").get(id);
  if (!s) return null;
  if (s.expires_at < now || s.last_seen < now - SESSION_IDLE_MS) {
    db.prepare("DELETE FROM sessions WHERE id_hash = ?").run(id);
    return null;
  }
  if (now - s.last_seen > 30e3) db.prepare("UPDATE sessions SET last_seen = ? WHERE id_hash = ?").run(now, id);
  return s;
}
const destroySession = (db, token) => { if (typeof token === "string" && token) db.prepare("DELETE FROM sessions WHERE id_hash = ?").run(sha256(token)); };
const destroyAllSessions = db => db.exec("DELETE FROM sessions");

// Lockout: `free` failures allowed, then base * 2^n wait (max 1 hour).
function lockState(db, key) { return db.prepare("SELECT fails, until FROM login_attempts WHERE key = ?").get(key) || {fails: 0, until: 0}; }
function recordFail(db, key, free, baseMs) {
  const fails = lockState(db, key).fails + 1;
  const until = fails >= free ? Date.now() + Math.min(3600e3, baseMs * 2 ** (fails - free)) : 0;
  db.prepare("INSERT INTO login_attempts (key, fails, until) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET fails = excluded.fails, until = excluded.until")
    .run(key, fails, until);
}
const clearFails = (db, key) => db.prepare("DELETE FROM login_attempts WHERE key = ?").run(key);

module.exports = {
  passwordProblem, hashPassword, verifyPassword, createSession, getSession, destroySession, destroyAllSessions,
  lockState, recordFail, clearFails, SESSION_ABSOLUTE_MS,
};
