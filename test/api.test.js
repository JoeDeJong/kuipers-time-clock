'use strict';
process.env.TZ = 'America/Chicago';
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db');
const { createApp } = require('../server/index');

const SETUP_CODE = '12345678';
const OWNER = { name: 'Dave Kuipers', email: 'dave@example.com', password: 'correct horse battery' };

async function setup(opts = {}) {
  const store = db.open(':memory:');
  let clock = new Date(2026, 10, 16, 8, 0).getTime(); // Mon Nov 16 2026 08:00
  const server = createApp(store, { now: () => clock, setupCode: SETUP_CODE, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Each client is a separate browser with its own cookies.
  function client(extraHeaders = {}) {
    const jar = new Map();
    async function call(method, path, body) {
      const res = await fetch(base + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
          ...extraHeaders,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      for (const sc of res.headers.getSetCookie()) {
        const [pair] = sc.split(';');
        const i = pair.indexOf('=');
        const k = pair.slice(0, i);
        const v = pair.slice(i + 1);
        if (/Max-Age=0\b/.test(sc)) jar.delete(k); else jar.set(k, v);
      }
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); } catch { data = text; }
      return { status: res.status, data, headers: res.headers, raw: res.headers.getSetCookie() };
    }
    return { call, jar };
  }

  // Sets up the owner account, then returns a logged-in admin client and a paired tablet.
  async function ready() {
    const admin = client();
    const r = await admin.call('POST', '/api/admin/setup', { ...OWNER, setup_code: SETUP_CODE });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const tablet = client();
    const code = await admin.call('POST', '/api/admin/devices/pairing-code', { name: 'Shop tablet' });
    assert.equal((await tablet.call('POST', '/api/kiosk/pair', { code: code.data.code })).status, 200);
    return { admin, tablet };
  }

  return { server, store, client, ready, setClock: (d) => { clock = d.getTime(); }, advance: (ms) => { clock += ms; } };
}

test('first-time setup needs the setup code and only works once', async (t) => {
  const { server, client } = await setup();
  t.after(() => server.close());
  const c = client();

  let info = await c.call('GET', '/api/info');
  assert.equal(info.data.setup_needed, true);
  assert.equal((await c.call('GET', '/api/admin/employees')).status, 401);

  assert.equal((await c.call('POST', '/api/admin/setup', { ...OWNER, setup_code: '00000000' })).status, 401);
  assert.equal((await c.call('POST', '/api/admin/setup', { ...OWNER, password: 'short', setup_code: SETUP_CODE })).status, 400);
  assert.equal((await c.call('POST', '/api/admin/setup', { ...OWNER, email: 'nope', setup_code: SETUP_CODE })).status, 400);
  const ok = await c.call('POST', '/api/admin/setup', { ...OWNER, setup_code: SETUP_CODE });
  assert.equal(ok.status, 200);
  assert.match(ok.raw[0], /tc_session=.+; HttpOnly; SameSite=Lax/);
  assert.doesNotMatch(ok.raw[0], /Secure/); // plain http in this test

  const me = await c.call('GET', '/api/admin/me');
  assert.equal(me.data.email, OWNER.email);
  assert.equal(me.data.role, 'admin');
  assert.equal(me.data.password_hash, undefined);

  // A second setup is refused, even with the right code.
  const other = client();
  assert.equal((await other.call('POST', '/api/admin/setup', { ...OWNER, email: 'x@example.com', setup_code: SETUP_CODE })).status, 409);
  info = await other.call('GET', '/api/info');
  assert.equal(info.data.setup_needed, false);
});

test('manager log in, log out, and account lockout', async (t) => {
  const { server, client, ready, advance } = await setup();
  t.after(() => server.close());
  await ready();
  const c = client();

  assert.equal((await c.call('POST', '/api/admin/login', { email: OWNER.email, password: 'wrong password' })).status, 401);
  assert.equal((await c.call('POST', '/api/admin/login', { email: 'nobody@example.com', password: OWNER.password })).status, 401);
  // Email is not case sensitive.
  assert.equal((await c.call('POST', '/api/admin/login', { email: 'DAVE@example.com', password: OWNER.password })).status, 200);
  assert.equal((await c.call('GET', '/api/admin/dashboard')).status, 200);
  await c.call('POST', '/api/admin/logout');
  assert.equal((await c.call('GET', '/api/admin/dashboard')).status, 401);

  // 5 wrong passwords lock the account for 15 minutes, even with the right password.
  for (let i = 0; i < 5; i++) await c.call('POST', '/api/admin/login', { email: OWNER.email, password: 'guess' + i });
  const locked = await c.call('POST', '/api/admin/login', { email: OWNER.email, password: OWNER.password });
  assert.equal(locked.status, 429);
  assert.ok(locked.data.retry_after > 60);
  advance(16 * 60 * 1000);
  assert.equal((await c.call('POST', '/api/admin/login', { email: OWNER.email, password: OWNER.password })).status, 200);

  // Sessions last 30 days and are renewed while in use.
  advance(20 * 86400000);
  const renewed = await c.call('GET', '/api/admin/me');
  assert.equal(renewed.status, 200);
  assert.match(renewed.raw[0], /tc_session=/);
  advance(20 * 86400000);
  assert.equal((await c.call('GET', '/api/admin/me')).status, 200);
  advance(31 * 86400000);
  const expired = await c.call('GET', '/api/admin/me');
  assert.equal(expired.status, 401);
  assert.equal(expired.data.code, 'login_required');
});

test('only paired tablets can clock employees in and out', async (t) => {
  const { server, client, ready, advance } = await setup();
  t.after(() => server.close());
  const { admin, tablet } = await ready();
  await admin.call('POST', '/api/admin/employees', { name: 'Alice', pin: '1234' });

  // A phone that is not paired cannot use the PIN pad, even with a valid PIN.
  const phone = client();
  let info = await phone.call('GET', '/api/info');
  assert.equal(info.data.device.paired, false);
  let r = await phone.call('POST', '/api/kiosk/lookup', { pin: '1234' });
  assert.equal(r.status, 401);
  assert.equal(r.data.code, 'device_not_paired');
  assert.equal((await phone.call('POST', '/api/kiosk/punch', { pin: '1234', action: 'in' })).status, 401);

  // Even a logged-in manager's browser is not a time clock.
  assert.equal((await admin.call('POST', '/api/kiosk/lookup', { pin: '1234' })).status, 401);

  info = await tablet.call('GET', '/api/info');
  assert.deepEqual(info.data.device, { paired: true, name: 'Shop tablet' });
  assert.match(info.raw.join(), /tc_device=/); // cookie refreshed so it does not expire
  r = await tablet.call('POST', '/api/kiosk/punch', { pin: '1234', action: 'in' });
  assert.equal(r.status, 200);

  // Pairing codes work once and expire.
  const code = (await admin.call('POST', '/api/admin/devices/pairing-code', {})).data.code;
  assert.equal((await phone.call('POST', '/api/kiosk/pair', { code })).status, 200);
  assert.equal((await client().call('POST', '/api/kiosk/pair', { code })).status, 401);
  const code2 = (await admin.call('POST', '/api/admin/devices/pairing-code', {})).data.code;
  advance(16 * 60 * 1000);
  const late = await client().call('POST', '/api/kiosk/pair', { code: code2 });
  assert.equal(late.status, 401);
  assert.equal(late.data.code, 'bad_pairing_code');

  // Removing a tablet stops it working.
  const devices = (await admin.call('GET', '/api/admin/devices')).data;
  assert.equal(devices.length, 2);
  const phoneDev = devices.find((d) => d.name === 'Time clock tablet');
  assert.equal((await admin.call('DELETE', `/api/admin/devices/${phoneDev.id}`)).status, 200);
  assert.equal((await phone.call('POST', '/api/kiosk/lookup', { pin: '1234' })).status, 401);
  assert.equal((await tablet.call('POST', '/api/kiosk/lookup', { pin: '1234' })).status, 200);
});

test('pairing can be turned off for a private network', async (t) => {
  const { server, client, ready } = await setup({ requireDevice: false });
  t.after(() => server.close());
  const { admin } = await ready();
  await admin.call('POST', '/api/admin/employees', { name: 'Alice', pin: '1234' });
  const anyBrowser = client();
  assert.equal((await anyBrowser.call('GET', '/api/info')).data.device.paired, true);
  assert.equal((await anyBrowser.call('POST', '/api/kiosk/lookup', { pin: '1234' })).status, 200);
});

test('viewers can see hours but cannot change anything', async (t) => {
  const { server, client, ready } = await setup();
  t.after(() => server.close());
  const { admin, tablet } = await ready();
  const alice = (await admin.call('POST', '/api/admin/employees', { name: 'Alice', pin: '1234' })).data;
  await tablet.call('POST', '/api/kiosk/punch', { pin: '1234', action: 'in' });

  const add = await admin.call('POST', '/api/admin/managers', { name: 'Pat', email: 'pat@example.com', role: 'viewer', password: 'viewer-password-1' });
  assert.equal(add.status, 200);
  assert.equal((await admin.call('POST', '/api/admin/managers', { name: 'Pat 2', email: 'PAT@example.com', role: 'viewer', password: 'viewer-password-1' })).status, 409);

  const pat = client();
  assert.equal((await pat.call('POST', '/api/admin/login', { email: 'pat@example.com', password: 'viewer-password-1' })).status, 200);
  assert.equal((await pat.call('GET', '/api/admin/me')).data.role, 'viewer');

  // Allowed: reading
  for (const path of ['/api/admin/dashboard', '/api/admin/employees', '/api/admin/pay-periods', '/api/admin/settings', '/api/admin/audit',
    '/api/admin/report?from=2026-11-16&to=2026-11-30', '/api/admin/report.csv?from=2026-11-16&to=2026-11-30', '/api/admin/punches?from=2026-11-16&to=2026-11-30']) {
    assert.equal((await pat.call('GET', path)).status, 200, path);
  }

  // Refused: changes, the manager list, tablets and backups
  const refused = [
    ['POST', '/api/admin/employees', { name: 'Eve', pin: '9999' }],
    ['PUT', `/api/admin/employees/${alice.id}`, { active: false }],
    ['POST', '/api/admin/punches', { employee_id: alice.id, clock_in: '2026-11-16T06:00', clock_out: '2026-11-16T07:00' }],
    ['POST', `/api/admin/employees/${alice.id}/clock-out`],
    ['PUT', '/api/admin/settings', { weekly_ot_hours: 30 }],
    ['GET', '/api/admin/managers'],
    ['POST', '/api/admin/managers', { name: 'Eve', email: 'eve@example.com', role: 'admin', password: 'eve-password-123' }],
    ['GET', '/api/admin/devices'],
    ['POST', '/api/admin/devices/pairing-code', {}],
    ['GET', '/api/admin/backup'],
  ];
  for (const [method, path, body] of refused) {
    const r = await pat.call(method, path, body);
    assert.equal(r.status, 403, `${method} ${path}`);
    assert.equal(r.data.code, 'read_only');
  }

  // Viewers can change their own password; other sessions are signed out.
  const patPhone = client();
  await patPhone.call('POST', '/api/admin/login', { email: 'pat@example.com', password: 'viewer-password-1' });
  assert.equal((await pat.call('PUT', '/api/admin/me/password', { current_password: 'nope', new_password: 'viewer-password-2' })).status, 400);
  assert.equal((await pat.call('PUT', '/api/admin/me/password', { current_password: 'viewer-password-1', new_password: 'viewer-password-2' })).status, 200);
  assert.equal((await pat.call('GET', '/api/admin/me')).status, 200);
  assert.equal((await patPhone.call('GET', '/api/admin/me')).status, 401);

  // Deactivating a manager signs them out immediately.
  await admin.call('PUT', `/api/admin/managers/${add.data.id}`, { active: false });
  assert.equal((await pat.call('GET', '/api/admin/me')).status, 401);
  assert.equal((await pat.call('POST', '/api/admin/login', { email: 'pat@example.com', password: 'viewer-password-2' })).status, 401);

  // There must always be an active admin.
  const owner = (await admin.call('GET', '/api/admin/me')).data;
  assert.equal((await admin.call('PUT', `/api/admin/managers/${owner.id}`, { role: 'viewer' })).status, 400);
  assert.equal((await admin.call('PUT', `/api/admin/managers/${owner.id}`, { active: false })).status, 400);

  // The audit log names who did what.
  const audit = (await admin.call('GET', '/api/admin/audit')).data;
  const created = audit.find((a) => a.action === 'manager_created' && /Pat/.test(a.details));
  assert.equal(created.actor, OWNER.name);
});

test('full flow: employees, punches, overtime, edits, pay periods', async (t) => {
  const { server, ready, setClock } = await setup();
  t.after(() => server.close());
  const { admin: call0, tablet: tab } = await ready();
  const call = call0.call;
  const kiosk = tab.call;

  // Employees
  const a = await call('POST', '/api/admin/employees', { name: 'Alice', pin: '1234' });
  assert.equal(a.status, 200);
  assert.equal((await call('POST', '/api/admin/employees', { name: 'Bob', pin: '1234' })).status, 409);
  assert.equal((await call('POST', '/api/admin/employees', { name: 'Bob', pin: '12' })).status, 400);
  const b = await call('POST', '/api/admin/employees', { name: 'Bob', pin: '5678' });
  assert.equal(b.status, 200);

  // Kiosk
  const bad = await kiosk('POST', '/api/kiosk/lookup', { pin: '0000' });
  assert.equal(bad.status, 401);
  assert.equal(bad.data.code, 'pin_not_recognized');
  let r = await kiosk('POST', '/api/kiosk/lookup', { pin: '1234' });
  assert.equal(r.data.name, 'Alice');
  assert.equal(r.data.clocked_in, false);
  r = await kiosk('POST', '/api/kiosk/punch', { pin: '1234', action: 'out' });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'not_in');
  r = await kiosk('POST', '/api/kiosk/punch', { pin: '1234', action: 'in' });
  assert.equal(r.data.action, 'in');
  assert.equal((await kiosk('POST', '/api/kiosk/punch', { pin: '1234', action: 'in' })).status, 409);
  setClock(new Date(2026, 10, 16, 16, 30));
  r = await kiosk('POST', '/api/kiosk/punch', { pin: '1234', action: 'out' });
  assert.equal(r.data.shift_hours, 8.5);
  assert.equal(r.data.week.regular, 8.5);

  // Days later the manager is still logged in (30-day sessions).
  setClock(new Date(2026, 10, 21, 12, 0));
  // Admin adds the rest of the week for Alice: Tue-Fri 9h each -> 44.5 total
  for (const d of ['17', '18', '19', '20']) {
    const res = await call('POST', '/api/admin/punches', {
      employee_id: a.data.id, clock_in: `2026-11-${d}T07:00`, clock_out: `2026-11-${d}T16:00`, note: 'paper timesheet',
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
  }

  // Overlap is rejected
  const ov = await call('POST', '/api/admin/punches', { employee_id: a.data.id, clock_in: '2026-11-20T15:00', clock_out: '2026-11-20T18:00' });
  assert.equal(ov.status, 409);

  let rep = await call('GET', '/api/admin/report?from=2026-11-15&to=2026-11-21');
  let alice = rep.data.rows.find((x) => x.name === 'Alice');
  assert.equal(alice.regular, 40);
  assert.equal(alice.overtime, 4.5);
  assert.equal(alice.total, 44.5);

  // Pay periods: the current one is Nov 16-30, the one before is Nov 1-15.
  const pp = await call('GET', '/api/admin/pay-periods?count=3');
  assert.deepEqual(pp.data.periods, [
    { from: '2026-11-16', to: '2026-11-30', current: true },
    { from: '2026-11-01', to: '2026-11-15', current: false },
    { from: '2026-10-16', to: '2026-10-31', current: false },
  ]);
  rep = await call('GET', '/api/admin/report?from=2026-11-16&to=2026-11-30');
  alice = rep.data.rows.find((x) => x.name === 'Alice');
  assert.equal(alice.total, 44.5);
  assert.equal(alice.overtime, 4.5);

  // Edit Friday's punch to end an hour earlier -> 3.5 OT
  const punches = await call('GET', `/api/admin/punches?from=2026-11-20&to=2026-11-20&employee_id=${a.data.id}`);
  assert.equal(punches.data.length, 1);
  const ed = await call('PUT', `/api/admin/punches/${punches.data[0].id}`, { clock_in: '2026-11-20T07:00', clock_out: '2026-11-20T15:00', note: 'left early' });
  assert.equal(ed.status, 200);
  assert.equal(ed.data.edited, 1);
  rep = await call('GET', '/api/admin/report?from=2026-11-15&to=2026-11-21');
  alice = rep.data.rows.find((x) => x.name === 'Alice');
  assert.equal(alice.overtime, 3.5);

  // CSV
  const csv = await call('GET', '/api/admin/report.csv?from=2026-11-16&to=2026-11-30');
  assert.match(csv.data, /Alice,2026-11-16,2026-11-30,40\.00,3\.50,43\.50/);
  assert.match(csv.headers.get('content-disposition'), /timesheet_2026-11-16_to_2026-11-30\.csv/);

  // Delete a punch
  const del = await call('DELETE', `/api/admin/punches/${punches.data[0].id}?reason=duplicate`);
  assert.equal(del.status, 200);

  // Bob forgets to clock out; admin clocks him out
  await kiosk('POST', '/api/kiosk/punch', { pin: '5678', action: 'in' });
  let dash = await call('GET', '/api/admin/dashboard');
  assert.ok(dash.data.employees.find((x) => x.name === 'Bob').clocked_in_at);
  assert.equal((await call('POST', `/api/admin/employees/${b.data.id}/clock-out`)).status, 200);
  dash = await call('GET', '/api/admin/dashboard');
  assert.equal(dash.data.employees.find((x) => x.name === 'Bob').clocked_in_at, null);

  // Deactivated employees cannot clock in
  await call('PUT', `/api/admin/employees/${b.data.id}`, { active: false });
  assert.equal((await kiosk('POST', '/api/kiosk/lookup', { pin: '5678' })).status, 401);

  // Audit log recorded things
  const audit = await call('GET', '/api/admin/audit');
  const actions = audit.data.map((x) => x.action);
  for (const act of ['clock_in', 'clock_out', 'punch_added', 'punch_edited', 'punch_deleted', 'admin_clock_out', 'employee_updated', 'device_paired']) {
    assert.ok(actions.includes(act), act);
  }

  // Settings
  const s = await call('PUT', '/api/admin/settings', { daily_ot_hours: 8 });
  assert.equal(s.data.daily_ot_hours, 8);
  assert.equal(s.data.time_zone, 'America/Chicago');
  assert.equal((await call('PUT', '/api/admin/settings', { pin_length: 6 })).status, 400);
});

test('wrong PINs pause the tablet briefly', async (t) => {
  const { server, ready } = await setup();
  t.after(() => server.close());
  const { tablet } = await ready();
  for (let i = 0; i < 5; i++) await tablet.call('POST', '/api/kiosk/lookup', { pin: '0000' });
  const locked = await tablet.call('POST', '/api/kiosk/lookup', { pin: '0000' });
  assert.equal(locked.status, 429);
  assert.equal(locked.data.code, 'locked');
  assert.ok(locked.data.retry_after > 0 && locked.data.retry_after <= 60);
});

test('behind an HTTPS proxy: secure cookies and per-client lockouts', async (t) => {
  const { server, client, store } = await setup({ trustProxy: true });
  t.after(() => server.close());
  const viaProxy = (ip) => client({ 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': `${ip}, 10.0.0.1` });
  const c = viaProxy('203.0.113.5');
  const r = await c.call('POST', '/api/admin/setup', { ...OWNER, setup_code: SETUP_CODE });
  assert.match(r.raw[0], /; Secure/);
  assert.match(r.headers.get('strict-transport-security'), /max-age/);
  assert.equal(store.countManagers(), 1);

  // 20 bad attempts from one address block that address only.
  const attacker = viaProxy('198.51.100.7');
  for (let i = 0; i < 20; i++) await attacker.call('POST', '/api/admin/login', { email: `x${i}@example.com`, password: 'nope' });
  assert.equal((await attacker.call('POST', '/api/admin/login', { email: OWNER.email, password: OWNER.password })).status, 429);
  assert.equal((await viaProxy('203.0.113.9').call('POST', '/api/admin/login', { email: OWNER.email, password: OWNER.password })).status, 200);
});

test('static files, security headers, health check and path traversal', async (t) => {
  const { server, client } = await setup();
  t.after(() => server.close());
  const c = client();
  const home = await c.call('GET', '/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
  assert.equal(home.headers.get('strict-transport-security'), null);
  assert.equal((await c.call('GET', '/admin')).status, 200);
  const health = await c.call('GET', '/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.data, 'ok');
  assert.equal((await c.call('GET', '/../package.json')).status, 404);
  assert.equal((await c.call('GET', '/%2e%2e/package.json')).status, 404);
  assert.equal((await c.call('GET', '/%E0%A4%A')).status, 400);
});
