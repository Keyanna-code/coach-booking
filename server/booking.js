"use strict";
const crypto = require("node:crypto");
const S = require("./shared");
const { getHours, tx } = require("./db");

const isBlocked = (db, date) => !!db.prepare("SELECT 1 AS x FROM blocked WHERE date = ?").get(date);
function isOpen(db, date, hours = getHours(db)) {
  return S.isRealDate(date) && !!hours[S.parseYmd(date).getDay()] && !isBlocked(db, date);
}
function bookableDates() {
  const a = [];
  for (let i = 0; i < S.LIMITS.bookAheadDays; i++) a.push(S.ymd(S.addDays(new Date(), i)));
  return a;
}
function slotsFor(db, date, mins, hours = getHours(db)) {
  if (!isOpen(db, date, hours)) return [];
  const [o, c] = hours[S.parseYmd(date).getDay()];
  const taken = db.prepare("SELECT time, mins FROM bookings WHERE date = ? AND status != 'cancelled'").all(date)
    .map(b => [S.toMin(b.time), S.toMin(b.time) + b.mins]);
  const now = new Date(), today = date === S.ymd(now), nowMin = now.getHours() * 60 + now.getMinutes();
  const out = [];
  for (let t = o * 60; t + mins <= c * 60; t += 30) {
    if (today && t <= nowMin + 60) continue; // at least 1 hour notice
    out.push({time: S.toTime(t), free: !taken.some(([a, b]) => t < b && t + mins > a)});
  }
  return out;
}

// Public availability: only free/taken per time slot. Never names, phones or notes.
function availability(db, serviceId) {
  const svc = S.serviceById(serviceId);
  if (!svc) throw new S.HttpError(400, "Unknown service");
  const hours = getHours(db);
  return bookableDates().map(date => {
    const open = isOpen(db, date, hours);
    return {date, open, slots: open ? slotsFor(db, date, svc.mins, hours) : []};
  });
}

function createBooking(db, body, {isCoach, rateOk}) {
  const svc = S.serviceById(body.serviceId);
  if (!svc) throw new S.HttpError(400, "Please pick a service");
  // Honeypot: a hidden field humans never fill. Pretend success, store nothing.
  if (typeof body.website === "string" && body.website.length > 0) return {honeypot: true};
  if (!S.isRealDate(body.date) || !bookableDates().includes(body.date)) throw new S.HttpError(400, "Please pick a valid date");
  if (typeof body.time !== "string" || !S.RX.time.test(body.time)) throw new S.HttpError(400, "Please pick a valid time");
  const name = S.clean(body.name, S.LIMITS.name);
  if (!S.RX.name.test(name)) throw new S.HttpError(400, "Please enter your name using letters only");
  const phone = S.normPhone(body.phone);
  if (!S.validPhone(phone)) throw new S.HttpError(400, "Please enter a valid WhatsApp number");
  const notes = S.clean(body.notes, S.LIMITS.notes, true);
  if (!isCoach && !rateOk()) throw new S.HttpError(429, "Too many bookings from this connection. Please try again later.");

  return tx(db, () => {
    const slot = slotsFor(db, body.date, svc.mins).find(s => s.time === body.time);
    if (!slot || !slot.free) throw new S.HttpError(409, "That time is no longer available. Please pick another.");
    const now = new Date();
    const mine = db.prepare("SELECT date, time FROM bookings WHERE client_phone = ? AND status = 'confirmed' AND date >= ?")
      .all(phone, S.ymd(now)).filter(b => S.startOf(b.date, b.time) > now);
    if (mine.some(b => b.date === body.date)) throw new S.HttpError(409, "This number already has a session that day.");
    if (!isCoach && mine.length >= S.LIMITS.perPhoneUpcoming)
      throw new S.HttpError(409, "This number already has 4 upcoming sessions. Message the coach to book more.");
    if (db.prepare("SELECT COUNT(*) AS n FROM bookings").get().n >= S.LIMITS.maxBookings)
      throw new S.HttpError(503, "Online booking is full right now. Please message the coach.");
    const id = crypto.randomBytes(16).toString("hex");
    db.prepare(`INSERT INTO bookings (id, service_id, date, time, mins, client_name, client_phone, notes, status, created_at, created_by)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`)
      .run(id, svc.id, body.date, body.time, svc.mins, name, phone, notes, Date.now(), isCoach ? "coach" : "client");
    return {id, serviceId: svc.id, date: body.date, time: body.time, mins: svc.mins, name, notes};
  });
}

module.exports = {isOpen, slotsFor, availability, bookableDates, createBooking};
