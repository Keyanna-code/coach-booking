"use strict";
(() => {
const appEl = document.getElementById("app");

/* ---------- anti-clickjacking (the server also sends frame-ancestors 'none') ---------- */
if (window.top !== window.self) { appEl.textContent = "For your security, open this page directly."; return; }

/* ---------- escape-by-default HTML templating ----------
   Every ${value} is HTML-escaped unless it was itself built with html``.
   Only mount() writes HTML, and only through the Trusted Types policy the server's CSP allows. */
const ttPolicy = (window.trustedTypes && window.trustedTypes.createPolicy)
  ? window.trustedTypes.createPolicy("app-html", {createHTML: s => s}) : null;
class SafeHTML { constructor(s){ this.s = s; Object.freeze(this); } }
const ESC = {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;","`":"&#96;","=":"&#61;"};
const esc = v => String(v).replace(/[&<>"'`=]/g, c => ESC[c]);
function part(v){
  if (v instanceof SafeHTML) return v.s;
  if (Array.isArray(v)) return v.map(part).join("");
  if (v === null || v === undefined || v === false) return "";
  return esc(v);
}
function html(strings, ...vals){ let out = strings[0]; for (let i = 0; i < vals.length; i++) out += part(vals[i]) + strings[i + 1]; return new SafeHTML(out); }
const FLAGS = new Set(["disabled","selected","checked"]);
const flag = (cond, name) => { if (!FLAGS.has(name)) throw new Error("bad flag"); return cond ? new SafeHTML(name) : ""; };
function mount(el, safe){
  if (!(safe instanceof SafeHTML)) throw new TypeError("Refusing to render unescaped HTML");
  el.innerHTML = ttPolicy ? ttPolicy.createHTML(safe.s) : safe.s;
}

/* ---------- validation: mirrors the server for friendly messages (the server re-checks all of it) ---------- */
const LIMITS = Object.freeze({name: 60, notes: 300, template: 600, password: 128, idleMs: 15 * 60e3});
const RX = Object.freeze({
  id: /^[a-f0-9]{32}$/,
  date: /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/,
  time: /^([01]\d|2[0-3]):[03]0$/,
  name: /^[\p{L}\p{M}][\p{L}\p{M} .'\-]{1,59}$/u,
});
const STATUSES = Object.freeze(["confirmed","attended","noshow","cancelled"]);
const TABS = Object.freeze(["schedule","reminders","insights","settings"]);
const BAD_CHARS = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩﻿<>]/g;
function clean(v, max, multiline = false){
  let s = String(v ?? "").slice(0, max * 4).normalize("NFKC");
  s = multiline ? s.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n") : s.replace(/[\r\n]+/g, " ");
  return s.replace(BAD_CHARS, "").replace(/[ \t]{2,}/g, " ").trim().slice(0, max);
}
function normPhone(p){
  let d = String(p ?? "").slice(0, 40).replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("961")) return d.slice(0, 15);
  if (d.startsWith("0")) d = d.slice(1);
  if (d.length && d.length <= 8) return "961" + d;
  return d.slice(0, 15);
}
const validPhone = d => /^961\d{7,8}$/.test(d) || (!d.startsWith("961") && /^[1-9]\d{9,14}$/.test(d));
const waLink = (phone, text) => `https://wa.me/${normPhone(phone)}?text=${encodeURIComponent(String(text).slice(0, 1500))}`;

/* ---------- dates ---------- */
const DOW = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
const DOWL = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
const MON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const pad = n => String(n).padStart(2,"0");
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
const parseYmd = s => { const [y,m,d] = s.split("-").map(Number); return new Date(y,m-1,d); };
const addDays = (d,n) => { const x = new Date(d); x.setDate(x.getDate()+n); return x; };
const toMin = t => { const [h,m] = t.split(":").map(Number); return h*60+m; };
const toTime = m => `${pad(Math.floor(m/60))}:${pad(m%60)}`;
const fmtTime = t => { let [h,m] = t.split(":").map(Number); const ap = h<12?"AM":"PM"; h = h%12||12; return `${h}:${pad(m)} ${ap}`; };
const fmtDay = s => { const d = parseYmd(s); return `${DOWL[d.getDay()]}, ${d.getDate()} ${MON[d.getMonth()]}`; };
const startOf = b => { const d = parseYmd(b.date); const m = toMin(b.time); d.setHours(Math.floor(m/60), m%60, 0, 0); return d; };
function whenWord(date){
  const t = ymd(new Date()), tm = ymd(addDays(new Date(),1));
  return date === t ? "today" : date === tm ? "tomorrow" : "on " + fmtDay(date);
}

