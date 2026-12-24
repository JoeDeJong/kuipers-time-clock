'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const dbmod = require('./db');
const H = require('./hours');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon',
};

const DAY = 24 * 3600 * 1000;
const SESSION_MS = 30 * DAY; // managers stay signed in on their own devices; renewed while in use
const DEVICE_COOKIE_MS = 400 * DAY; // browsers cap cookie lifetimes at about 400 days; renewed while in use
const PAIRING_CODE_MS = 15 * 60 * 1000;
const PIN_FAILS = 5; // wrong employee PINs on one tablet before a pause
const PIN_LOCK_MS = 60 * 1000;
const LOGIN_FAILS = 5; // wrong passwords for one account before it is locked
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const IP_FAILS = 20; // wrong passwords / pairing codes from one address before it is blocked
const IP_LOCK_MS = 15 * 60 * 1000;
const MIN_PASSWORD = 10;
const ROLES = ['admin', 'viewer'];
const DUMMY_HASH = dbmod.Store.hashPassword(crypto.randomBytes(16).toString('hex'));

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra; // e.g. { code } so the kiosk can show the message in the employee's language
  }
}

/**
 * @param store  the database (see db.js)
 * @param opts.now          clock, for tests
 * @param opts.trustProxy   true when running behind a hosting proxy that sets
 *                          X-Forwarded-For / X-Forwarded-Proto (Fly.io, Render, ...)
 * @param opts.requireDevice  false lets any browser use the PIN pad (only for a
 *                          private shop network); default true
 * @param opts.setupCode    one-time code needed to create the first manager
 */
