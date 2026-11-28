"use strict";
// Fills the database with demo bookings for the pitch. Uses fake numbers (961 00 ...) that
// don't exist, and the reminder job never messages demo bookings.
//   npm run seed              only if there are no bookings yet
//   npm run seed -- --force   delete ALL bookings and re-create the demo set
const crypto = require("node:crypto");
const config = require("./config");
const S = require("./shared");
const {openDb, getHours} = require("./db");

const db = openDb(config.dbPath);
const count = db.prepare("SELECT COUNT(*) AS n FROM bookings").get().n;
if (count && !process.argv.includes("--force")) {
  console.log(`There are already ${count} bookings. Use  npm run seed -- --force  to wipe them and load demo data.`);
  process.exit(1);
}
if (count) db.exec("DELETE FROM bookings");

const people = [["Karim Haddad"],["Maya Khoury"],["Rami Saad"],["Lea Nassar"],["Georges Aoun"],["Nour Fares"],["Elie Mansour"],["Yara Chahine"]]
  .map(([n], i) => [n, `9610000010${i}`]);
const plan = [[-6,"09:00","rehab",0],[-6,"17:00","pt",1],[-5,"10:00","assess",2],[-4,"18:00","pt",3],[-3,"08:00","rehab",4,"noshow"],
              [-3,"16:00","virtual",5],[-2,"11:00","rehab",0],[-1,"17:30","pt",6],[-1,"13:00","rehab",7],[-8,"10:00","pt",2,"noshow"],
              [0,"09:00","rehab",1],[0,"18:00","pt",2],[1,"11:00","assess",3],[1,"13:00","rehab",4],[1,"16:00","pt",5],
              [2,"10:00","virtual",6],[2,"18:30","rehab",0],[3,"16:00","pt",7],[4,"09:00","rehab",1],[5,"17:00","pt",3]];
const hours = getHours(db), now = new Date();
const insert = db.prepare(`INSERT INTO bookings (id, service_id, date, time, mins, client_name, client_phone, notes, status, created_at, created_by, reminded_at, reminder_channel)
                           VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, 'seed', ?, ?)`);
let made = 0;
plan.forEach(([off, time, sid, pi, st], i) => {
  let d = S.addDays(now, off), g = 0;
  while (!hours[d.getDay()] && g++ < 7) d = S.addDays(d, off < 0 ? -1 : 1);
  const date = S.ymd(d), [o, c] = hours[d.getDay()], mins = S.serviceById(sid).mins;
  const t = Math.min(Math.max(S.toMin(time), o * 60), c * 60 - mins);
  const clash = db.prepare("SELECT time, mins FROM bookings WHERE date = ?").all(date)
    .some(b => t < S.toMin(b.time) + b.mins && t + mins > S.toMin(b.time));
  if (clash) return;
  const start = S.startOf(date, S.toTime(t));
  const status = start < now ? (st || "attended") : "confirmed";
  const reminded = status === "confirmed" && start - now < 24 * 3600e3 && i % 2 === 0;
  insert.run(crypto.randomBytes(16).toString("hex"), sid, date, S.toTime(t), mins, people[pi][0], people[pi][1],
             status, Date.now(), reminded ? Date.now() : null, reminded ? "manual" : null);
  made++;
});
console.log(`Loaded ${made} demo bookings.`);
db.close();