/* ---------- server API ---------- */
class ApiError extends Error { constructor(status, msg){ super(msg); this.status = status; } }
async function api(method, path, body){
  const opt = {method, credentials: "same-origin", cache: "no-store", headers: {"Accept": "application/json"}};
  if (body !== undefined) { opt.headers["Content-Type"] = "application/json"; opt.body = JSON.stringify(body); }
  let res;
  try { res = await fetch(path, opt); } catch (e) { throw new ApiError(0, "Can't reach the server. Check your connection."); }
  let data = null; try { data = await res.json(); } catch (e) {}
  if (!res.ok) throw new ApiError(res.status, (data && typeof data.error === "string" && data.error.slice(0, 200)) || "Something went wrong");
  return data;
}

/* ---------- state ---------- */
let CFG = null, SERVICES = [];
const svc = id => SERVICES.find(s => s.id === id) || SERVICES[0];
const money = n => CFG.coach.currency + n;
const ui = {
  view: "client", step: 1, sel: {}, avail: null, availFor: null, last: null, busy: false,
  coachState: "unknown", // unknown | login | ready
  coach: null, tab: "schedule", day: "",
};

function toast(msg, ms = 2600){
  const t = document.getElementById("toast");
  t.textContent = String(msg); // textContent never parses HTML
  t.classList.add("show"); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), ms);
}
const toastError = msg => toast(msg, 6000); // problems stay on screen long enough to read

function render(){
  const parts = CFG.coach.brand.split(" ");
  const locked = ui.coachState !== "ready";
  let body;
  if (ui.view === "client") body = renderClient();
  else if (ui.coachState === "ready") body = renderCoach();
  else if (ui.coachState === "login") body = renderLogin();
  else body = html`<div class="spinner" aria-label="Loading"></div>`;
  mount(appEl, html`
    <div class="topbar">
      <div class="logo">${parts[0]}<span>${parts.slice(1).join(" ")}</span></div>
      <div class="switch">
        <button data-a="view" data-v="client" class="${ui.view==="client"?"on":""}">Client</button>
        <button data-a="view" data-v="coach" class="${ui.view==="coach"?"on":""}">Coach${ui.view==="coach" && locked ? " 🔒" : ""}</button>
      </div>
    </div>
    ${body}`);
  appEl.querySelectorAll(".bars span[data-h]").forEach(el => {
    el.style.height = Math.min(100, Math.max(0, Number(el.dataset.h) || 0)) + "%"; // CSSOM: allowed by CSP
  });
  const on = appEl.querySelector(".day.on"); if (on) on.scrollIntoView({inline:"center", block:"nearest"});
  const pw = appEl.querySelector("#pw"); if (pw) pw.focus();
}

