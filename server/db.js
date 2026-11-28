"use strict";
// SQLite storage (built into Node 22). Every query uses ? placeholders, never string building,
// so SQL injection is not possible through user input.
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { validHours, ymd } = require("./shared");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bookings (
  id                TEXT PRIMARY KEY CHECK (length(id) = 32),
  service_id        TEXT NOT NULL,
  date              TEXT NOT NULL,
  time              TEXT NOT NULL,
  mins              INTEGER NOT NULL CHECK (mins BETWEEN 15 AND 240),
  client_name       TEXT NOT NULL CHECK (length(client_name) <= 60),
  client_phone      TEXT NOT NULL CHECK (length(client_phone) <= 15),
  notes             TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 300),
  status            TEXT NOT NULL CHECK (status IN ('confirmed','attended','noshow','cancelled')),
  created_at        INTEGER NOT NULL,
  created_by        TEXT NOT NULL CHECK (created_by IN ('client','coach','seed')),
  reminded_at       INTEGER,
  reminder_channel  TEXT,
  reminder_attempts INTEGER NOT NULL DEFAULT 0,
  reminder_error    TEXT
);
CREATE INDEX IF NOT EXISTS bookings_date ON bookings(date);
CREATE INDEX IF NOT EXISTS bookings_phone ON bookings(client_phone);
CREATE TABLE IF NOT EXISTS blocked (date TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL, ip TEXT NOT NULL DEFAULT '', ua TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, fails INTEGER NOT NULL, until INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT ''
);
`;

const DEFAULT_HOURS = Object.freeze({0: null, 1: [8, 20], 2: [8, 20], 3: [8, 20], 4: [8, 20], 5: [8, 20], 6: [9, 15]});
const DEFAULT_TEMPLATE = "Hi {name} 👋 Quick reminder: your {service} with Coach {coach} is {when} at {time}.\n\nReply 1 to confirm ✅ or 2 to reschedule 🔄";

function openDb(file) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  return db;
}

function getSetting(db, key, fallback) {
  const r = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  if (!r) return fallback;
  try { return JSON.parse(r.value); } catch { return fallback; }
}
function setSetting(db, key, value) {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, JSON.stringify(value));
}
const getHours = db => validHours(getSetting(db, "hours", null)) || {...DEFAULT_HOURS};
const getTemplate = db => { const t = getSetting(db, "template", null); return typeof t === "string" && t ? t : DEFAULT_TEMPLATE; };
const getBlocked = db => db.prepare("SELECT date FROM blocked WHERE date >= ? ORDER BY date").all(ymd(new Date())).map(r => r.date);

function audit(db, actor, action, detail = "", ip = "") {
  db.prepare("INSERT INTO audit (at, actor, action, detail, ip) VALUES (?, ?, ?, ?, ?)")
    .run(Date.now(), actor, action, String(detail).slice(0, 500), String(ip).slice(0, 64));
}

// Run fn inside a write-locked transaction (prevents double bookings).
function tx(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try { const r = fn(); db.exec("COMMIT"); return r; }
  catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
}

module.exports = {openDb, getSetting, setSetting, getHours, getTemplate, getBlocked, audit, tx, DEFAULT_HOURS, DEFAULT_TEMPLATE};
