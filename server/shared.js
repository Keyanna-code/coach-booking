"use strict";
// Services, validation rules and date helpers. The server is the source of truth:
// the browser runs similar checks only for friendlier messages.

// Sample services and prices: confirm the real ones with the coach.
const SERVICES = Object.freeze([
  {id: "assess",  name: "Injury Assessment",     mins: 60, price: 40, icon: "🩺", desc: "First visit: evaluation + recovery plan"},
  {id: "rehab",   name: "Rehab Session",         mins: 60, price: 30, icon: "🦵", desc: "Guided sports rehabilitation"},
  {id: "pt",      name: "Athletic Training",     mins: 60, price: 30, icon: "🏀", desc: "Strength, speed & injury prevention"},
  {id: "virtual", name: "Virtual Coaching Call", mins: 30, price: 20, icon: "💻", desc: "Online check-in by video call"},
].map(Object.freeze));
const serviceById = id => SERVICES.find(s => s.id === id) || null;

const LIMITS = Object.freeze({
  name: 60, notes: 300, template: 600, password: 128,
  bookAheadDays: 21, perPhoneUpcoming: 4,
  maxBookings: 50000, blocked: 366,
});

const RX = Object.freeze({
  bookingId: /^[a-f0-9]{32}$/,
  date: /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/,
  time: /^([01]\d|2[0-3]):[03]0$/,
  name: /^[\p{L}\p{M}][\p{L}\p{M} .'\-]{1,59}$/u,
});
const STATUSES = Object.freeze(["confirmed", "attended", "noshow", "cancelled"]);

// control chars, zero-width chars, bidi overrides (used to disguise text) and angle brackets
const BAD_CHARS = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩﻿<>]/g;
function clean(v, max, multiline = false) {
  if (typeof v !== "string") return "";
  let s = v.slice(0, max * 4).normalize("NFKC");
  s = multiline ? s.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n") : s.replace(/[\r\n]+/g, " ");
  return s.replace(BAD_CHARS, "").replace(/[ \t]{2,}/g, " ").trim().slice(0, max);
}
function normPhone(p) {
  if (typeof p !== "string" && typeof p !== "number") return "";
  let d = String(p).slice(0, 40).replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("961")) return d.slice(0, 15);
  if (d.startsWith("0")) d = d.slice(1);
  if (d.length && d.length <= 8) return "961" + d;
  return d.slice(0, 15);
}
const validPhone = d => typeof d === "string" &&
  (/^961\d{7,8}$/.test(d) || (!d.startsWith("961") && /^[1-9]\d{9,14}$/.test(d)));

const DOWL = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
const MON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const pad = n => String(n).padStart(2, "0");
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseYmd = s => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const toMin = t => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
const toTime = m => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const isRealDate = s => typeof s === "string" && RX.date.test(s) && ymd(parseYmd(s)) === s;
const startOf = (date, time) => { const d = parseYmd(date); const m = toMin(time); d.setHours(Math.floor(m / 60), m % 60, 0, 0); return d; };
const fmtTime = t => { let [h, m] = t.split(":").map(Number); const ap = h < 12 ? "AM" : "PM"; h = h % 12 || 12; return `${h}:${pad(m)} ${ap}`; };
const fmtDay = s => { const d = parseYmd(s); return `${DOWL[d.getDay()]}, ${d.getDate()} ${MON[d.getMonth()]}`; };
function whenWord(date) {
  const t = ymd(new Date()), tm = ymd(addDays(new Date(), 1));
  return date === t ? "today" : date === tm ? "tomorrow" : "on " + fmtDay(date);
}

// Working hours: {0..6: null | [openHour, closeHour]}, hours between 6 and 22.
function validHours(h) {
  if (!h || typeof h !== "object" || Array.isArray(h)) return null;
  const out = {};
  for (let i = 0; i < 7; i++) {
    const v = h[i];
    if (v === null || v === undefined || v === false) { out[i] = null; continue; }
    if (!Array.isArray(v) || v.length !== 2 || !Number.isInteger(v[0]) || !Number.isInteger(v[1]) ||
        v[0] < 6 || v[1] > 22 || v[0] >= v[1]) return null;
    out[i] = [v[0], v[1]];
  }
  return out;
}

class HttpError extends Error {
  constructor(status, message, headers = {}) { super(message); this.status = status; this.headers = headers; }
}

module.exports = {
  SERVICES, serviceById, LIMITS, RX, STATUSES, clean, normPhone, validPhone,
  pad, ymd, parseYmd, addDays, toMin, toTime, isRealDate, startOf, fmtTime, fmtDay, whenWord,
  validHours, HttpError,
};