/* ================= client side ================= */
function renderClient(){
  const s = ui.sel;
  const steps = html`<div class="steps">${[1,2,3].map(n => html`<i class="${ui.step>=n?"on":""}"></i>`)}</div>`;
  if (ui.step === 1) {
    return html`
      <div class="card hero">
        <div class="avatar">${CFG.coach.initials}</div>
        <div><h1>${CFG.coach.name}</h1><div class="muted small">${CFG.coach.tagline}</div></div>
      </div>
      ${steps}
      <h2>What would you like to book?</h2>
      <div class="stack">${SERVICES.map(v => html`
        <button class="svc" data-a="pick-svc" data-v="${v.id}">
          <div class="ic">${v.icon}</div>
          <div class="grow"><b>${v.name}</b><div class="muted small">${v.desc} · ${v.mins} min</div></div>
          <div class="price">${money(v.price)}</div>
        </button>`)}
      </div>`;
  }
  if (ui.step === 2) {
    const v = svc(s.serviceId);
    if (ui.availFor !== s.serviceId || !ui.avail) return html`<button class="back" data-a="step" data-v="1">← Back</button>${steps}<div class="spinner" aria-label="Loading times"></div>`;
    const days = ui.avail;
    const cur = days.find(d => d.date === s.date && d.open);
    if (!cur) { const first = days.find(d => d.open && d.slots.some(x => x.free)) || days.find(d => d.open) || days[0]; s.date = first.date; }
    const day = days.find(d => d.date === s.date);
    return html`
      <button class="back" data-a="step" data-v="1">← Back</button>
      ${steps}
      <h2>${v.icon} ${v.name}: pick a time</h2>
      <div class="strip">${days.map(d => { const dd = parseYmd(d.date); return html`
        <button class="day ${d.date===s.date?"on":""}" data-a="pick-date" data-v="${d.date}" ${flag(!d.open,"disabled")}>
          <small>${DOW[dd.getDay()]}</small><b>${dd.getDate()}</b><small>${d.open ? MON[dd.getMonth()] : "Closed"}</small>
        </button>`; })}
      </div>
      <h3 class="muted small mt8">${fmtDay(s.date)}</h3>
      ${day && day.slots.length ? html`<div class="slots">${day.slots.map(x => html`
        <button class="slot ${s.time===x.time?"on":""}" data-a="pick-time" data-v="${x.time}" ${flag(!x.free,"disabled")}>${fmtTime(x.time)}</button>`)}</div>`
        : html`<div class="empty">No times left this day. Try another date.</div>`}
      <div class="mt16"><button class="btn primary block" data-a="step" data-v="3" ${flag(!s.time,"disabled")}>Continue</button></div>`;
  }
  if (ui.step === 3) {
    const v = svc(s.serviceId);
    return html`
      <button class="back" data-a="step" data-v="2">← Back</button>
      ${steps}
      <h2>Your details</h2>
      <div class="card stack">
        <dl class="sum">
          <dt>Session</dt><dd>${v.icon} ${v.name}</dd>
          <dt>When</dt><dd>${fmtDay(s.date)} · ${fmtTime(s.time)}</dd>
          <dt>Duration</dt><dd>${v.mins} min</dd>
          <dt>Price</dt><dd>${money(v.price)}</dd>
        </dl>
      </div>
      <div class="stack mt12">
        <div><label for="f-name">Full name</label><input id="f-name" value="${s.name||""}" maxlength="${LIMITS.name}" placeholder="e.g. Karim Haddad" autocomplete="name" spellcheck="false"></div>
        <div><label for="f-phone">WhatsApp number</label><input id="f-phone" value="${s.phone||""}" maxlength="20" placeholder="e.g. 70 123 456" inputmode="tel" autocomplete="tel"></div>
        <div><label for="f-notes">Injury or goal (optional)</label><textarea id="f-notes" maxlength="${LIMITS.notes}" placeholder="e.g. Sprained right ankle 2 weeks ago, want to get back to basketball">${s.notes||""}</textarea></div>
        <div class="hp" aria-hidden="true"><label for="f-web">Leave this empty</label><input id="f-web" tabindex="-1" autocomplete="off"></div>
        <button class="btn primary block" data-a="confirm" ${flag(ui.busy,"disabled")}>${ui.busy ? "Booking…" : "Confirm booking"}</button>
        <div class="muted tiny center">You'll get a WhatsApp reminder before your session.</div>
      </div>`;
  }
  const b = ui.last;
  if (!b) { ui.step = 1; return renderClient(); }
  const v = svc(b.serviceId);
  const msg = `Hi Coach ${CFG.coach.first}! I just booked a ${v.name} on ${fmtDay(b.date)} at ${fmtTime(b.time)}.\nName: ${b.name}${b.notes ? `\nNote: ${b.notes}` : ""}`;
  return html`
    <div class="card success stack">
      <div class="big">✅</div>
      <h2>You're booked!</h2>
      <div class="muted">${v.icon} ${v.name}<br>${fmtDay(b.date)} at ${fmtTime(b.time)}</div>
    </div>
    <div class="stack mt12">
      ${appleFirst
        ? [html`<button class="btn block" data-a="ics">🗓️ Add to Apple Calendar</button>`,
           html`<a class="btn block" target="_blank" rel="noopener noreferrer" href="${googleCalLink(b)}">📅 Add to Google Calendar</a>`]
        : [html`<a class="btn block" target="_blank" rel="noopener noreferrer" href="${googleCalLink(b)}">📅 Add to Google Calendar</a>`,
           html`<button class="btn block" data-a="ics">🗓️ Add to Apple / other calendar</button>`]}
      <a class="btn wa block" target="_blank" rel="noopener noreferrer" href="${waLink(CFG.coach.whatsapp, msg)}">💬 Message the coach on WhatsApp</a>
      <button class="btn block" data-a="again">Book another session</button>
    </div>`;
}

async function loadAvail(serviceId){
  ui.avail = null; ui.availFor = null; render();
  try {
    const r = await api("GET", `/api/public/availability?service=${encodeURIComponent(serviceId)}`);
    if (ui.sel.serviceId !== serviceId) return; // user moved on
    ui.avail = Array.isArray(r.days) ? r.days : []; ui.availFor = serviceId;
  } catch (e) { toastError(e.message); ui.step = 1; }
  render();
}

async function confirmBooking(){
  captureForm();
  const s = ui.sel;
  const name = clean(s.name, LIMITS.name), phone = normPhone(s.phone);
  if (!RX.name.test(name)) return toast("Please enter your name using letters only");
  if (!validPhone(phone)) return toast("Please enter a valid WhatsApp number");
  ui.busy = true; render();
  try {
    const r = await api("POST", "/api/public/bookings", {
      serviceId: s.serviceId, date: s.date, time: s.time, name, phone: s.phone, notes: clean(s.notes, LIMITS.notes, true), website: s.hp || "",
    });
    if (!r.booking) { ui.sel = {}; ui.step = 1; toast("Thanks! Booking received"); }
    else { ui.last = r.booking; ui.step = 4; ui.sel = {}; ui.avail = null; ui.availFor = null; }
    if (ui.coachState === "ready") loadCoach();
  } catch (e) {
    toastError(e.message);
    if (e.status === 409 && !/already has/.test(e.message)) { s.time = null; ui.step = 2; ui.busy = false; return loadAvail(s.serviceId); }
  } finally { ui.busy = false; }
  render();
}

