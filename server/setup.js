"use strict";
// Sets (or resets) the coach password from the command line. There is deliberately no
// "create account" page on the website, so nobody on the internet can claim the account.
//   npm run setup              first time
//   npm run setup -- --reset   change the password (logs out every device)
const readline = require("node:readline");
const config = require("./config");
const {openDb, getSetting, setSetting, audit} = require("./db");
const auth = require("./auth");

function ask(question, hidden) {
  return new Promise(resolve => {
    const rl = readline.createInterface({input: process.stdin, output: process.stdout, terminal: true});
    if (hidden) {
      rl._writeToOutput = s => {
        if (s.includes(question)) rl.output.write(question);
        else if (/[\r\n]/.test(s)) rl.output.write("\n");
        else rl.output.write("*".repeat(s.length ? 1 : 0));
      };
    }
    rl.question(question, a => { rl.close(); resolve(a); });
  });
}

(async () => {
  const db = openDb(config.dbPath);
  if (getSetting(db, "coach_password", null) && !process.argv.includes("--reset")) {
    console.log("A coach password is already set. To change it run:  npm run setup -- --reset");
    process.exit(1);
  }
  let pw = process.env.SETUP_PASSWORD;
  if (!pw) {
    pw = await ask("New coach password (at least 10 characters): ", true);
    const again = await ask("Repeat the password: ", true);
    if (pw !== again) { console.error("The passwords don't match."); process.exit(1); }
  }
  const c = config.coach;
  const problem = auth.passwordProblem(pw, [c.name, c.first, c.brand, c.name.replace(/\s+/g, ""), c.brand.replace(/\s+/g, "")]);
  if (problem) { console.error(problem); process.exit(1); }
  setSetting(db, "coach_password", await auth.hashPassword(pw));
  auth.destroyAllSessions(db);
  db.exec("DELETE FROM login_attempts");
  audit(db, "cli", "password_set");
  console.log("Coach password saved. Any device that was logged in has been logged out.");
  db.close();
})();
