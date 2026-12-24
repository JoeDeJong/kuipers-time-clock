# Kuipers Time Clock

A simple, PIN-based employee time clock that runs on a shop tablet. Managers can check hours and timesheets from their own phone or computer, from anywhere.

**[Try the live demo →](https://joedejong.github.io/kuipers-time-clock/)**

The demo runs entirely in your browser with sample employees and hours. Changes you make are saved only in your own browser.

- Test PINs: **1111** (Maria), **2222** (Dave), **3333** (Sam)
- Admin login: **owner@example.com** / **demo-owner**
- Read-only manager: **viewer@example.com** / **demo-viewer**

What it does:

- **Employees** tap in their PIN on the shop tablet, see whether they're clocked in or out, and press one big **Clock In** / **Clock Out** button. English and Spanish.
- **Regular and overtime hours** are calculated automatically (weekly overtime after 40 h by default, with optional daily overtime).
- **Pay periods** are semi-monthly: the **1st to the 15th**, and the **16th to the end of the month**. Timesheets open on the current pay period, and you can pick any earlier one.
- **Managers** log in with their own email and password from any device. **Admins** can edit punches, clock out someone who forgot, manage employees, and change settings. **Viewers** can see hours, timesheets and CSV exports but cannot change anything.
- **Only paired tablets** can clock people in. Someone who knows a PIN can't clock in from their phone at home.
- Every clock-in, clock-out and change is written to an **audit log** with the name of the manager who made it.

## How it works

```
  Shop tablet ─────┐
  (time clock)     │       HTTPS        ┌──────────────────────────────┐
                   ├──────────────────▶ │  Small cloud server          │
  Managers' phones │                    │  node server/index.js        │
  and laptops ─────┘                    │  /data/timeclock.db (SQLite) │
                                        └──────────────────────────────┘
```

The server keeps everything in one SQLite file. The tablet and the managers just open a web page, so any device works: iPad, Android, Windows, Mac or phone.

You can run the server in the cloud (recommended: managers can reach it from anywhere, see [Putting it online](#putting-it-online)) or on a PC at the shop (only reachable on the shop's network).

## Requirements

- **Node.js 22.13 or newer** (https://nodejs.org, use the LTS installer). There are no other dependencies, so you don't need `npm install`.
- Or Docker: a `Dockerfile` is included.

## Running it

```bash
npm start
```

On startup it prints the addresses to use, and the first time it also prints a **setup code**:

```
Time clock running.
  Database:  .../data/timeclock.db
  Time zone: America/Chicago

  First-time setup code: 48213907
  Open /admin and enter this code to create the first manager account.

  Time clock: http://localhost:3000/
```

Environment variables:

| Variable                 | Default             | Purpose |
|--------------------------|---------------------|---------|
| `TZ`                     | system time zone    | **Set this.** Days, workweeks and pay periods are split at midnight in this zone, e.g. `America/Chicago`. Cloud servers default to UTC, which would put evening shifts on the wrong day. |
| `PORT`                   | `3000`              | Port to listen on |
| `HOST`                   | `0.0.0.0`           | Address to bind to |
| `DB_PATH`                | `data/timeclock.db` | Where the database file lives |
| `TRUST_PROXY`            | off                 | Set to `1` when running behind a hosting proxy that handles HTTPS (Fly.io, Render, Caddy, nginx). Turns on secure cookies and uses the real client address for lockouts. |
| `SETUP_CODE`             | random              | Choose the first-time setup code yourself (8 to 20 digits) instead of reading it from the log. |
| `REQUIRE_TABLET_PAIRING` | on                  | Set to `0` to let any browser use the PIN pad. Only do this on a private shop network. |

## First-time setup

1. Start the server and open `/admin` (for example `https://your-app.fly.dev/admin`).
2. Create the first manager account: your name, email, a password of at least 10 characters, and the **setup code** from the server log. The code proves you're the one who set up the server, so nobody else can claim it first.
3. Under **Settings**, check:
   - **Company name** (shown on the time clock)
   - **Employee PIN length** (4, 5 or 6; it can only be changed before you add employees)
   - **Overtime rules:** weekly threshold (default 40), daily threshold (default off), and the day your workweek starts
4. Under **Employees**, add each person with a unique PIN. The **Random PIN** button can make one for you.
5. Under **Access**, add the other managers. Choose **Viewer** for people who only need to see hours, or **Admin** for people who fix punches and manage employees. Give each person their password privately; they can change it under **Settings**.

## Setting up the tablet

1. On the tablet, open the time clock address (for example `https://your-app.fly.dev/`) and **add it to the home screen first**, so it opens full screen like an app:
   - **iPad (Safari):** Share button → *Add to Home Screen* → *Add*
   - **Android (Chrome):** ⋮ menu → *Add to Home screen* / *Install app*
2. Open the time clock from the new **home screen icon**. It shows **Set up this tablet**.
3. On a computer or phone, log in to `/admin`, open **Access**, and click **Set up a tablet**. You get a 6-digit code that works once and expires in 15 minutes. Type it into the tablet.
4. Lock the tablet to the app:
   - **iPad:** Settings → Accessibility → **Guided Access**
   - **Android:** Settings → Security → **App pinning** (or use a kiosk browser such as Fully Kiosk)
5. Keep it plugged in and set the screen to never sleep. The page also asks the browser to keep the screen awake where that's supported.

Why the home screen comes first: on an iPad, an app added to the home screen keeps its own storage, separate from Safari. A tablet paired in Safari is not paired in the home screen app.

The tablet stays paired as long as it keeps its data. If you clear it, or the tablet is lost or replaced, remove it under **Access** and set up the new one with a fresh code.

## Admin on your phone

Managers can put the admin on their home screen too, so it opens like an app with no browser bars:

- **iPhone (Safari):** open `https://your-app.fly.dev/admin`, tap the Share button → *Add to Home Screen* → *Add*. Then open it from the **Time Admin** icon and log in. (The icon has its own login, separate from Safari. It stays logged in for 30 days at a time while you use it.)
- **Android (Chrome):** open the admin address, ⋮ menu → *Add to Home screen* / *Install app*.

## Daily use

**Employees:** enter your PIN → check your name → tap **CLOCK IN** or **CLOCK OUT**. The screen shows the time recorded and your regular and overtime hours so far this week, then resets by itself.

**Managers** (`/admin`, from any device):

| Tab            | What it's for |
|----------------|---------------|
| **Who's In**   | Who is clocked in right now, plus each person's hours this week. Admins can clock out anyone who forgot. |
| **Timesheets** | Regular, overtime and total hours per employee for a **pay period** (current period by default), a workweek, or custom dates. Tap a row for the daily breakdown. Export CSV (summary or daily) or print. |
| **Punches**    | Every clock-in and clock-out. Admins can **edit**, **add** or **delete** them. Edited punches are tagged. Overlapping punches are blocked. |
| **Employees**  | Admins add employees, rename them, reset PINs, and deactivate people who leave (their history is kept). |
| **Settings**   | Company name, overtime rules, the server's time zone, **Download backup** (admins), and **change your password** (everyone). |
| **Access**     | Admins only: add or remove managers, choose Admin or Viewer access, set up and remove time clock tablets. |
| **Audit Log**  | Every clock-in, clock-out and change, with before and after times and who made it. |

## How overtime is calculated

- Hours are split at midnight and assigned to the day they were worked. A night shift from 10 PM to 6 AM counts 2 h on the first day and 6 h on the next.
- **Weekly:** within each workweek, hours beyond the weekly threshold (default 40) are overtime.
- **Daily (optional):** hours beyond the daily threshold in one day are overtime. Those daily-overtime hours don't also count toward the weekly 40, so nothing is counted twice.
- **Pay periods and workweeks don't line up**, and that's handled: overtime is always worked out per workweek. If a pay period starts on a Wednesday, the Sunday to Tuesday hours from the previous pay period still count toward that week's 40, and the overtime lands in the pay period when it was worked.
- Hours are shown in decimal for payroll (7.50 = 7 h 30 m).

Check your state's rules (some have daily overtime or double time). This app handles weekly and daily overtime; it doesn't do double time or seventh-day rules.

## Putting it online

The cheapest dependable setup is one small cloud server. It costs about **$3 to $6 a month**, the shop needs no PC, and managers can check hours from anywhere. These steps use [Fly.io](https://fly.io); the included `Dockerfile` also works on Render, Railway, DigitalOcean or any VPS.

### From a phone (Fly.io's Launch from GitHub)

1. Sign up at https://fly.io. The Free plan is enough to start; you can switch to pay-as-you-go later.
2. In the dashboard choose **Deploy from GitHub** → **Connect GitHub**, and pick this repository and the `main` branch.
3. Keep the machine at `shared-cpu-1x · 256MB`. Under **Environment variables** add `TZ` (your time zone, e.g. `America/Chicago`) and `TRUST_PROXY` = `1`. No database is needed. Tap **Deploy**.
4. When it finishes, merge the `fly.toml` changes Fly.io offers. Check that the app has a volume named `timeclock_data` (that's where the data is stored).
5. Open the app's **Logs** and find `First-time setup code`. Then open `https://<app>.fly.dev/admin` and create your account with it.

Automatic deploys: the **Deploy** GitHub workflow (`.github/workflows/deploy.yml`) runs the tests and deploys every change merged to `main`. To turn it on, create a deploy token in the Fly.io dashboard (the app's **Tokens** page, or Account → Access Tokens) and save it in GitHub under **Settings → Secrets and variables → Actions** as a secret named `FLY_API_TOKEN`. Until then the workflow skips the deploy, and you can use **Deploy** in the Fly.io dashboard.

### From a computer

1. Install the Fly command-line tool and sign up: https://fly.io/docs/flyctl/install/
2. In `fly.toml`, change `app` to a unique name, and `TZ` to your time zone if you're not in Central time.
3. From this folder:
   ```bash
   fly launch --copy-config --no-deploy
   fly volumes create timeclock_data --size 1
   fly deploy
   fly logs        # shows the first-time setup code
   ```
4. Open `https://<your-app>.fly.dev/admin`, create your account with the setup code, then follow [First-time setup](#first-time-setup) and [Setting up the tablet](#setting-up-the-tablet).
5. Optional: use your own address, such as `timeclock.yourcompany.com`, with `fly certs add`.

What the server does to stay safe on the internet:

- Managers log in with an email and password (stored with scrypt). After 5 wrong passwords an account is locked for 15 minutes, and an address that keeps guessing is blocked.
- Sessions use secure, HttpOnly cookies and last 30 days, renewed while in use. Changing a password or deactivating a manager signs them out everywhere.
- Only paired tablets can clock people in, so a PIN alone is useless from anywhere else. After 5 wrong PINs the tablet pauses for 60 seconds.
- Employee PINs are stored as keyed hashes, never in plain text.
- Security headers (Content Security Policy, HSTS, no framing) are set on every response. Fly.io provides HTTPS.

If the shop's internet goes down, the tablet can't record punches until it's back. Employees can tell a manager, who adds the missed times under **Punches**.

## Backups

- The server writes a **daily backup** next to the database (`backups/timeclock-YYYY-MM-DD.db`, last 30 days kept). These protect against mistakes, but they live on the same disk.
- Also keep **off-site copies**: use **Settings → Download backup** after each payroll run. On Fly.io, volume snapshots are taken daily as well (`fly volumes snapshots list`).
- To restore: stop the server, replace the database file with the backup, and start it again.

## Running on a shop PC instead

If you'd rather keep everything at the shop (managers can then only check hours on the shop's network):

- Run `npm start` on an always-on PC and give it a fixed IP address (a DHCP reservation in your router).
- Open `http://<pc-ip>:3000/` on the tablet and pair it as above.
- **Windows:** create a Task Scheduler task that runs `npm start` in this folder at logon, or use a service wrapper such as NSSM.
- **Linux / Raspberry Pi:** create a systemd service with `WorkingDirectory=` set to this folder and `ExecStart=/usr/bin/npm start`.

Don't forward port 3000 on your router to reach it from outside: it's plain HTTP. Use the cloud setup for remote access.

## Development

```bash
npm test            # overtime, pay period, API, security and demo tests
npm run build:demo  # rebuild the live demo (docs/index.html)
```

### The live demo

`docs/index.html` is a single-page demo built from the real pages in `public/` plus an in-browser stand-in for the server (`demo/mock.js`). GitHub Pages serves it from the `docs/` folder. After changing anything in `public/` or `server/hours.js`, run `npm run build:demo` and commit the result. A test fails if you forget.

To turn on hosting (one time): on GitHub, open **Settings → Pages**, set **Source** to *Deploy from a branch*, choose the `main` branch and the `/docs` folder, and save. The demo appears at `https://<your-user>.github.io/kuipers-time-clock/` a minute or two later. GitHub Pages on a free account needs a public repository.

Code layout:

```
server/index.js   HTTP server, API routes, sign-in, tablet pairing, security headers
server/db.js      SQLite storage (employees, punches, managers, sessions, tablets, audit log, settings)
server/hours.js   Regular / overtime calculation and pay periods
public/           Time clock page (index.html) and admin page (admin.html)
demo/             Builds the browser-only demo (mock server, glue, build script)
docs/             Built demo served by GitHub Pages (generated; don't edit by hand)
Dockerfile        Container image for cloud hosting
fly.toml          Fly.io settings
test/             Tests (node --test)
```