function captureForm(){
  const n = document.getElementById("f-name"); if (!n) return;
  ui.sel.name = clean(n.value, LIMITS.name);
  ui.sel.phone = String(document.getElementById("f-phone").value).slice(0, 20);
  ui.sel.notes = clean(document.getElementById("f-notes").value, LIMITS.notes, true);
  ui.sel.hp = String(document.getElementById("f-web").value).slice(0, 100);
}

/* ================= coach: login ================= */
function renderLogin(){
  return html`
    <div class="card stack lock">
      <div class="big">🔒</div>
      <h2 class="center">Coach area</h2>
      <div><label for="pw">Password</label><input id="pw" type="password" maxlength="${LIMITS.password}" autocomplete="current-password" ${flag(ui.busy,"disabled")}></div>
      <button class="btn primary block" data-a="login" ${flag(ui.busy,"disabled")}>${ui.busy ? "Checking…" : "Log in"}</button>
      <p class="muted tiny center">Too many wrong tries locks logins for a while.</p>
    </div>`;
}
async function login(){
  const pw = (document.getElementById("pw") || {}).value || "";
  if (!pw) return toast("Enter your password");
  ui.busy = true; render();
  try { await api("POST", "/api/coach/login", {password: pw}); toast("Welcome back, Coach"); ui.busy = false; await loadCoach(); }
  catch (e) { toastError(e.message); }
  finally { ui.busy = false; render(); }
}
async function logout(msg){
  try { await api("POST", "/api/coach/logout", {}); } catch (e) {}
  ui.coach = null; ui.coachState = "login";
  if (msg) toast(msg);
  render();
}
async function loadCoach(){
  try {
    ui.coach = await api("GET", "/api/coach/data");
    ui.coachState = "ready";
    if (!ui.day) ui.day = nextWorkDay();
  } catch (e) { coachError(e); }
  render();
}
function coachError(e){
  if (e.status === 401) {
    if (ui.coachState === "ready") toast("Your session ended. Please log in again");
    ui.coach = null; ui.coachState = "login";
  }
  else toastError(e.message);
}
async function coachDo(method, path, body, okMsg){
  try { await api(method, path, body); if (okMsg) toast(okMsg); await loadCoach(); }
  catch (e) { coachError(e); render(); }
}

/* ================= coach: views ================= */
const C = () => ui.coach;
const isOpenC = date => !!C().settings.hours[parseYmd(date).getDay()] && !C().settings.blocked.includes(date);
function nextWorkDay(){ for (let i = 0; i < 14; i++) { const d = ymd(addDays(new Date(), i)); if (isOpenC(d)) return d; } return ymd(new Date()); }
function remindersDue(){
  const now = new Date();
  return C().bookings.filter(b => b.status === "confirmed" && startOf(b) > now && startOf(b) - now < 48*3600e3)
    .sort((a,b) => startOf(a) - startOf(b));
}
function reminderText(b){
  return C().settings.template
    .replaceAll("{name}", b.clientName.split(" ")[0]).replaceAll("{service}", svc(b.serviceId).name)
    .replaceAll("{coach}", CFG.coach.first).replaceAll("{when}", whenWord(b.date))
    .replaceAll("{day}", fmtDay(b.date)).replaceAll("{time}", fmtTime(b.time));
}

function renderCoach(){
  const due = remindersDue().filter(b => !b.reminded && !(C().autoReminders && !b.reminderError && !b.demo)).length;
  const tabs = [["schedule","🗓️","Schedule"],["reminders","🔔","Reminders"],["insights","📊","Insights"],["settings","⚙️","Settings"]];
  const views = {schedule: coachSchedule, reminders: coachReminders, insights: coachInsights, settings: coachSettings};
  return html`${views[ui.tab]()}
    <nav class="nav"><div class="in">${tabs.map(([k,i,l]) => html`
      <button data-a="tab" data-v="${k}" class="${ui.tab===k?"on":""}"><span class="i">${i}</span>${l}
        ${k==="reminders" && due ? html`<span class="badge">${due}</span>` : ""}</button>`)}
    </div></nav>`;
}

function statusChip(b){
  if (b.status === "attended") return html`<span class="chip ok">Attended</span>`;
  if (b.status === "noshow") return html`<span class="chip bad">No-show</span>`;
  if (b.status === "cancelled") return html`<span class="chip">Cancelled</span>`;
  if (b.reminded) return html`<span class="chip ok">${b.reminderChannel === "auto" ? "Auto-reminded" : "Reminded"}</span>`;
  if (b.reminderError) return html`<span class="chip bad">Send failed</span>`;
  if (b.isNew) return html`<span class="chip acc">New</span>`;
  if (C().autoReminders && !b.demo) return html`<span class="chip info">Scheduled</span>`;
  return html`<span class="chip warn">Not reminded</span>`;
}

