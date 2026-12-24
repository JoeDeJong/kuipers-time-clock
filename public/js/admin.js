'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const DAY = 86400000;
  let info = null;
  let me = null; // the signed-in manager
  let settings = null;
  let payPeriods = [];
  let employees = [];
  let auditOffset = 0;

  // ---------- utils ----------
  async function api(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.code === 'login_required') {
      showLogin();
      throw new Error('Please log in again.');
    }
    if (!res.ok) throw new Error(data.error || 'Something went wrong.');
    return data;
  }

  function el(tag, attrs = {}, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v != null && v !== false) e.setAttribute(k, v);
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      e.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return e;
  }

  // Confirmations and short questions. The demo supplies window.ask, an in-page dialog.
  function ask(message, opts = {}) {
    if (window.ask) return window.ask(message, opts);
    return Promise.resolve(opts.input ? window.prompt(message, '') : window.confirm(message));
  }

  function toast(msg) {
    const t = el('div', { class: 'toast' }, msg);
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 2800);
  }

  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const dtLocal = (ms) => {
    const d = new Date(ms);
    return `${dateStr(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const parseDateStr = (s) => {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d);
  };
  const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  const fmtTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const fmtDay = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const fmtDayYear = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const fmtFull = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const fmtRange = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const h2 = (n) => Number(n || 0).toFixed(2);
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  function weekStart(d) {
    const ws = settings ? settings.week_start_day : 0;
    const diff = (d.getDay() - ws + 7) % 7;
    return addDays(new Date(d.getFullYear(), d.getMonth(), d.getDate()), -diff);
  }

  // ---------- auth ----------
  async function init() {
    info = await api('GET', '/api/info');
    document.title = `${info.company_name} Time Clock Admin`;
    if (info.setup_needed) { showLogin(); return; }
    try {
      await enterAdmin();
    } catch {
      showLogin();
    }
  }

  function showLogin() {
    me = null;
    $('adminView').classList.add('hidden');
    $('loginView').classList.remove('hidden');
    const setup = !!(info && info.setup_needed);
    $('loginHint').textContent = setup
      ? 'First-time setup: create the first manager account. You can add other managers after.'
      : 'Log in with your manager account.';
    for (const f of document.querySelectorAll('.setup-only')) f.classList.toggle('hidden', !setup);
    $('loginName').required = setup;
    $('loginConfirm').required = setup;
    $('loginCode').required = setup;
    $('loginPassword').autocomplete = setup ? 'new-password' : 'current-password';
    $('loginBtn').textContent = setup ? 'Create account' : 'Log in';
    $('loginPassword').value = '';
    $('loginConfirm').value = '';
    (setup ? $('loginName') : ($('loginEmail').value ? $('loginPassword') : $('loginEmail'))).focus();
  }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginErr').textContent = '';
    const email = $('loginEmail').value.trim();
    const password = $('loginPassword').value;
    $('loginBtn').disabled = true;
    try {
      if (info.setup_needed) {
        if (password !== $('loginConfirm').value) throw new Error('Passwords do not match.');
        await api('POST', '/api/admin/setup', { name: $('loginName').value, email, password, setup_code: $('loginCode').value.trim() });
        info.setup_needed = false;
      } else {
        await api('POST', '/api/admin/login', { email, password });
      }
      await enterAdmin();
    } catch (err) {
      $('loginErr').textContent = err.message;
      $('loginPassword').value = '';
    } finally {
      $('loginBtn').disabled = false;
    }
  });

  $('logoutBtn').addEventListener('click', async () => {
    await api('POST', '/api/admin/logout').catch(() => {});
    showLogin();
  });

  const canEdit = () => !!me && me.role === 'admin';

  async function enterAdmin() {
    me = await api('GET', '/api/admin/me');
    settings = await api('GET', '/api/admin/settings');
    payPeriods = (await api('GET', '/api/admin/pay-periods')).periods;
    document.body.classList.toggle('role-viewer', !canEdit());
    $('adminTitle').textContent = settings.company_name;
    $('meName').textContent = me.name;
    $('meAvatar').textContent = initials(me.name);
    $('meRole').textContent = canEdit() ? 'Admin' : 'Viewer (read only)';
    $('moreName').textContent = me.name;
    $('moreAvatar').textContent = initials(me.name);
    $('moreRole').textContent = `${me.email} · ${canEdit() ? 'Admin' : 'Viewer (read only)'}`;
    $('pwUser').value = me.email;
    $('loginView').classList.add('hidden');
    $('adminView').classList.remove('hidden');
    await loadEmployees();
    initDates();
    showTab(employees.length || !canEdit() ? 'dashboard' : 'employees');
  }

  // ---------- tabs ----------
  const loaders = {
    dashboard: loadDashboard,
    timesheets: loadTimesheet,
    punches: loadPunches,
    employees: renderEmployees,
    settings: renderSettings,
    access: loadAccess,
    audit: () => { auditOffset = 0; $('auBody').innerHTML = ''; return loadAudit(); },
  };

  const MORE_TABS = ['settings', 'access', 'audit']; // on phones these live in the "More" menu

  function showTab(name) {
    const changed = document.querySelector(`[data-panel="${name}"]`).classList.contains('hidden');
    for (const b of document.querySelectorAll('button[data-tab]')) b.classList.toggle('active', b.dataset.tab === name);
    $('moreBtn').classList.toggle('active', MORE_TABS.includes(name));
    for (const s of document.querySelectorAll('[data-panel]')) s.classList.toggle('hidden', s.dataset.panel !== name);
    closeMore();
    if (changed) window.scrollTo(0, 0);
    Promise.resolve(loaders[name]()).catch((e) => toast(e.message));
  }

  for (const nav of [$('tabs'), $('mobileNav'), $('moreSheet')]) {
    nav.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-tab]');
      if (b) showTab(b.dataset.tab);
    });
  }

  // ---------- phone "More" menu ----------
  function closeMore() {
    $('moreSheet').classList.add('hidden');
    $('moreBtn').setAttribute('aria-expanded', 'false');
  }
  $('moreBtn').addEventListener('click', () => {
    const open = $('moreSheet').classList.toggle('hidden') === false;
    $('moreBtn').setAttribute('aria-expanded', String(open));
  });
  $('moreBackdrop').addEventListener('click', closeMore);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMore(); });
  $('moreLogout').addEventListener('click', () => { closeMore(); $('logoutBtn').click(); });

  // ---------- tables become cards on phones ----------
  // Each cell gets its column name (data-label) so CSS can show "Regular 40.00"
  // in a card instead of a table that is too wide for the screen.
  function labelTables() {
    for (const table of document.querySelectorAll('.table-wrap > table')) {
      const heads = [...table.tHead.rows[0].cells];
      for (const tr of table.tBodies[0].rows) {
        if (tr.cells.length !== heads.length) continue; // section headers, empty and detail rows
        [...tr.cells].forEach((td, i) => {
          if (!td.hasAttribute('data-label')) td.setAttribute('data-label', heads[i].textContent.trim());
          if (heads[i].hasAttribute('data-wide')) td.classList.add('wide');
        });
      }
    }
  }
  let labelQueued = false;
  new MutationObserver(() => {
    if (labelQueued) return;
    labelQueued = true;
    requestAnimationFrame(() => { labelQueued = false; labelTables(); });
  }).observe(document.querySelector('.admin-body'), { childList: true, subtree: true });

  // ---------- shared bits ----------
  function initials(name) {
    const parts = String(name).trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
  }
  function person(name, meta) {
    return el('div', { class: 'person' },
      el('span', { class: 'avatar', 'aria-hidden': 'true' }, initials(name)),
      el('div', {}, el('div', { class: 'name' }, name), meta ? el('div', { class: 'meta' }, meta) : ''));
  }
  function stat(label, value, opts = {}) {
    return el('div', { class: 'stat' + (opts.cls ? ` ${opts.cls}` : '') },
      el('div', { class: 'label' }, label),
      el('div', { class: 'value' }, value, opts.unit ? el('small', {}, opts.unit) : ''),
      opts.foot ? el('div', { class: 'foot' }, opts.foot) : '');
  }
  function emptyRow(cols, text) {
    return el('tr', {}, el('td', { colspan: cols, class: 'empty' }, text));
  }
  function duration(ms) {
    const mins = Math.max(0, Math.floor(ms / 60000));
    const h = Math.floor(mins / 60);
    return h ? `${h}h ${mins % 60}m` : `${mins}m`;
  }
  // Overtime is highlighted only when there is some.
  const otCell = (v) => el('td', { class: Number(v) > 0 ? 'num ot' : 'num muted' }, h2(v));
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  // ---------- dashboard ----------
  async function loadDashboard() {
    const d = await api('GET', '/api/admin/dashboard');
    $('dashWeek').textContent = `Workweek starting ${fmtDayYear.format(parseDateStr(d.week_from))}. Updates every 30 seconds.`;
    const active = d.employees.filter((e) => e.active);
    const inNow = d.employees.filter((e) => e.clocked_in_at);
    const sum = (k) => d.employees.reduce((t, e) => t + e.week[k], 0);
    const otCount = d.employees.filter((e) => e.week.overtime > 0).length;
    $('dashStats').replaceChildren(
      stat('Clocked in now', String(inNow.length), { cls: 'live', unit: `of ${active.length}` }),
      stat('Regular hours', h2(sum('regular')), { foot: 'This week, everyone' }),
      stat('Overtime hours', h2(sum('overtime')), { cls: sum('overtime') > 0 ? 'ot' : '', foot: otCount ? `${plural(otCount, 'person', 'people')} in overtime` : 'No overtime this week' }),
      stat('Total hours', h2(sum('total')), { foot: 'This week so far' }),
    );
    const body = $('dashBody');
    body.innerHTML = '';
    if (!d.employees.length) {
      body.appendChild(emptyRow(6, 'No employees yet. Add your team on the Employees page.'));
      return;
    }
    const sorted = [...d.employees].sort((a, b) => (!!b.clocked_in_at - !!a.clocked_in_at) || a.name.localeCompare(b.name));
    const now = Date.now();
    for (const e of sorted) {
      body.appendChild(el('tr', {},
        el('td', {}, person(e.name, e.clocked_in_at ? `On the clock for ${duration(now - e.clocked_in_at)}` : null)),
        el('td', {}, e.clocked_in_at
          ? el('span', { class: 'tag in dot' }, `In since ${fmtTime.format(new Date(e.clocked_in_at))}`)
          : el('span', { class: 'tag dot' }, 'Out')),
        el('td', { class: 'num' }, h2(e.week.regular)),
        otCell(e.week.overtime),
        el('td', { class: 'num' }, el('b', {}, h2(e.week.total))),
        el('td', { class: 'actions' }, e.clocked_in_at
          ? el('button', { class: 'btn small edit-only', onclick: () => adminClockOut(e) }, 'Clock out')
          : ''),
      ));
    }
  }

  async function adminClockOut(e) {
    if (!(await ask(`Clock out ${e.name} now?`, { ok: 'Clock out' }))) return;
    try {
      await api('POST', `/api/admin/employees/${e.id}/clock-out`);
      toast(`${e.name} clocked out.`);
      loadDashboard();
    } catch (err) { toast(err.message); }
  }

  // ---------- dates ----------
  // Pay periods are semi-monthly: the 1st to the 15th, and the 16th to the end of the month.
  function periodLabel(p) {
    const from = parseDateStr(p.from);
    const to = parseDateStr(p.to);
    return fmtRange.formatRange ? fmtRange.formatRange(from, to) : `${fmtRange.format(from)} to ${fmtRange.format(to)}`;
  }

  function fillPeriods() {
    const sel = $('tsPreset');
    sel.innerHTML = '';
    sel.appendChild(el('optgroup', { label: 'Pay periods' }, payPeriods.map((p, i) =>
      el('option', { value: `pp:${p.from}:${p.to}` }, periodLabel(p) + (i === 0 ? ' (current)' : i === 1 ? ' (last)' : '')))));
    sel.appendChild(el('optgroup', { label: 'Other' },
      el('option', { value: 'this_week' }, 'This workweek'),
      el('option', { value: 'last_week' }, 'Last workweek'),
      el('option', { value: 'custom' }, 'Custom dates')));
  }

  function initDates() {
    fillPeriods();
    const cur = payPeriods[0];
    $('puFrom').value = cur.from;
    $('puTo').value = cur.to;
    applyPreset(`pp:${cur.from}:${cur.to}`);
  }

  function applyPreset(p) {
    const ws = weekStart(new Date());
    let from; let to;
    if (p.startsWith('pp:')) {
      [, from, to] = p.split(':');
    } else if (p === 'this_week') {
      from = dateStr(ws); to = dateStr(addDays(ws, 6));
    } else if (p === 'last_week') {
      from = dateStr(addDays(ws, -7)); to = dateStr(addDays(ws, -1));
    } else {
      return;
    }
    $('tsPreset').value = p;
    $('tsFrom').value = from;
    $('tsTo').value = to;
  }

  $('tsPreset').addEventListener('change', () => { applyPreset($('tsPreset').value); loadTimesheet(); });
  for (const id of ['tsFrom', 'tsTo']) {
    $(id).addEventListener('change', () => {
      const match = payPeriods.find((p) => p.from === $('tsFrom').value && p.to === $('tsTo').value);
      $('tsPreset').value = match ? `pp:${match.from}:${match.to}` : 'custom';
    });
  }

  // ---------- timesheets ----------
  async function loadTimesheet() {
    const from = $('tsFrom').value;
    const to = $('tsTo').value;
    const q = `from=${from}&to=${to}`;
    $('tsCsv').dataset.href = `/api/admin/report.csv?${q}`;
    $('tsCsvDaily').dataset.href = `/api/admin/report.csv?${q}&detail=1`;
    const r = await api('GET', `/api/admin/report?${q}`);
    $('tsTitle').textContent = `${fmtDayYear.format(parseDateStr(r.from))} to ${fmtDayYear.format(parseDateStr(r.to))}`;
    const rules = [];
    rules.push(r.rules.weeklyOtHours > 0 ? `Overtime after ${r.rules.weeklyOtHours} hours per week` : 'No weekly overtime');
    if (r.rules.dailyOtHours > 0) rules.push(`or ${r.rules.dailyOtHours} hours per day`);
    $('tsRules').textContent = `${rules.join(' ')}. Workweek starts ${DAYS[r.rules.weekStartDay]}. Overtime is counted by workweek, so a week that starts in the previous pay period counts those hours too. Hours are decimal (7.50 = 7 h 30 m). Click an employee for a daily breakdown.`;

    const worked = r.rows.filter((x) => x.total > 0).length;
    const otCount = r.rows.filter((x) => x.overtime > 0).length;
    $('tsStats').replaceChildren(
      stat('Regular hours', h2(r.totals.regular)),
      stat('Overtime hours', h2(r.totals.overtime), { cls: r.totals.overtime > 0 ? 'ot' : '', foot: otCount ? `${plural(otCount, 'person', 'people')} with overtime` : 'No overtime' }),
      stat('Total hours', h2(r.totals.total)),
      stat('Employees', String(worked), { foot: 'With hours in this period' }),
    );

    const body = $('tsBody');
    body.innerHTML = '';
    if (!r.rows.length) {
      body.appendChild(emptyRow(5, 'No employees yet.'));
      return;
    }
    for (const row of r.rows) {
      const detail = el('tr', { class: 'detail hidden' }, el('td', { colspan: 5 }, dayTable(row)));
      const main = el('tr', {
        class: 'clickable',
        onclick: () => { detail.classList.toggle('hidden'); main.classList.toggle('open'); },
      },
        el('td', {}, el('div', { class: 'person' },
          el('span', { class: 'chev', 'aria-hidden': 'true' }, '›'),
          el('span', { class: 'avatar', 'aria-hidden': 'true' }, initials(row.name)),
          el('div', {}, el('div', { class: 'name' }, row.name),
            (row.open || !row.active) ? el('div', { class: 'meta' },
              row.open ? el('span', { class: 'tag in dot' }, 'Clocked in') : '',
              !row.active ? el('span', { class: 'tag inactive' }, 'Inactive') : '') : ''))),
        el('td', { class: 'num' }, h2(row.regular)),
        otCell(row.overtime),
        el('td', { class: 'num' }, el('b', {}, h2(row.total))),
        el('td', { class: 'actions' }, el('button', {
          class: 'btn small',
          onclick: (ev) => { ev.stopPropagation(); openPunchesFor(row.employee_id, from, to); },
        }, 'View punches')),
      );
      body.appendChild(main);
      body.appendChild(detail);
    }
    body.appendChild(el('tr', { class: 'total' },
      el('td', {}, 'Total'),
      el('td', { class: 'num' }, h2(r.totals.regular)),
      otCell(r.totals.overtime),
      el('td', { class: 'num' }, h2(r.totals.total)),
      el('td', {}),
    ));
  }

  function dayTable(row) {
    if (!row.days.length) return el('div', { class: 'muted' }, 'No hours in this period.');
    return el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, 'Date'), el('th', { class: 'num' }, 'Regular'), el('th', { class: 'num' }, 'Overtime'), el('th', { class: 'num' }, 'Total'))),
      el('tbody', {}, row.days.map((d) => el('tr', {},
        el('td', {}, fmtDay.format(parseDateStr(d.date))),
        el('td', { class: 'num' }, h2(d.regular)),
        otCell(d.overtime),
        el('td', { class: 'num' }, h2(d.regular + d.overtime)),
      ))),
    );
  }

  $('tsRun').addEventListener('click', () => loadTimesheet().catch((e) => toast(e.message)));
  for (const id of ['tsCsv', 'tsCsvDaily']) {
    $(id).addEventListener('click', () => { if ($(id).dataset.href) window.location.href = $(id).dataset.href; });
  }
  $('tsPrint').addEventListener('click', () => {
    for (const r of document.querySelectorAll('#tsBody tr.detail')) r.classList.remove('hidden');
    window.print();
  });

  function openPunchesFor(empId, from, to) {
    $('puEmp').value = String(empId);
    $('puFrom').value = from;
    $('puTo').value = to;
    showTab('punches');
  }

  // ---------- punches ----------
  function fillEmployeeSelect(sel, includeAll) {
    const cur = sel.value;
    sel.innerHTML = '';
    if (includeAll) sel.appendChild(el('option', { value: '' }, 'All employees'));
    for (const e of employees) {
      sel.appendChild(el('option', { value: e.id }, e.name + (e.active ? '' : ' (inactive)')));
    }
    if (cur && [...sel.options].some((o) => o.value === cur)) sel.value = cur;
  }

  async function loadPunches() {
    fillEmployeeSelect($('puEmp'), true);
    const emp = $('puEmp').value;
    const q = `from=${$('puFrom').value}&to=${$('puTo').value}${emp ? `&employee_id=${emp}` : ''}`;
    const list = await api('GET', `/api/admin/punches?${q}`);
    const body = $('puBody');
    body.innerHTML = '';
    if (!list.length) {
      body.appendChild(emptyRow(6, 'No punches in this period.'));
      return;
    }
    let lastDay = null;
    for (const p of list) {
      const day = dateStr(new Date(p.clock_in));
      if (day !== lastDay) {
        body.appendChild(el('tr', { class: 'daybreak' }, el('td', { colspan: 6 }, fmtDayYear.format(new Date(p.clock_in)))));
        lastDay = day;
      }
      const end = p.clock_out || Date.now();
      const sameDay = p.clock_out && dateStr(new Date(p.clock_out)) === day;
      body.appendChild(el('tr', {},
        el('td', {}, person(p.employee_name)),
        el('td', { class: 'tabular' }, fmtTime.format(new Date(p.clock_in))),
        el('td', { class: 'tabular' }, p.clock_out
          ? (sameDay ? fmtTime.format(new Date(p.clock_out)) : fmtFull.format(new Date(p.clock_out)))
          : el('span', { class: 'tag in dot' }, 'Still clocked in')),
        el('td', { class: 'num' }, h2((end - p.clock_in) / 3600000)),
        el('td', {}, p.edited ? el('span', { class: 'tag edited' }, 'Edited') : '', p.note ? ` ${p.note}` : ''),
        el('td', { class: 'actions' }, el('button', { class: 'btn small edit-only', onclick: () => openPunchDlg(p) }, 'Edit')),
      ));
    }
  }

  $('puRun').addEventListener('click', () => loadPunches().catch((e) => toast(e.message)));
  $('puAdd').addEventListener('click', () => openPunchDlg(null));

  let editingPunch = null;
  function openPunchDlg(p) {
    editingPunch = p;
    fillEmployeeSelect($('pdEmp'), false);
    $('punchDlgTitle').textContent = p ? 'Edit punch' : 'Add punch';
    $('pdEmp').disabled = !!p;
    if (p) {
      $('pdEmp').value = String(p.employee_id);
      $('pdIn').value = dtLocal(p.clock_in);
      $('pdOut').value = p.clock_out ? dtLocal(p.clock_out) : '';
      $('pdNote').value = p.note || '';
    } else {
      if ($('puEmp').value) $('pdEmp').value = $('puEmp').value;
      const today = new Date();
      $('pdIn').value = `${dateStr(today)}T08:00`;
      $('pdOut').value = `${dateStr(today)}T16:30`;
      $('pdNote').value = '';
    }
    $('pdDelete').classList.toggle('hidden', !p);
    $('pdErr').textContent = '';
    $('punchDlg').showModal();
  }

  $('pdCancel').addEventListener('click', () => $('punchDlg').close());

  $('punchForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('pdErr').textContent = '';
    const body = { clock_in: $('pdIn').value, clock_out: $('pdOut').value, note: $('pdNote').value };
    try {
      if (editingPunch) {
        await api('PUT', `/api/admin/punches/${editingPunch.id}`, body);
      } else {
        body.employee_id = Number($('pdEmp').value);
        if (!body.employee_id) throw new Error('Choose an employee.');
        await api('POST', '/api/admin/punches', body);
      }
      $('punchDlg').close();
      toast('Saved.');
      loadPunches().catch((err) => toast(err.message));
    } catch (err) {
      $('pdErr').textContent = err.message;
    }
  });

  $('pdDelete').addEventListener('click', async () => {
    if (!editingPunch) return;
    const reason = await ask('Delete this punch? This cannot be undone. Enter a reason (optional):', { input: true, placeholder: 'Reason (optional)', ok: 'Delete punch', danger: true });
    if (reason === null) return;
    try {
      await api('DELETE', `/api/admin/punches/${editingPunch.id}?reason=${encodeURIComponent(reason)}`);
      $('punchDlg').close();
      toast('Punch deleted.');
      loadPunches().catch((err) => toast(err.message));
    } catch (err) {
      $('pdErr').textContent = err.message;
    }
  });

  // ---------- employees ----------
  async function loadEmployees() {
    employees = await api('GET', '/api/admin/employees');
  }

  async function renderEmployees() {
    await loadEmployees();
    const body = $('empBody');
    body.innerHTML = '';
    if (!employees.length) {
      body.appendChild(emptyRow(4, canEdit() ? 'No employees yet. Click "Add employee" to get started.' : 'No employees yet.'));
      return;
    }
    for (const e of employees) {
      body.appendChild(el('tr', {},
        el('td', {}, person(e.name)),
        el('td', {},
          e.active ? el('span', { class: 'tag dot accent' }, 'Active') : el('span', { class: 'tag inactive' }, 'Inactive'),
          e.clocked_in_at ? [' ', el('span', { class: 'tag in dot' }, 'Clocked in')] : ''),
        el('td', { class: 'muted' }, fmtDayYear.format(new Date(e.created_at))),
        el('td', { class: 'actions' }, el('button', { class: 'btn small edit-only', onclick: () => openEmpDlg(e) }, 'Edit')),
      ));
    }
  }

  let editingEmp = null;
  function openEmpDlg(e) {
    editingEmp = e;
    const len = settings.pin_length;
    $('empDlgTitle').textContent = e ? `Edit ${e.name}` : 'Add employee';
    $('edName').value = e ? e.name : '';
    $('edPin').value = '';
    $('edPin').maxLength = len;
    $('edPin').required = !e;
    $('edPinLabel').textContent = e ? 'New PIN' : 'PIN';
    $('edPinHint').textContent = e ? `Leave blank to keep their current PIN. ${len} digits.` : `${len} digits. Each employee needs a different PIN.`;
    $('edActiveWrap').classList.toggle('hidden', !e);
    $('edActive').checked = e ? !!e.active : true;
    $('edErr').textContent = '';
    $('empDlg').showModal();
    $('edName').focus();
  }

  $('empAdd').addEventListener('click', () => openEmpDlg(null));
  $('edCancel').addEventListener('click', () => $('empDlg').close());
  $('edRandom').addEventListener('click', () => {
    const len = settings.pin_length;
    const arr = new Uint32Array(len);
    crypto.getRandomValues(arr);
    $('edPin').value = Array.from(arr, (n) => n % 10).join('');
  });

  $('empForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    $('edErr').textContent = '';
    const body = { name: $('edName').value, pin: $('edPin').value.trim() };
    try {
      if (editingEmp) {
        body.active = $('edActive').checked;
        await api('PUT', `/api/admin/employees/${editingEmp.id}`, body);
      } else {
        await api('POST', '/api/admin/employees', body);
      }
      const pinMsg = body.pin ? ` PIN: ${body.pin}` : '';
      $('empDlg').close();
      toast(`Saved ${body.name.trim()}.${pinMsg}`);
      renderEmployees().catch((err) => toast(err.message));
    } catch (err) {
      $('edErr').textContent = err.message;
    }
  });

  // ---------- settings ----------
  async function renderSettings() {
    settings = await api('GET', '/api/admin/settings');
    $('setCompany').value = settings.company_name;
    $('setPinLen').value = String(settings.pin_length);
    $('setWeekly').value = settings.weekly_ot_hours;
    $('setDaily').value = settings.daily_ot_hours;
    $('setWeekStart').value = String(settings.week_start_day);
    $('setTz').textContent = settings.time_zone ? `Days, weeks and pay periods follow the server's time zone: ${settings.time_zone}.` : '';
    for (const f of $('setForm').querySelectorAll('input, select')) f.disabled = !canEdit();
    $('setErr').textContent = '';
    $('pwErr').textContent = '';
  }

  $('setForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('setErr').textContent = '';
    const body = {
      company_name: $('setCompany').value,
      pin_length: Number($('setPinLen').value),
      weekly_ot_hours: Number($('setWeekly').value),
      daily_ot_hours: Number($('setDaily').value),
      week_start_day: Number($('setWeekStart').value),
    };
    try {
      settings = await api('PUT', '/api/admin/settings', body);
      $('adminTitle').textContent = settings.company_name;
      toast('Settings saved.');
      renderSettings();
    } catch (err) {
      $('setErr').textContent = err.message;
    }
  });

  $('pwForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('pwErr').textContent = '';
    if ($('pwNew').value !== $('pwNew2').value) { $('pwErr').textContent = 'New passwords do not match.'; return; }
    try {
      await api('PUT', '/api/admin/me/password', { current_password: $('pwCurrent').value, new_password: $('pwNew').value });
      $('pwForm').reset();
      $('pwUser').value = me.email;
      toast('Password changed.');
    } catch (err) {
      $('pwErr').textContent = err.message;
    }
  });

  // ---------- access: managers and tablets ----------
  function ago(ms) {
    if (!ms) return 'Never';
    const mins = Math.floor((Date.now() - ms) / 60000);
    if (mins < 2) return 'Just now';
    if (mins < 60) return `${mins} minutes ago`;
    if (mins < 48 * 60) return `${Math.floor(mins / 60)} hours ago`;
    return fmtDayYear.format(new Date(ms));
  }

  async function loadAccess() {
    const [managers, devices] = await Promise.all([api('GET', '/api/admin/managers'), api('GET', '/api/admin/devices')]);
    const mb = $('mgrBody');
    mb.innerHTML = '';
    for (const m of managers) {
      mb.appendChild(el('tr', {},
        el('td', {}, person(m.name, m.id === me.id ? `${m.email} (you)` : m.email)),
        el('td', {},
          m.role === 'admin' ? el('span', { class: 'tag accent' }, 'Admin') : el('span', { class: 'tag' }, 'Viewer'),
          m.active ? '' : [' ', el('span', { class: 'tag inactive' }, 'Inactive')]),
        el('td', { class: 'muted' }, ago(m.last_login_at)),
        el('td', { class: 'actions' }, el('button', { class: 'btn small', onclick: () => openMgrDlg(m) }, 'Edit')),
      ));
    }
    const db = $('devBody');
    db.innerHTML = '';
    if (!devices.length) db.appendChild(emptyRow(4, 'No tablets set up yet. Click "Set up a tablet" to connect the shop tablet.'));
    for (const d of devices) {
      db.appendChild(el('tr', {},
        el('td', {}, el('b', {}, d.name)),
        el('td', { class: 'muted' }, fmtDayYear.format(new Date(d.created_at))),
        el('td', { class: 'muted' }, ago(d.last_seen_at)),
        el('td', { class: 'actions' }, el('button', { class: 'btn small danger', onclick: () => removeDevice(d) }, 'Remove')),
      ));
    }
  }

  async function removeDevice(d) {
    if (!(await ask(`Remove "${d.name}"? It will stop working as a time clock until it is set up again.`, { ok: 'Remove tablet', danger: true }))) return;
    try {
      await api('DELETE', `/api/admin/devices/${d.id}`);
      toast(`${d.name} removed.`);
      loadAccess();
    } catch (err) { toast(err.message); }
  }

  let editingMgr = null;
  function openMgrDlg(m) {
    editingMgr = m;
    $('mgrDlgTitle').textContent = m ? `Edit ${m.name}` : 'Add manager';
    $('mdName').value = m ? m.name : '';
    $('mdEmail').value = m ? m.email : '';
    $('mdRole').value = m ? m.role : 'viewer';
    $('mdPassword').value = '';
    $('mdPassword').required = !m;
    $('mdPasswordLabel').textContent = m ? 'New password' : 'Password';
    $('mdPasswordHint').textContent = m
      ? 'Leave blank to keep their current password. Setting one signs them out everywhere.'
      : 'At least 10 characters. Give it to them privately; they can change it under Settings.';
    $('mdActiveWrap').classList.toggle('hidden', !m);
    $('mdActive').checked = m ? !!m.active : true;
    $('mdErr').textContent = '';
    $('mgrDlg').showModal();
    $('mdName').focus();
  }

  $('mgrAdd').addEventListener('click', () => openMgrDlg(null));
  $('mdCancel').addEventListener('click', () => $('mgrDlg').close());
  $('mdRandom').addEventListener('click', () => {
    // 4 groups of 4 letters/digits, without look-alike characters.
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    const arr = new Uint32Array(16);
    crypto.getRandomValues(arr);
    const s = Array.from(arr, (n) => chars[n % chars.length]).join('');
    $('mdPassword').value = s.match(/.{4}/g).join('-');
  });

  $('mgrForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    $('mdErr').textContent = '';
    const body = { name: $('mdName').value, email: $('mdEmail').value, role: $('mdRole').value };
    if ($('mdPassword').value) body.password = $('mdPassword').value;
    try {
      if (editingMgr) {
        body.active = $('mdActive').checked;
        await api('PUT', `/api/admin/managers/${editingMgr.id}`, body);
      } else {
        await api('POST', '/api/admin/managers', body);
      }
      $('mgrDlg').close();
      toast(body.password ? `Saved ${body.name.trim()}. Password: ${body.password}` : `Saved ${body.name.trim()}.`);
      if (editingMgr && editingMgr.id === me.id) me = await api('GET', '/api/admin/me');
      loadAccess().catch((err) => toast(err.message));
    } catch (err) {
      $('mdErr').textContent = err.message;
    }
  });

  let pairTimer = null;
  $('devAdd').addEventListener('click', () => {
    $('dvName').value = '';
    $('dvErr').textContent = '';
    $('devStep1').classList.remove('hidden');
    $('devStep2').classList.add('hidden');
    $('dvCreate').classList.remove('hidden');
    $('devDlg').showModal();
    $('dvName').focus();
  });
  $('dvCancel').addEventListener('click', () => $('devDlg').close());
  $('devDlg').addEventListener('close', () => {
    clearInterval(pairTimer);
    if (!$('adminView').classList.contains('hidden')) loadAccess().catch(() => {});
  });
  $('devForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    $('dvErr').textContent = '';
    try {
      const r = await api('POST', '/api/admin/devices/pairing-code', { name: $('dvName').value.trim() || undefined });
      $('dvCode').textContent = r.code;
      $('devStep1').classList.add('hidden');
      $('devStep2').classList.remove('hidden');
      $('dvCreate').classList.add('hidden');
      const tick = () => {
        const left = Math.max(0, Math.round((r.expires_at - Date.now()) / 60000));
        $('dvExpires').textContent = left > 0
          ? `For "${r.name}". Works once. Expires in ${left} minute${left === 1 ? '' : 's'}.`
          : 'This code has expired. Close and get a new one.';
      };
      tick();
      clearInterval(pairTimer);
      pairTimer = setInterval(tick, 15000);
    } catch (err) {
      $('dvErr').textContent = err.message;
    }
  });

  // ---------- audit ----------
  const ACTIONS = {
    clock_in: 'Clocked in',
    clock_out: 'Clocked out',
    admin_clock_out: 'Clocked out by admin',
    punch_added: 'Punch added',
    punch_edited: 'Punch edited',
    punch_deleted: 'Punch deleted',
    employee_created: 'Employee added',
    employee_updated: 'Employee updated',
    settings_changed: 'Settings changed',
    admin_pin_set: 'Admin PIN set',
    manager_created: 'Manager added',
    manager_updated: 'Manager updated',
    device_paired: 'Tablet set up',
    device_removed: 'Tablet removed',
    pairing_code_created: 'Tablet code created',
    backup_downloaded: 'Backup downloaded',
  };

  const ACTION_STYLE = {
    clock_in: 'in', clock_out: '', admin_clock_out: 'edited', punch_added: 'edited',
    punch_edited: 'edited', punch_deleted: 'inactive', employee_created: 'accent',
    employee_updated: 'accent', settings_changed: 'accent', admin_pin_set: 'accent',
    manager_created: 'accent', manager_updated: 'accent', device_paired: 'accent',
    device_removed: 'inactive', pairing_code_created: '', backup_downloaded: '',
  };

  async function loadAudit() {
    const rows = await api('GET', `/api/admin/audit?limit=100&offset=${auditOffset}`);
    auditOffset += rows.length;
    $('auMore').classList.toggle('hidden', rows.length < 100);
    const body = $('auBody');
    for (const a of rows) {
      body.appendChild(el('tr', {},
        el('td', { class: 'tabular', style: 'white-space:nowrap' }, fmtFull.format(new Date(a.at))),
        el('td', {}, el('span', { class: `tag ${ACTION_STYLE[a.action] || ''}` }, ACTIONS[a.action] || a.action)),
        el('td', {}, a.employee_name || ''),
        el('td', { class: 'muted' }, a.details),
        el('td', { class: 'muted' }, a.actor === 'kiosk' ? 'Time clock' : a.actor),
      ));
    }
    if (!body.children.length) body.appendChild(emptyRow(5, 'Nothing recorded yet.'));
  }
  $('auMore').addEventListener('click', () => loadAudit().catch((e) => toast(e.message)));

  // Refresh "Who's In" periodically while visible.
  setInterval(() => {
    const dash = document.querySelector('[data-panel="dashboard"]');
    if (!$('adminView').classList.contains('hidden') && !dash.classList.contains('hidden')) {
      loadDashboard().catch(() => {});
    }
  }, 30000);

  init().catch((e) => {
    document.body.textContent = `Cannot reach the time clock server: ${e.message}`;
  });
})();
