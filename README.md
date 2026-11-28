# Coach Booking

Online booking and WhatsApp reminders for a sports rehab and athletic training coach.

- **Clients:** pick a session and a time, then enter their name and WhatsApp number. Nothing to install and no account needed.
- **Coach:** a password-protected area to see the schedule, mark attended or no-show, send reminders, see insights and set working hours.
- **Automatic reminders:** a WhatsApp message goes out about 24 hours before each session, once WhatsApp Business is connected.

There are **no third-party packages**. It uses only what's built into Node.js 22 (HTTP server, SQLite database, crypto), so there is nothing to `npm install` and no supply-chain risk.

```
server/       API, database, login, reminders, security tests
public/       the web page (index.html, app.js, app.css)
data/         the database (created automatically, never commit it)
offline-demo/ the single-file demo for pitching without a server
```

## Run it on your computer

Requires Node.js 22.13 or newer.

```powershell
copy .env.example .env      # then edit names, numbers and so on
npm run setup               # choose the coach password (at least 10 characters)
npm run seed                # optional: load demo bookings with fake numbers
npm start                   # open http://localhost:3000
```

- To change the password, run `npm run setup -- --reset`. This logs out every device.
- To wipe all bookings and reload the demo, run `npm run seed -- --force`.

## Put it online

1. **Get a server.** Any small Linux VPS works (Hetzner, DigitalOcean, and so on, about $5 a month). Install Node 22.
2. **Point a domain at it**, for example `book.example.com`.
3. **Put Caddy in front for automatic HTTPS.** Create a `Caddyfile` containing:
   ```
   book.example.com {
       reverse_proxy 127.0.0.1:3000
   }
   ```
4. **Add these lines to `.env`:**
   ```
   PUBLIC_ORIGIN=https://book.example.com
   SECURE_COOKIES=true
   TRUST_PROXY=true
   HOST=127.0.0.1
   ```
5. **Run it as a service** (systemd or pm2) so it restarts on its own.
6. **Back up `data/booking.db` every day**, for example with a cron job that copies it off the server.

Keep `HOST=127.0.0.1` so the app can only be reached through Caddy, never directly.

## Turn on automatic WhatsApp reminders

1. **Create the business account.** In Meta Business Suite, set up WhatsApp Business Platform (Cloud API) and add the coach's business number.
2. **Create a message template.** Name it `session_reminder`, category *Utility*, language English. Example body:
   > Hi {{1}} 👋 Quick reminder: your {{2}} with your coach is {{3}} at {{4}}. Reply 1 to confirm or 2 to reschedule.

   The app fills in: {{1}} the client's first name, {{2}} the service, {{3}} "today" or "tomorrow", {{4}} the time.
3. **Connect it.** After Meta approves the template, put a **permanent system-user token** and the **phone number ID** into `.env`:
   ```
   WHATSAPP_TOKEN=...
   WHATSAPP_PHONE_NUMBER_ID=...
   ```
4. **Restart the app.** The Reminders tab will show "Automatic reminders are ON".

How it behaves:
- It checks every 5 minutes.
- It never messages between 9 PM and 8 AM.
- It retries up to 3 times, and failures show in the app with a **Retry** button.
- Demo bookings are never messaged.
- Meta charges a small fee per utility message. Check current pricing for Lebanon.

Until this is set up, the coach uses **one-tap reminders**: WhatsApp opens with the message already written.

## Security

| Threat | Protection |
|---|---|
| Script and HTML injection (XSS) | Strict input rules on the server. The page escapes everything it shows by default. Content-Security-Policy allows only the app's own script (no inline code, no `eval`). Trusted Types blocks raw HTML. |
| SQL injection | Every query uses placeholders. The database enforces lengths and allowed values. |
| Seeing client data | Phones, names and notes are only sent to a logged-in coach. Public pages only see whether a time is free or taken. |
| Password guessing | scrypt password hashing. 5 tries per address, then 1, 2, 4… minute lockouts. A global limit covers attacks spread over many addresses. |
| Stolen or reused sessions | Random 256-bit session token, stored only as a hash. Cookie is `HttpOnly`, `SameSite=Strict`, `Secure` and `__Host-` online. Sessions end after 30 minutes idle or 12 hours. |
| CSRF (another site acting for you) | Changes are only accepted with this site's own `Origin` and JSON content type. |
| Clickjacking | `frame-ancestors 'none'`, `X-Frame-Options: DENY`, plus a check in the page. |
| Reading server files | Fixed list of 4 servable files. Nothing is built from the URL. |
| Fake Host and DNS rebinding | The server only answers for its own hostname. |
| Spam and bots | 5 bookings per connection per hour online (50 when testing locally, set with `BOOKINGS_PER_HOUR`), 4 upcoming sessions per number, a hidden bot trap, and general API rate limits. |
| Double booking | Booking runs inside a locked database transaction. |
| Oversized or slow requests | 16 KB body limit and request timeouts. |
| Grabbing the account | No sign-up page. The password can only be set on the server (`npm run setup`). |
| Tracing what happened | An audit log of logins, failed logins and every coach change (`audit` table). |

### Test it

Start the app against a **test** database, then run the attack suite:

```powershell
$env:DB_PATH="data/test.db"; $env:SETUP_PASSWORD="Your-Test-Pass-123"; npm run setup; npm run seed
$env:DB_PATH="data/test.db"; $env:PORT="3199"; npm start
```

Then in a second terminal:

```powershell
$env:BASE="http://127.0.0.1:3199"; $env:TEST_PASSWORD="Your-Test-Pass-123"; npm run test:security
```

It runs 45 attacks and expects all of them to fail. The last test locks logins from your address for about a minute on purpose.

### Still the coach's job

- Use a strong, unique password and don't share it.
- Keep the server updated, and keep `.env` and `data/` private.
- Keep daily backups.
- Client phone numbers are personal data. Only use them for bookings and reminders.