function bookingCard(b){
  const v = svc(b.serviceId), past = startOf(b) <= new Date();
  let actions = "";
  if (b.status === "confirmed") {
    actions = past
      ? html`<button class="btn sm" data-a="status" data-id="${b.id}" data-v="attended">✓ Attended</button>
             <button class="btn sm" data-a="status" data-id="${b.id}" data-v="noshow">✗ No-show</button>`
      : html`<a class="btn sm wa" target="_blank" rel="noopener noreferrer" data-a="remind" data-id="${b.id}" href="${waLink(b.clientPhone, reminderText(b))}">💬 Remind</a>
             <button class="btn sm" data-a="status" data-id="${b.id}" data-v="cancelled">Cancel</button>`;
  } else if (b.status !== "cancelled") {
    actions = html`<button class="btn sm" data-a="status" data-id="${b.id}" data-v="confirmed">Undo</button>`;
  }
  const t = fmtTime(b.time);
  return html`
    <div class="card bk">
      <div class="time">${t.slice(0,-3)}<small>${t.slice(-2)} · ${b.mins}m</small></div>
      <div class="grow stack">
        <div class="row between"><b>${b.clientName}</b>${statusChip(b)}</div>
        <div class="muted small">${v.icon} ${v.name} · +${b.clientPhone}${b.demo ? " · demo" : ""}</div>
        ${b.notes ? html`<div class="small">📝 ${b.notes}</div>` : ""}
        ${actions ? html`<div class="row wrap">${actions}</div>` : ""}
      </div>
    </div>`;
}

function coachSchedule(){
  const today = ymd(new Date());
  const days = []; for (let i = -7; i < 21; i++) days.push(ymd(addDays(new Date(), i)));
  if (!days.includes(ui.day)) ui.day = nextWorkDay();
  const list = C().bookings.filter(b => b.date === ui.day).sort((a,b) => toMin(a.time) - toMin(b.time));
  const active = list.filter(b => b.status !== "cancelled");
  const todays = C().bookings.filter(b => b.date === today && b.status === "confirmed" && startOf(b) > new Date()).length;
  const hr = new Date().getHours();
  const greet = hr < 12 ? "Good morning" : hr < 18 ? "Good afternoon" : "Good evening";
  const manualDue = remindersDue().filter(b => !b.reminded && (!C().autoReminders || b.reminderError || b.demo)).length;
  return html`
    <div class="card stack">
      <div class="row between"><div><b>${greet}, Coach ${CFG.coach.first} 👋</b>
        <div class="muted small">${todays ? `${todays} session${todays>1?"s":""} still ahead today` : "No more sessions today"}</div></div>
        <div class="avatar sm">${CFG.coach.initials}</div></div>
      ${manualDue ? html`<button class="btn primary block" data-a="tab" data-v="reminders">🔔 ${manualDue} reminder${manualDue>1?"s":""} need you</button>`
        : html`<div class="note">✅ ${C().autoReminders ? "Reminders are going out automatically." : "All upcoming clients have been reminded."}</div>`}
    </div>
    <h2>Schedule</h2>
    <div class="strip">${days.map(d => { const dd = parseYmd(d); const has = C().bookings.some(b => b.date === d && b.status !== "cancelled"); return html`
      <button class="day ${d===ui.day?"on":""}" data-a="sched-day" data-v="${d}">
        <small>${d===today ? "Today" : DOW[dd.getDay()]}</small><b>${dd.getDate()}</b><small>${MON[dd.getMonth()]}</small><span class="dot ${has?"has":""}"></span>
      </button>`; })}
    </div>
    <div class="dayhead"><b>${fmtDay(ui.day)}</b>
      <span class="muted small">${isOpenC(ui.day) ? `${active.length} booked` : "Closed"}</span></div>
    <div class="stack">${list.length ? list.map(bookingCard) : html`<div class="card empty">No bookings this day.</div>`}</div>
    <div class="mt16"><button class="btn block" data-a="book-for-client">+ Book for a client</button></div>`;
}

