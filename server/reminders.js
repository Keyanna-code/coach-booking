"use strict";
// Automatic WhatsApp reminders through the official WhatsApp Business Cloud API.
// WhatsApp only lets businesses start a conversation with a PRE-APPROVED template,
// so the wording lives in Meta's template ("session_reminder" by default) with 4 variables:
//   {{1}} client first name, {{2}} service, {{3}} "today"/"tomorrow"/day, {{4}} time
// Without WHATSAPP_TOKEN + WHATSAPP_PHONE_NUMBER_ID this module stays off and the coach
// uses one-tap manual reminders in the app instead.
const S = require("./shared");

function createReminders(db, config, log = console) {
  const wa = config.whatsapp, rc = config.reminders;
  const configured = Boolean(wa.token && wa.phoneId);
  let running = false;

  async function send(b) {
    const svc = S.serviceById(b.service_id) || {name: "session"};
    const params = [b.client_name.split(" ")[0], svc.name, S.whenWord(b.date), S.fmtTime(b.time)];
    const url = `https://graph.facebook.com/${encodeURIComponent(wa.apiVersion)}/${encodeURIComponent(wa.phoneId)}/messages`;
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {Authorization: `Bearer ${wa.token}`, "Content-Type": "application/json"},
      body: JSON.stringify({
        messaging_product: "whatsapp", to: b.client_phone, type: "template",
        template: {name: wa.template, language: {code: wa.lang},
                   components: [{type: "body", parameters: params.map(text => ({type: "text", text}))}]},
      }),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 300).replace(/[\r\n]+/g, " ");
      throw new Error(`WhatsApp API ${res.status}: ${detail}`); // logged server-side only, never sent to browsers
    }
  }

  function markSent(id) {
    db.prepare("UPDATE bookings SET reminded_at = ?, reminder_channel = 'auto', reminder_error = NULL WHERE id = ?").run(Date.now(), id);
  }
  function markFailed(id, err) {
    db.prepare("UPDATE bookings SET reminder_attempts = reminder_attempts + 1, reminder_error = 'Automatic send failed' WHERE id = ?").run(id);
    log.error(`[reminders] booking ${id}: ${err.message}`);
  }

  async function tick() {
    if (!configured || running) return;
    const hour = new Date().getHours();
    if (hour >= rc.quietFrom || hour < rc.quietUntil) return; // don't message people at night
    running = true;
    try {
      const now = Date.now();
      const rows = db.prepare(`SELECT * FROM bookings WHERE status = 'confirmed' AND reminded_at IS NULL
                               AND reminder_attempts < ? AND created_by != 'seed' AND date BETWEEN ? AND ?`)
        .all(rc.maxAttempts, S.ymd(new Date()), S.ymd(S.addDays(new Date(), 3)));
      for (const b of rows) {
        const start = S.startOf(b.date, b.time).getTime();
        if (start <= now || start - now > rc.hoursBefore * 3600e3) continue;
        try { await send(b); markSent(b.id); log.log(`[reminders] sent for booking ${b.id}`); }
        catch (e) { markFailed(b.id, e); }
      }
    } finally { running = false; }
  }

  // Coach pressed "Send now" / "Retry".
  async function sendNow(id) {
    if (!configured) throw new S.HttpError(400, "Automatic WhatsApp isn't connected yet.");
    const b = db.prepare("SELECT * FROM bookings WHERE id = ? AND status = 'confirmed'").get(id);
    if (!b) throw new S.HttpError(404, "Booking not found");
    if (S.startOf(b.date, b.time).getTime() <= Date.now()) throw new S.HttpError(400, "This session has already started.");
    if (b.created_by === "seed") throw new S.HttpError(400, "Demo bookings use fake numbers and can't be messaged.");
    try { await send(b); markSent(id); }
    catch (e) { markFailed(id, e); throw new S.HttpError(502, "WhatsApp didn't accept the message. Check the server log."); }
  }

  return {
    configured,
    sendNow,
    start() {
      if (!configured) { log.log("[reminders] WhatsApp not configured: automatic reminders are OFF (manual one-tap still works)."); return; }
      log.log(`[reminders] automatic reminders ON, ${rc.hoursBefore}h before each session.`);
      setInterval(tick, rc.everyMs).unref();
      setTimeout(tick, 5000).unref();
    },
  };
}

module.exports = {createReminders};