function createApp(store, opts = {}) {
  const now = opts.now || (() => Date.now());
  const trustProxy = !!opts.trustProxy;
  const requireDevice = opts.requireDevice !== false;
  const setupCode = opts.setupCode || String(crypto.randomInt(0, 100000000)).padStart(8, '0');

  // ---------- lockouts ----------
  const locks = new Map(); // key -> { count, until }
  function checkLock(key, message, code) {
    const f = locks.get(key);
    if (f && f.until > now()) {
      const secs = Math.ceil((f.until - now()) / 1000);
      throw new HttpError(429, message(secs), { code, retry_after: secs });
    }
  }
  function recordFail(key, max, ms) {
    const f = locks.get(key) || { count: 0, until: 0 };
    f.count += 1;
    if (f.count >= max) {
      f.count = 0;
      f.until = now() + ms;
    }
    locks.set(key, f);
  }
  const clearFail = (key) => locks.delete(key);
  const waitMsg = (secs) => (secs > 90 ? `${Math.ceil(secs / 60)} minutes` : `${secs} seconds`);

  // ---------- validation ----------
  function validPin(pin) {
    const len = Number(store.getSetting('pin_length')) || 4;
    return typeof pin === 'string' && new RegExp(`^\\d{${len}}$`).test(pin);
  }
  function requirePin(pin) {
    const len = Number(store.getSetting('pin_length')) || 4;
    if (!validPin(pin)) throw new HttpError(400, `PIN must be exactly ${len} digits.`);
  }
  function requireName(name) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
      throw new HttpError(400, 'Name is required (max 80 characters).');
    }
    return name.trim();
  }
  function requireEmail(email) {
    const e = typeof email === 'string' ? email.trim() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 200) throw new HttpError(400, 'Enter a valid email address.');
    return e;
  }
  function requirePassword(pw) {
    if (typeof pw !== 'string' || pw.length < MIN_PASSWORD || pw.length > 200) {
      throw new HttpError(400, `Password must be at least ${MIN_PASSWORD} characters.`);
    }
    return pw;
  }
  function requireRole(role) {
    if (!ROLES.includes(role)) throw new HttpError(400, 'Role must be "admin" or "viewer".');
    return role;
  }
  function parseRange(q) {
    const from = H.parseDate(q.get('from'));
    const toDay = H.parseDate(q.get('to'));
    if (from == null || toDay == null) throw new HttpError(400, 'from and to dates (YYYY-MM-DD) are required.');
    const to = H.addDays(toDay, 1); // inclusive end date
    if (to <= from) throw new HttpError(400, '"to" must be on or after "from".');
    if (to - from > 400 * DAY) throw new HttpError(400, 'Date range is too long (max ~13 months).');
    return { from, to };
  }
  function parsePunchBody(body) {
    const clockIn = H.parseDateTime(body.clock_in);
    if (clockIn == null) throw new HttpError(400, 'Clock-in time is required.');
    let clockOut = null;
    if (body.clock_out != null && body.clock_out !== '') {
      clockOut = H.parseDateTime(body.clock_out);
      if (clockOut == null) throw new HttpError(400, 'Clock-out time is invalid.');
      if (clockOut <= clockIn) throw new HttpError(400, 'Clock-out must be after clock-in.');
      if (clockOut - clockIn > DAY) throw new HttpError(400, 'A single shift cannot be longer than 24 hours.');
    }
    if (clockIn > now() + 60000 || (clockOut != null && clockOut > now() + 60000)) {
      throw new HttpError(400, 'Times cannot be in the future.');
    }
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : '';
    return { clockIn, clockOut, note };
  }
  function fmt(ms) {
    if (ms == null) return '(open)';
    const d = new Date(ms);
    return `${H.dateKey(ms)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  const publicManager = (m) => ({ id: m.id, name: m.name, email: m.email, role: m.role, active: !!m.active, created_at: m.created_at, last_login_at: m.last_login_at });

  // ---------- hours ----------
  function hoursFor(employeeId, from, to) {
    const rules = store.rules();
    const calcStart = H.startOfWeek(from, rules.weekStartDay);
    const punches = store.punchesInRange(employeeId, calcStart, to);
    return H.calculateHours(punches, rules, from, to, now());
  }
  function currentWeek() {
    const rules = store.rules();
    const from = H.startOfWeek(now(), rules.weekStartDay);
    return { from, to: H.addDays(from, 7) };
  }
  function summarize(r) {
    return {
      regular: H.msToHours(r.regularMs),
      overtime: H.msToHours(r.overtimeMs),
      total: round2(H.msToHours(r.regularMs) + H.msToHours(r.overtimeMs)),
    };
  }

  function buildReport(from, to) {
    const employees = store.listEmployees();
    const rows = [];
    for (const e of employees) {
      const r = hoursFor(e.id, from, to);
      if (!e.active && r.totalMs === 0) continue;
      const days = Object.entries(r.days).sort().map(([date, d]) => ({
        date,
        regular: H.msToHours(d.regularMs),
        overtime: H.msToHours(d.overtimeMs),
      }));
      rows.push({ employee_id: e.id, name: e.name, active: !!e.active, open: r.open, ...summarize(r), days });
    }
    const totals = rows.reduce((t, r) => ({
      regular: round2(t.regular + r.regular),
      overtime: round2(t.overtime + r.overtime),
      total: round2(t.total + r.total),
    }), { regular: 0, overtime: 0, total: 0 });
    return { from: H.dateKey(from), to: H.dateKey(H.addDays(to, -1)), rules: store.rules(), rows, totals };
  }

  // ---------- routes ----------
  // auth: undefined = public, 'device' = paired tablet, 'view' = any manager, 'edit' = admin managers
  const routes = [];
  const route = (method, pattern, handler, auth) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler, auth });
  };

  // Public: what the time clock and login screens need to know.
  route('GET', '/api/info', ({ device }) => {
    const s = store.publicSettings();
    return {
      company_name: s.company_name,
      pin_length: s.pin_length,
      server_time: now(),
      setup_needed: store.countManagers() === 0,
      device: { paired: !requireDevice || !!device, name: device ? device.name : null },
      _refreshDevice: !!device,
    };
  });

  // ----- time clock tablet -----
  route('POST', '/api/kiosk/pair', ({ body, ip }) => {
    checkLock(`ip:${ip}`, (s) => `Too many wrong codes. Try again in ${waitMsg(s)}.`, 'locked');
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const dev = /^\d{6}$/.test(code) ? store.redeemPairingCode(code, now()) : null;
    if (!dev) {
      recordFail(`ip:${ip}`, IP_FAILS, IP_LOCK_MS);
      throw new HttpError(401, 'That setup code is not valid or has expired.', { code: 'bad_pairing_code' });
    }
    store.audit(dev.created_by, 'device_paired', { details: dev.name });
    return { ok: true, name: dev.name, _setDevice: dev.token };
  });

  function kioskEmployee(body, device) {
    const key = `kiosk:${device ? device.id : 'open'}`;
    checkLock(key, (s) => `Too many wrong PINs. Try again in ${s} seconds.`, 'locked');
    const emp = validPin(body.pin) ? store.findEmployeeByPin(body.pin) : null;
    if (!emp || !emp.active) {
      recordFail(key, PIN_FAILS, PIN_LOCK_MS);
      throw new HttpError(401, 'PIN not recognized.', { code: 'pin_not_recognized' });
    }
    clearFail(key);
    return emp;
  }

  // Look up an employee by PIN and return their status.
  route('POST', '/api/kiosk/lookup', ({ body, device }) => {
    const emp = kioskEmployee(body, device);
    const open = store.openPunch(emp.id);
    const wk = currentWeek();
    return {
      name: emp.name,
      clocked_in: !!open,
      clocked_in_at: open ? open.clock_in : null,
      week: summarize(hoursFor(emp.id, wk.from, wk.to)),
    };
  }, 'device');

  // Clock in or out. `action` must match the employee's current state,
  // which prevents accidental double punches.
  route('POST', '/api/kiosk/punch', ({ body, device }) => {
    const emp = kioskEmployee(body, device);
    const t = now();
    const result = store.tx(() => {
      const open = store.openPunch(emp.id);
      if (body.action === 'in') {
        if (open) throw new HttpError(409, 'You are already clocked in.', { code: 'already_in' });
        const id = store.clockIn(emp.id, t);
        store.audit('kiosk', 'clock_in', { employeeId: emp.id, punchId: id, details: fmt(t) });
        return { action: 'in', at: t };
      }
      if (body.action === 'out') {
        if (!open) throw new HttpError(409, 'You are not clocked in.', { code: 'not_in' });
        store.clockOut(open.id, t);
        store.audit('kiosk', 'clock_out', { employeeId: emp.id, punchId: open.id, details: fmt(t) });
        return { action: 'out', at: t, shift_hours: H.msToHours(t - open.clock_in) };
      }
      throw new HttpError(400, 'Invalid action.');
    });
    const wk = currentWeek();
    return { name: emp.name, ...result, week: summarize(hoursFor(emp.id, wk.from, wk.to)) };
  }, 'device');

  // ----- manager sign-in -----
  route('POST', '/api/admin/setup', ({ body, ip }) => {
    if (store.countManagers() > 0) throw new HttpError(409, 'Setup is already done. Log in instead.');
    checkLock(`ip:${ip}`, (s) => `Too many attempts. Try again in ${waitMsg(s)}.`, 'locked');
    if (String(body.setup_code || '').trim() !== setupCode) {
      recordFail(`ip:${ip}`, IP_FAILS, IP_LOCK_MS);
      throw new HttpError(401, 'The setup code is wrong. It is printed in the server log when the app starts.');
    }
    const name = requireName(body.name);
    const email = requireEmail(body.email);
    const password = requirePassword(body.password);
    const id = store.createManager({ name, email, password, role: 'admin' });
    store.audit(name, 'manager_created', { details: `${name} <${email}>, admin (first account)` });
    store.touchManagerLogin(id, now());
    return { ok: true, _setSession: store.createSession(id, SESSION_MS, now()) };
  });

  route('POST', '/api/admin/login', ({ body, ip }) => {
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const lockMsg = (s) => `Too many failed attempts. Try again in ${waitMsg(s)}.`;
    checkLock(`ip:${ip}`, lockMsg, 'locked');
    checkLock(`login:${email}`, lockMsg, 'locked');
    const m = email ? store.findManagerByEmail(email) : null;
    // Check a password even for unknown emails so timing doesn't reveal which emails exist.
    const ok = dbmod.Store.verifyPassword(String(body.password || ''), m ? m.password_hash : DUMMY_HASH);
    if (!m || !ok || !m.active) {
      recordFail(`ip:${ip}`, IP_FAILS, IP_LOCK_MS);
      if (email) recordFail(`login:${email}`, LOGIN_FAILS, LOGIN_LOCK_MS);
      throw new HttpError(401, 'Email or password is incorrect.');
    }
    clearFail(`login:${email}`);
    store.touchManagerLogin(m.id, now());
    return { ok: true, _setSession: store.createSession(m.id, SESSION_MS, now()) };
  });

  route('POST', '/api/admin/logout', ({ token }) => {
    store.endSession(token);
    return { ok: true, _clearSession: true };
  });

  route('GET', '/api/admin/me', ({ me }) => publicManager(me), 'view');

  route('PUT', '/api/admin/me/password', ({ me, body, token }) => {
    const full = store.findManagerByEmail(me.email);
    if (!dbmod.Store.verifyPassword(String(body.current_password || ''), full.password_hash)) {
      throw new HttpError(400, 'Your current password is incorrect.');
    }
    const password = requirePassword(body.new_password);
    store.updateManager(me.id, { password });
    store.endSessionsFor(me.id, token); // sign out other devices
    store.audit(me.name, 'manager_updated', { details: `${me.name} changed their password` });
    return { ok: true };
  }, 'view');

  // ----- managers (admins only) -----
  route('GET', '/api/admin/managers', () => store.listManagers().map(publicManager), 'edit');

  route('POST', '/api/admin/managers', ({ me, body }) => {
    const name = requireName(body.name);
    const email = requireEmail(body.email);
    const role = requireRole(body.role);
    const password = requirePassword(body.password);
    if (store.findManagerByEmail(email)) throw new HttpError(409, 'A manager with that email already exists.');
    const id = store.createManager({ name, email, password, role });
    store.audit(me.name, 'manager_created', { details: `${name} <${email}>, ${role}` });
    return publicManager(store.getManager(id));
  }, 'edit');

  route('PUT', '/api/admin/managers/:id', ({ me, params, body }) => {
    const id = Number(params.id);
    const m = store.getManager(id);
    if (!m) throw new HttpError(404, 'Manager not found.');
    const changes = {};
    const notes = [];
    if (body.name != null) {
      changes.name = requireName(body.name);
      if (changes.name !== m.name) notes.push(`name: "${m.name}" -> "${changes.name}"`);
    }
    if (body.email != null) {
      changes.email = requireEmail(body.email);
      const other = store.findManagerByEmail(changes.email);
      if (other && other.id !== id) throw new HttpError(409, 'A manager with that email already exists.');
      if (changes.email.toLowerCase() !== m.email.toLowerCase()) notes.push(`email: ${changes.email}`);
    }
    if (body.role != null) {
      changes.role = requireRole(body.role);
      if (changes.role !== m.role) notes.push(`role: ${changes.role}`);
    }
    if (body.active != null) {
      changes.active = !!body.active;
      if (changes.active !== !!m.active) notes.push(changes.active ? 'reactivated' : 'deactivated');
    }
    if (body.password) {
      changes.password = requirePassword(body.password);
      notes.push('password reset');
    }
    const staysAdmin = (changes.role || m.role) === 'admin' && (changes.active != null ? changes.active : !!m.active);
    if (m.role === 'admin' && m.active && !staysAdmin && store.countActiveAdmins(id) === 0) {
      throw new HttpError(400, 'There must always be at least one active admin.');
    }
    store.updateManager(id, changes);
    if (changes.password || changes.active === false) store.endSessionsFor(id);
    if (notes.length) store.audit(me.name, 'manager_updated', { details: `${m.name}: ${notes.join('; ')}` });
    return publicManager(store.getManager(id));
  }, 'edit');

  // ----- time clock tablets (admins only) -----
  route('GET', '/api/admin/devices', () => store.listDevices(), 'edit');

  route('POST', '/api/admin/devices/pairing-code', ({ me, body }) => {
    const name = body.name ? requireName(body.name) : 'Time clock tablet';
    const code = store.createPairingCode(name, me.name, PAIRING_CODE_MS, now());
    store.audit(me.name, 'pairing_code_created', { details: name });
    return { code, name, expires_at: now() + PAIRING_CODE_MS };
  }, 'edit');

  route('DELETE', '/api/admin/devices/:id', ({ me, params }) => {
    const d = store.getDevice(Number(params.id));
    if (!d || !store.revokeDevice(d.id)) throw new HttpError(404, 'Tablet not found.');
    store.audit(me.name, 'device_removed', { details: d.name });
    return { ok: true };
  }, 'edit');

  // ----- who's in, employees, punches -----
  route('GET', '/api/admin/dashboard', () => {
    const wk = currentWeek();
    const employees = store.listEmployees().filter((e) => e.active || e.clocked_in_at);
    return {
      week_from: H.dateKey(wk.from),
      employees: employees.map((e) => ({
        id: e.id,
        name: e.name,
        active: !!e.active,
        clocked_in_at: e.clocked_in_at,
        week: summarize(hoursFor(e.id, wk.from, wk.to)),
      })),
    };
  }, 'view');

  route('GET', '/api/admin/employees', () => store.listEmployees(), 'view');

  route('POST', '/api/admin/employees', ({ me, body }) => {
    const name = requireName(body.name);
    requirePin(body.pin);
    if (store.pinInUse(body.pin)) throw new HttpError(409, 'That PIN is already used by another employee.');
    const id = store.createEmployee(name, body.pin);
    store.audit(me.name, 'employee_created', { employeeId: id, details: name });
    return store.getEmployee(id);
  }, 'edit');

  route('PUT', '/api/admin/employees/:id', ({ me, params, body }) => {
    const id = Number(params.id);
    const emp = store.getEmployee(id);
    if (!emp) throw new HttpError(404, 'Employee not found.');
    const changes = {};
    const notes = [];
    if (body.name != null) {
      changes.name = requireName(body.name);
      if (changes.name !== emp.name) notes.push(`name: "${emp.name}" -> "${changes.name}"`);
    }
    if (body.pin != null && body.pin !== '') {
      requirePin(body.pin);
      if (store.pinInUse(body.pin, id)) throw new HttpError(409, 'That PIN is already used by another employee.');
      changes.pin = body.pin;
      notes.push('PIN changed');
    }
    if (body.active != null) {
      changes.active = !!body.active;
      if (changes.active !== !!emp.active) notes.push(changes.active ? 'reactivated' : 'deactivated');
    }
    store.updateEmployee(id, changes);
    if (notes.length) store.audit(me.name, 'employee_updated', { employeeId: id, details: notes.join('; ') });
    return store.getEmployee(id);
  }, 'edit');

  route('GET', '/api/admin/punches', ({ query }) => {
    const { from, to } = parseRange(query);
    const emp = query.get('employee_id');
    const employeeId = emp ? Number(emp) : null;
    return store.punchesInRange(employeeId, from, to);
  }, 'view');

  route('POST', '/api/admin/punches', ({ me, body }) => {
    const employeeId = Number(body.employee_id);
    if (!store.getEmployee(employeeId)) throw new HttpError(404, 'Employee not found.');
    const { clockIn, clockOut, note } = parsePunchBody(body);
    return store.tx(() => {
      const overlap = store.findOverlap(employeeId, clockIn, clockOut);
      if (overlap) throw new HttpError(409, `Overlaps an existing punch (${fmt(overlap.clock_in)} - ${fmt(overlap.clock_out)}).`);
      const id = store.createPunch(employeeId, clockIn, clockOut, note);
      store.audit(me.name, 'punch_added', { employeeId, punchId: id, details: `${fmt(clockIn)} - ${fmt(clockOut)}${note ? ` | ${note}` : ''}` });
      return store.getPunch(id);
    });
  }, 'edit');

  route('PUT', '/api/admin/punches/:id', ({ me, params, body }) => {
    const id = Number(params.id);
    const p = store.getPunch(id);
    if (!p) throw new HttpError(404, 'Punch not found.');
    const { clockIn, clockOut, note } = parsePunchBody(body);
    return store.tx(() => {
      const overlap = store.findOverlap(p.employee_id, clockIn, clockOut, id);
      if (overlap) throw new HttpError(409, `Overlaps an existing punch (${fmt(overlap.clock_in)} - ${fmt(overlap.clock_out)}).`);
      store.updatePunch(id, clockIn, clockOut, note);
      store.audit(me.name, 'punch_edited', {
        employeeId: p.employee_id,
        punchId: id,
        details: `was ${fmt(p.clock_in)} - ${fmt(p.clock_out)}; now ${fmt(clockIn)} - ${fmt(clockOut)}${note ? ` | ${note}` : ''}`,
      });
      return store.getPunch(id);
    });
  }, 'edit');

  route('DELETE', '/api/admin/punches/:id', ({ me, params, query }) => {
    const id = Number(params.id);
    const p = store.getPunch(id);
    if (!p) throw new HttpError(404, 'Punch not found.');
    const reason = (query.get('reason') || '').slice(0, 500);
    store.deletePunch(id);
    store.audit(me.name, 'punch_deleted', {
      employeeId: p.employee_id,
      punchId: id,
      details: `${fmt(p.clock_in)} - ${fmt(p.clock_out)}${reason ? ` | ${reason}` : ''}`,
    });
    return { ok: true };
  }, 'edit');

  // Clock out an employee who forgot.
  route('POST', '/api/admin/employees/:id/clock-out', ({ me, params }) => {
    const id = Number(params.id);
    const open = store.openPunch(id);
    if (!open) throw new HttpError(409, 'Employee is not clocked in.');
    const t = now();
    store.clockOut(open.id, t);
    store.db.prepare('UPDATE punches SET edited = 1 WHERE id = ?').run(open.id);
    store.audit(me.name, 'admin_clock_out', { employeeId: id, punchId: open.id, details: fmt(t) });
    return { ok: true };
  }, 'edit');

  // ----- timesheets -----
  route('GET', '/api/admin/pay-periods', ({ query }) => {
    const count = Math.min(48, Math.max(1, Number(query.get('count')) || 24));
    return { periods: H.recentPayPeriods(now(), count) };
  }, 'view');

  route('GET', '/api/admin/report', ({ query }) => {
    const { from, to } = parseRange(query);
    return buildReport(from, to);
  }, 'view');

  route('GET', '/api/admin/report.csv', ({ query }) => {
    const { from, to } = parseRange(query);
    const rep = buildReport(from, to);
    const detail = query.get('detail') === '1';
    const lines = [];
    if (detail) {
      lines.push(['Employee', 'Date', 'Regular Hours', 'Overtime Hours', 'Total Hours']);
      for (const r of rep.rows) {
        for (const d of r.days) lines.push([r.name, d.date, d.regular.toFixed(2), d.overtime.toFixed(2), (d.regular + d.overtime).toFixed(2)]);
      }
    } else {
      lines.push(['Employee', 'Period Start', 'Period End', 'Regular Hours', 'Overtime Hours', 'Total Hours']);
      for (const r of rep.rows) {
        lines.push([r.name, rep.from, rep.to, r.regular.toFixed(2), r.overtime.toFixed(2), r.total.toFixed(2)]);
      }
    }
    const csv = lines.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
    return {
      _raw: csv,
      _type: 'text/csv; charset=utf-8',
      _filename: `timesheet_${rep.from}_to_${rep.to}${detail ? '_daily' : ''}.csv`,
    };
  }, 'view');

  // ----- settings -----
  route('GET', '/api/admin/settings', () => ({
    ...store.publicSettings(),
    time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }), 'view');

  route('PUT', '/api/admin/settings', ({ me, body }) => {
    const notes = [];
    const s = store.publicSettings();
    if (body.company_name != null) {
      const v = String(body.company_name).trim().slice(0, 80);
      if (!v) throw new HttpError(400, 'Company name cannot be empty.');
      if (v !== s.company_name) { store.setSetting('company_name', v); notes.push(`company name: ${v}`); }
    }
    const num = (key, min, max, label) => {
      if (body[key] == null) return;
      const v = Number(body[key]);
      if (!Number.isFinite(v) || v < min || v > max) throw new HttpError(400, `${label} must be between ${min} and ${max}.`);
      if (v !== s[key]) { store.setSetting(key, v); notes.push(`${label}: ${v}`); }
    };
    num('weekly_ot_hours', 0, 168, 'Weekly overtime threshold');
    num('daily_ot_hours', 0, 24, 'Daily overtime threshold');
    num('week_start_day', 0, 6, 'Week start day');
    if (body.pin_length != null && Number(body.pin_length) !== s.pin_length) {
      const v = Number(body.pin_length);
      if (![4, 5, 6].includes(v)) throw new HttpError(400, 'PIN length must be 4, 5 or 6.');
      if (store.listEmployees().length > 0) {
        throw new HttpError(400, 'PIN length can only be changed before any employees are added.');
      }
      store.setSetting('pin_length', v);
      notes.push(`PIN length: ${v}`);
    }
    if (notes.length) store.audit(me.name, 'settings_changed', { details: notes.join('; ') });
    return { ...store.publicSettings(), time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  }, 'edit');

  route('GET', '/api/admin/audit', ({ query }) => {
    const limit = Math.min(500, Math.max(1, Number(query.get('limit')) || 200));
    const offset = Math.max(0, Number(query.get('offset')) || 0);
    return store.listAudit(limit, offset);
  }, 'view');

  route('GET', '/api/admin/backup', ({ me }) => {
    const tmp = path.join(os.tmpdir(), `timeclock-backup-${crypto.randomBytes(6).toString('hex')}.db`);
    store.backupTo(tmp);
    const data = fs.readFileSync(tmp);
    fs.unlinkSync(tmp);
    store.audit(me.name, 'backup_downloaded', {});
    return { _raw: data, _type: 'application/octet-stream', _filename: `timeclock-backup-${H.dateKey(now())}.db` };
  }, 'edit');

  // ---------- request handling ----------
  function getCookie(req, name) {
    const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.cookie || '');
    return m ? decodeURIComponent(m[1]) : null;
  }

  function clientIp(req) {
    if (trustProxy) {
      const fly = req.headers['fly-client-ip'];
      if (fly) return String(fly);
      const xff = req.headers['x-forwarded-for'];
      if (xff) return String(xff).split(',')[0].trim();
    }
    return req.socket.remoteAddress || 'unknown';
  }

  function isHttps(req) {
    if (req.socket.encrypted) return true;
    return trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  }

  function cookie(name, value, maxAgeMs, secure) {
    return `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? '; Secure' : ''}`;
  }

  function securityHeaders(secure) {
    const h = {
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        'font-src https://fonts.gstatic.com',
        "img-src 'self' data:",
        "connect-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'self'",
      ].join('; '),
    };
    if (secure) h['Strict-Transport-Security'] = 'max-age=31536000';
    return h;
  }

  async function readBody(req) {
    if (req.method === 'GET' || req.method === 'DELETE' || req.method === 'HEAD') return {};
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > 64 * 1024) throw new HttpError(413, 'Request too large.');
      chunks.push(c);
    }
    if (!chunks.length) return {};
    try {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return b && typeof b === 'object' ? b : {};
    } catch {
      throw new HttpError(400, 'Invalid JSON.');
    }
  }

  function serveStatic(req, res, pathname, headers) {
    if (pathname === '/') pathname = '/index.html';
    if (pathname === '/admin') pathname = '/admin.html';
    const file = path.normalize(path.join(PUBLIC_DIR, pathname));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(404, headers).end('Not found');
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { ...headers, 'Content-Type': 'text/plain' }).end('Not found');
        return;
      }
      res.writeHead(200, {
        ...headers,
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const secure = isHttps(req);
    const baseHeaders = securityHeaders(secure);

    // Health check for the hosting platform's monitor.
    if (pathname === '/healthz') {
      store.getSetting('company_name');
      res.writeHead(200, { ...baseHeaders, 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end('ok');
      return;
    }

    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, baseHeaders).end();
        return;
      }
      serveStatic(req, res, pathname, baseHeaders);
      return;
    }

    const send = (status, obj, headers = {}) => {
      res.writeHead(status, { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
      res.end(JSON.stringify(obj));
    };

    try {
      let match = null;
      let methodMismatch = false;
      for (const r of routes) {
        const m = r.re.exec(pathname);
        if (!m) continue;
        if (r.method !== req.method) { methodMismatch = true; continue; }
        match = { r, params: Object.fromEntries(r.keys.map((k, i) => [k, m[i + 1]])) };
        break;
      }
      if (!match) throw new HttpError(methodMismatch ? 405 : 404, 'Not found.');

      const t = now();
      const cookies = [];

      // Paired tablet?
      const deviceToken = getCookie(req, 'tc_device');
      const device = store.deviceForToken(deviceToken);
      if (match.r.auth === 'device') {
        if (requireDevice && !device) {
          throw new HttpError(401, 'This tablet is not set up as a time clock.', { code: 'device_not_paired' });
        }
        if (device && (!device.last_seen_at || t - device.last_seen_at > 60000)) store.touchDevice(device.id, t);
      }

      // Signed-in manager?
      const token = getCookie(req, 'tc_session');
      let me = null;
      if (match.r.auth === 'view' || match.r.auth === 'edit' || pathname === '/api/admin/logout') {
        me = store.sessionManager(token, t);
        if (!me && pathname !== '/api/admin/logout') throw new HttpError(401, 'Please log in.', { code: 'login_required' });
        if (me && match.r.auth === 'edit' && me.role !== 'admin') {
          throw new HttpError(403, 'Your account can view hours but not change them. Ask an admin.', { code: 'read_only' });
        }
        // Keep active managers signed in: renew once a day.
        if (me && me.expires_at - t < SESSION_MS - DAY) {
          store.extendSession(me.token_hash, t + SESSION_MS);
          cookies.push(cookie('tc_session', token, SESSION_MS, secure));
        }
      }

      const body = await readBody(req);
      const ip = clientIp(req);
      const out = await match.r.handler({ req, body, params: match.params, query: url.searchParams, ip, token, me, device });

      if (out && out._raw != null) {
        res.writeHead(200, {
          ...baseHeaders,
          'Content-Type': out._type,
          'Content-Disposition': `attachment; filename="${out._filename}"`,
          'Cache-Control': 'no-store',
        });
        res.end(out._raw);
        return;
      }
      if (out && out._setSession) cookies.push(cookie('tc_session', out._setSession, SESSION_MS, secure));
      if (out && out._clearSession) cookies.push(cookie('tc_session', '', 0, secure));
      if (out && out._setDevice) cookies.push(cookie('tc_device', out._setDevice, DEVICE_COOKIE_MS, secure));
      if (out && out._refreshDevice) cookies.push(cookie('tc_device', deviceToken, DEVICE_COOKIE_MS, secure));
      if (out) for (const k of ['_setSession', '_clearSession', '_setDevice', '_refreshDevice']) delete out[k];
      send(200, out, cookies.length ? { 'Set-Cookie': cookies } : {});
    } catch (e) {
      if (e instanceof HttpError) {
        send(e.status, { error: e.message, ...e.extra });
      } else {
        console.error(e);
        send(500, { error: 'Server error.' });
      }
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  server.setupCode = setupCode;
  return server;
}

function csvCell(v) {
  const s = String(v);
  // Neutralize spreadsheet formula injection and quote when needed.
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// Daily local backups next to the database (keeps the newest `keep`).
// These protect against mistakes and corruption; also keep off-site copies.
function nightlyBackup(store, dbPath, keep = 30) {
  if (dbPath === ':memory:') return;
  const dir = path.join(path.dirname(dbPath), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `timeclock-${H.dateKey(Date.now())}.db`);
  if (!fs.existsSync(file)) {
    store.backupTo(file);
    console.log(`Backup written: ${file}`);
  }
  const old = fs.readdirSync(dir).filter((f) => /^timeclock-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().slice(0, -keep);
  for (const f of old) fs.unlinkSync(path.join(dir, f));
}

module.exports = { createApp, nightlyBackup };

if (require.main === module) {
  const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'timeclock.db');
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const trustProxy = process.env.TRUST_PROXY === '1';
  const requireDevice = process.env.REQUIRE_TABLET_PAIRING !== '0';
  // A setup code can be chosen ahead of time (e.g. as a hosting secret), so it never
  // has to be read from the logs. Otherwise a random one is printed below.
  const chosenCode = (process.env.SETUP_CODE || '').trim();
  const setupCodeOk = /^\d{8,20}$/.test(chosenCode);
  const store = dbmod.open(dbPath);
  const server = createApp(store, { trustProxy, requireDevice, setupCode: setupCodeOk ? chosenCode : undefined });
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const housekeeping = () => {
    try {
      store.purgeExpired(Date.now());
      nightlyBackup(store, dbPath);
    } catch (e) {
      console.error('Housekeeping failed:', e);
    }
  };
  housekeeping();
  setInterval(housekeeping, 3600 * 1000).unref();

  server.listen(port, host, () => {
    console.log('Time clock running.');
    console.log(`  Database:  ${dbPath}`);
    console.log(`  Time zone: ${tz}`);
    if (/^(Etc\/)?UTC$/.test(tz)) {
      console.warn('  WARNING: the server time zone is UTC. Days, weeks and pay periods will be split at the wrong hour.');
      console.warn('           Set the TZ environment variable to your local zone, for example TZ=America/Chicago.');
    }
    if (!requireDevice) console.warn('  NOTE: tablet pairing is OFF (REQUIRE_TABLET_PAIRING=0). Only do this on a private network.');
    if (store.countManagers() === 0) {
      console.log('');
      if (chosenCode && !setupCodeOk) console.warn('  WARNING: SETUP_CODE must be 8 to 20 digits. Ignoring it and using a random code.');
      if (setupCodeOk) {
        console.log('  First-time setup: open /admin and enter the setup code you chose (SETUP_CODE).');
      } else {
        console.log(`  First-time setup code: ${server.setupCode}`);
        console.log('  Open /admin and enter this code to create the first manager account.');
      }
      console.log('');
    }
    const addrs = Object.values(os.networkInterfaces()).flat()
      .filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
    console.log(`  Time clock: http://localhost:${port}/`);
    for (const a of addrs) console.log(`  On your network: http://${a}:${port}/   (admin: http://${a}:${port}/admin)`);
  });
}