function coachReminders(){
  const auto = C().autoReminders, list = remindersDue();
  const needsYou = list.filter(b => !b.reminded && (!auto || b.reminderError || b.demo));
  const scheduled = list.filter(b => !b.reminded && auto && !b.reminderError && !b.demo);
  const sent = list.filter(b => b.reminded);
  const sample = list[0];
  const item = b => { const v = svc(b.serviceId); return html`
    <div class="card row between">
      <div><b>${b.clientName}</b><div class="muted small">${v.icon} ${v.name} · ${whenWord(b.date)} ${fmtTime(b.time)}</div></div>
      <div class="row">
        ${auto && b.reminderError && !b.demo ? html`<button class="btn sm" data-a="send-now" data-id="${b.id}">Retry</button>` : ""}
        <a class="btn sm ${b.reminded ? "" : "wa"}" target="_blank" rel="noopener noreferrer" data-a="remind" data-id="${b.id}" href="${waLink(b.clientPhone, reminderText(b))}">${b.reminded ? "Resend" : "💬 Send"}</a>
      </div>
    </div>`; };
  return html`
    <h2>Reminders</h2>
    ${auto
      ? html`<div class="note">🤖 Automatic reminders are <b>ON</b>: clients get a WhatsApp message about ${C().reminderHoursBefore} hours before their session (not between 9 PM and 8 AM).</div>`
      : html`<div class="note">Automatic sending is off until WhatsApp Business is connected. Meanwhile tap <b>Send</b>: WhatsApp opens with the reminder already written.</div>`}
    <h3 class="mt18">Needs you (${needsYou.length})</h3>
    <div class="stack">${needsYou.length ? needsYou.map(item) : html`<div class="card empty">🎉 Nothing to do.</div>`}</div>
    ${scheduled.length ? html`<h3 class="mt18">Will be sent automatically (${scheduled.length})</h3><div class="stack">${scheduled.map(item)}</div>` : ""}
    ${sent.length ? html`<h3 class="mt18">Sent (${sent.length})</h3><div class="stack">${sent.map(item)}</div>` : ""}
    ${sample ? html`<h3 class="mt18">Your one-tap message</h3><div class="preview">${reminderText(sample)}</div>` : ""}`;
}

function coachInsights(){
  const now = new Date(), from = addDays(now, -30);
  const past = C().bookings.filter(b => startOf(b) <= now && startOf(b) >= from && b.status !== "cancelled");
  const att = past.filter(b => b.status === "attended"), ns = past.filter(b => b.status === "noshow");
  const rate = (att.length + ns.length) ? Math.round(ns.length / (att.length + ns.length) * 100) : 0;
  const revenue = att.reduce((s,b) => s + svc(b.serviceId).price, 0);
  const lost = ns.reduce((s,b) => s + svc(b.serviceId).price, 0);
  const next7 = []; for (let i = 0; i < 7; i++) { const d = ymd(addDays(now, i)); next7.push([d, C().bookings.filter(b => b.date === d && b.status !== "cancelled").length]); }
  const max = Math.max(1, ...next7.map(x => x[1]));
  const upcoming = remindersDue(), remPct = upcoming.length ? Math.round(upcoming.filter(b => b.reminded).length / upcoming.length * 100) : 100;
  const top = SERVICES.map(v => [v, att.filter(b => b.serviceId === v.id).length]).sort((a,b) => b[1]-a[1])[0];
  return html`
    <h2>Last 30 days</h2>
    <div class="tiles">
      <div class="tile"><span class="muted small">Sessions done</span><b>${att.length}</b></div>
      <div class="tile"><span class="muted small">Revenue</span><b>${money(revenue)}</b></div>
      <div class="tile"><span class="muted small">No-show rate</span><b class="${rate>10?"badc":"good"}">${rate}%</b></div>
      <div class="tile"><span class="muted small">Lost to no-shows</span><b class="badc">${money(lost)}</b></div>
    </div>
    <h2>Next 7 days</h2>
    <div class="card"><div class="bars">${next7.map(([d,n]) => html`<div><span data-h="${Math.round(n/max*90)}"></span>${n}<br>${DOW[parseYmd(d).getDay()]}</div>`)}</div></div>
    <div class="tiles mt12">
      <div class="tile"><span class="muted small">Reminded (48h)</span><b>${remPct}%</b></div>
      <div class="tile"><span class="muted small">Top service</span><b class="txt">${top && top[1] ? `${top[0].icon} ${top[0].name}` : "—"}</b></div>
    </div>
    ${lost ? html`<div class="note mt12">No-shows cost you ${money(lost)} this month. Reminders are the easiest way to win that back.</div>` : ""}`;
}

function coachSettings(){
  const st = C().settings;
  const opts = sel => Array.from({length:17}, (_,i) => i+6).map(h => html`<option value="${h}" ${flag(h===sel,"selected")}>${fmtTime(toTime(h*60))}</option>`);
  return html`
    <h2>Working hours</h2>
    <div class="card stack">${[1,2,3,4,5,6,0].map(d => { const h = st.hours[d]; return html`
      <div class="hrs">
        <label class="tog"><input type="checkbox" data-c="open" data-d="${d}" ${flag(!!h,"checked")}>${DOW[d]}</label>
        ${h ? html`<select data-c="start" data-d="${d}" aria-label="${DOWL[d]} opening time">${opts(h[0])}</select><select data-c="end" data-d="${d}" aria-label="${DOWL[d]} closing time">${opts(h[1])}</select>`
            : html`<span class="muted small span2">Closed</span>`}
      </div>`; })}
    </div>
    <h2>Days off</h2>
    <div class="card stack">
      <div class="row"><input type="date" id="block-date" min="${ymd(new Date())}" max="${ymd(addDays(new Date(), 365))}" aria-label="Day off"><button class="btn" data-a="block">Block</button></div>
      <div class="row wrap">${st.blocked.length ? st.blocked.map(d => html`<span class="pill">${fmtDay(d)}<button data-a="unblock" data-v="${d}" aria-label="Unblock">✕</button></span>`)
        : html`<span class="muted small">No days blocked. Add holidays, games or travel days.</span>`}</div>
    </div>
    <h2>One-tap reminder message</h2>
    <div class="card stack">
      <textarea id="tpl" data-c="tpl" maxlength="${LIMITS.template}" aria-label="Reminder message">${st.template}</textarea>
      <div class="muted tiny">Fill-ins: {name} {service} {coach} {when} {day} {time}. Automatic reminders use the template approved in WhatsApp Business.</div>
    </div>
    <h2>Account</h2>
    <button class="btn block" data-a="logout">🔒 Log out</button>`;
}

/* ================= events (every value is re-validated, and again on the server) ================= */
const COACH_ACTIONS = new Set(["tab","sched-day","book-for-client","remind","send-now","status","block","unblock","logout"]);

document.addEventListener("click", e => {
  const el = e.target.closest("[data-a]"); if (!el || el.disabled || !CFG) return;
  const a = el.dataset.a, v = el.dataset.v, s = ui.sel;
  if (COACH_ACTIONS.has(a) && ui.coachState !== "ready") { e.preventDefault(); return; }
  switch (a) {
    case "view":
      if (v === "client") {
        // handing the phone to a client: log the coach out
        if (ui.view === "coach" && ui.coachState === "ready") logout();
        ui.view = "client"; break;
      }
      if (v === "coach") { ui.view = "coach"; if (ui.coachState !== "ready") { ui.coachState = "unknown"; render(); loadCoach(); return; } break; }
      return;
    case "pick-svc":
      if (!SERVICES.some(x => x.id === v)) return;
      ui.sel = {serviceId: v}; ui.step = 2; loadAvail(v); return;
    case "pick-date": if (!RX.date.test(v)) return; s.date = v; s.time = null; break;
    case "pick-time": if (!RX.time.test(v)) return; s.time = v; break;
    case "step": {
      const n = Number(v); if (![1,2,3].includes(n)) return;
      if (n === 3 && !s.time) return;
      captureForm(); ui.step = n;
      if (n === 2 && ui.availFor !== s.serviceId) { loadAvail(s.serviceId); return; }
      break;
    }
    case "again": ui.sel = {}; ui.step = 1; break;
    case "confirm": confirmBooking(); return;
    case "ics": downloadIcs(ui.last); return;
    case "login": login(); return;
    case "logout": logout("Logged out"); return;
    case "tab": if (!TABS.includes(v)) return; ui.tab = v; break;
    case "sched-day": if (!RX.date.test(v)) return; ui.day = v; break;
    case "book-for-client": ui.view = "client"; ui.sel = {}; ui.step = 1; break; // coach stays logged in
    case "remind": {
      const id = el.dataset.id;
      if (!RX.id.test(id) || !el.href.startsWith("https://wa.me/")) { e.preventDefault(); return; }
      coachDo("POST", `/api/coach/bookings/${id}/reminded`, {}, "Reminder marked as sent");
      return; // the link itself opens WhatsApp
    }
    case "send-now": {
      const id = el.dataset.id; if (!RX.id.test(id)) return;
      el.disabled = true; coachDo("POST", `/api/coach/bookings/${id}/send-reminder`, {}, "Reminder sent on WhatsApp");
      return;
    }
    case "status": {
      const id = el.dataset.id; if (!RX.id.test(id) || !STATUSES.includes(v)) return;
      const b = C().bookings.find(x => x.id === id); if (!b) return;
      if (v === "cancelled" && !confirm(`Cancel ${b.clientName}'s session?`)) return;
      coachDo("PATCH", `/api/coach/bookings/${id}`, {status: v},
        {attended:"Marked as attended", noshow:"Marked as no-show", cancelled:"Session cancelled. The slot is open again", confirmed:"Status reset"}[v]);
      return;
    }
    case "block": {
      const d = document.getElementById("block-date").value;
      if (!RX.date.test(d)) return toast("Pick a date first");
      coachDo("POST", "/api/coach/blocked", {date: d}, "Day blocked"); return;
    }
    case "unblock": if (!RX.date.test(v)) return; coachDo("DELETE", `/api/coach/blocked/${v}`, undefined, "Day unblocked"); return;
    default: return;
  }
  render();
});

document.addEventListener("change", e => {
  const el = e.target, c = el.dataset && el.dataset.c;
  if (!c || ui.coachState !== "ready" || ui.view !== "coach") return;
  if (c === "tpl") {
    const t = clean(el.value, LIMITS.template, true);
    if (!t) { toast("The message can't be empty"); return render(); }
    coachDo("PUT", "/api/coach/settings", {template: t}, "Reminder message saved");
    return;
  }
  const d = Number(el.dataset.d); if (!Number.isInteger(d) || d < 0 || d > 6) return;
  const hours = JSON.parse(JSON.stringify(C().settings.hours));
  if (c === "open") hours[d] = el.checked ? [9, 18] : null;
  if (c === "start" || c === "end") {
    const val = Number(el.value), h = hours[d];
    if (!h || !Number.isInteger(val) || val < 6 || val > 22) return render();
    h[c === "start" ? 0 : 1] = val;
    if (h[0] >= h[1]) { toast("Closing time must be after opening time"); if (c === "start") h[1] = Math.min(22, h[0] + 1); else h[0] = Math.max(6, h[1] - 1); }
  }
  coachDo("PUT", "/api/coach/settings", {hours}, "Hours saved");
});

document.addEventListener("keydown", e => { if (e.key === "Enter" && e.target.id === "pw") login(); });

// log the coach out after inactivity (the server also expires idle sessions)
let lastActive = Date.now();
["click","keydown","touchstart","scroll"].forEach(t => document.addEventListener(t, () => { lastActive = Date.now(); }, {passive: true, capture: true}));
setInterval(() => {
  if (ui.coachState === "ready" && Date.now() - lastActive > LIMITS.idleMs) logout("Logged out after 15 minutes of inactivity");
}, 15000);

/* ---------- calendar ----------
   Times are the coach's wall-clock time (e.g. 2:00 PM Beirut) pinned to the coach's time zone,
   so a client whose phone is set to another zone still sees the right hour.               */
const coachTz = () => (CFG && typeof CFG.timezone === "string" && /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+$/.test(CFG.timezone)) ? CFG.timezone : "Asia/Beirut";
function calTimes(b){
  const mins = svc(b.serviceId).mins, d = b.date.replaceAll("-", "");
  return {start: `${d}T${b.time.replace(":", "")}00`, end: `${d}T${toTime(toMin(b.time) + mins).replace(":", "")}00`};
}
const calTitle = b => `${svc(b.serviceId).name} with ${CFG.coach.name}`;
function googleCalLink(b){
  const t = calTimes(b);
  const p = new URLSearchParams({
    action: "TEMPLATE", text: calTitle(b), dates: `${t.start}/${t.end}`, ctz: coachTz(),
    details: `Booked online with ${CFG.coach.brand}.${b.notes ? `\nYour note: ${b.notes}` : ""}`,
  });
  return `https://calendar.google.com/calendar/render?${p}`;
}
// iPhones/iPads open calendar files straight into Apple Calendar; Instagram's in-app browser blocks file downloads
const ua = navigator.userAgent || "";
const isIOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const inAppBrowser = /Instagram|FBAN|FBAV|FB_IAB/.test(ua);
const appleFirst = isIOS && !inAppBrowser;

const icsEsc = s => String(s).replace(/[\\;,]/g, m => "\\" + m).replace(/\r?\n/g, "\\n");
function downloadIcs(b){
  if (!b) return;
  const t = calTimes(b), tz = coachTz();
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  const txt = ["BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//CoachBooking//EN","BEGIN:VEVENT",
    `UID:${b.id}@coach-booking`,`DTSTAMP:${stamp}`,`DTSTART;TZID=${tz}:${t.start}`,`DTEND;TZID=${tz}:${t.end}`,
    `SUMMARY:${icsEsc(calTitle(b))}`,
    "BEGIN:VALARM","TRIGGER:-PT2H","ACTION:DISPLAY","DESCRIPTION:Your session starts in 2 hours","END:VALARM",
    "END:VEVENT","END:VCALENDAR"].join("\r\n");
  const url = URL.createObjectURL(new Blob([txt], {type: "text/calendar"}));
  const a = document.createElement("a"); a.href = url; a.download = "session.ics"; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast("Calendar invite downloaded");
}

/* ---------- start ---------- */
(async () => {
  try {
    CFG = await api("GET", "/api/public/config");
    SERVICES = Array.isArray(CFG.services) ? CFG.services : [];
    if (!SERVICES.length) throw new Error();
  } catch (e) {
    mount(appEl, html`<div class="card empty mt16">Can't load the booking page right now. Please try again in a minute.</div>`);
    return;
  }
  render();
})();
})();
