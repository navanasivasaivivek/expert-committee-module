/* Expert Committee module - front end (no build step). Screens follow the module document:
   1 Put-up proposal  2 HOD clearance  3 Committee approval  4 Generate work order  5 List of work orders */
'use strict';

const $ = (s, r = document) => r.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = v => (v == null || v === '' ? '' : Number(v).toLocaleString('en-IN'));
const ROWS = [['PROPOSED', 'Proposed'], ['PREV1', 'Previous-1'], ['PREV2', 'Previous-2'], ['PREV3', 'Previous-3']];

const state = { token: sessionStorage.getItem('token'), user: JSON.parse(sessionStorage.getItem('user') || 'null'), masters: null };

// ---------- plumbing ----------
let toastTimer;
function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg; t.className = 'show ' + kind;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = ''), 4000);
}

async function api(method, url, body) {
  const r = await fetch('/api' + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(state.token && { Authorization: 'Bearer ' + state.token }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && state.token) { clearSession(); location.hash = '#/login'; }
  if (!r.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function clearSession() {
  state.token = null; state.user = null;
  sessionStorage.removeItem('token'); sessionStorage.removeItem('user');
}

/** Wrap an async click handler: disable the button, toast any error. */
function act(btn, fn) {
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try { await fn(); } catch (e) { toast(e.message, 'err'); } finally { btn.disabled = false; }
  });
}

const optionList = (list, sel, blank = true) =>
  (blank ? '<option value=""></option>' : '') +
  list.map(o => `<option value="${esc(o.code)}" ${o.code === sel ? 'selected' : ''}>${esc(o.label ?? o.code + ' – ' + o.name)}</option>`).join('');
const deptOptions = sel => optionList(state.masters.departments.map(d => ({ code: d.code, label: `${d.code} – ${d.name}` })), sel);
const lookupOptions = (type, sel) => optionList(state.masters.lookups[type] || [], sel);

// ---------- menu / routing ----------
const MENUS = {
  DEPT: [['#/put-up', 'Put-Up Proposal'], ['#/my', 'My Proposals']],
  HOD: [['#/hod', 'HOD Clearance']],
  EXPERT: [['#/committee', 'Committee Approval']],
  WO: [['#/wo', 'Generate Work Order'], ['#/wo-list', 'List of Work Orders']],
};
MENUS.ADMIN = [...MENUS.DEPT, ...MENUS.HOD, ...MENUS.EXPERT, ...MENUS.WO];

function renderMenu() {
  const bar = $('#topbar');
  bar.hidden = !state.user;
  if (!state.user) return;
  $('#who').textContent = `${state.user.name} · ${state.user.role}${state.user.dept ? ' · ' + state.user.dept : ''}`;
  $('#menu').innerHTML = MENUS[state.user.role].map(([h, l]) =>
    `<a href="${h}" class="${location.hash.startsWith(h) ? 'on' : ''}">${l}</a>`).join('');
}

const ROUTES = [
  [/^#\/login$/, renderLogin],
  [/^#\/put-up(?:\/(\d+))?$/, m => renderPutUp(m[1])],
  [/^#\/my$/, renderMyProposals],
  [/^#\/hod$/, () => renderQueue('HOD Clearance – Proposals awaiting HOD', 'PUT_UP', '#/hod/')],
  [/^#\/hod\/(\d+)$/, m => renderHod(m[1])],
  [/^#\/committee$/, () => renderQueue('Committee Approval – Proposals awaiting decision', 'HOD_CLEARED', '#/committee/')],
  [/^#\/committee\/(\d+)$/, m => renderCommittee(m[1])],
  [/^#\/wo$/, renderGenerateWO],
  [/^#\/wo-list$/, renderWOList],
  [/^#\/password$/, renderPassword],
];

async function route() {
  const hash = location.hash || '#/login';
  if (!state.token && hash !== '#/login') { location.hash = '#/login'; return; }
  if (state.token && !state.masters) state.masters = await api('GET', '/masters');
  renderMenu();
  const allowed = state.user ? MENUS[state.user.role].map(m => m[0]) : [];
  for (const [re, fn] of ROUTES) {
    const m = hash.match(re);
    if (!m) continue;
    if (hash !== '#/login' && hash !== '#/password' && !allowed.some(a => hash.startsWith(a))) { location.hash = allowed[0] || '#/login'; return; }
    try { await fn(m); } catch (e) { $('#app').innerHTML = `<div class="banner err">${esc(e.message)}</div>`; }
    return;
  }
  location.hash = state.user ? MENUS[state.user.role][0][0] : '#/login';
}
window.addEventListener('hashchange', route);
$('#logout').addEventListener('click', async () => {
  try { await api('POST', '/logout'); } catch {}
  clearSession(); state.masters = null; location.hash = '#/login'; route();
});

// ---------- login ----------
function renderLogin() {
  renderMenu();
  $('#app').innerHTML = `
  <div class="login">
    <h2 class="screen-title">Expert Committee – Log on</h2>
    <form class="panel" id="f">
      <label>Employee No <input name="empno" autocomplete="username" required autofocus></label>
      <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
      <button class="btn">Log on</button>
    </form>
  </div>`;
  $('#f').addEventListener('submit', async e => {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(e.target));
    try {
      const r = await api('POST', '/login', fd);
      state.token = r.token; state.user = r.user;
      sessionStorage.setItem('token', r.token); sessionStorage.setItem('user', JSON.stringify(r.user));
      state.masters = null;
      location.hash = MENUS[r.user.role][0][0];
    } catch (err) { toast(err.message, 'err'); }
  });
}

// ---------- change password ----------
function renderPassword() {
  $('#app').innerHTML = `
  <div class="login">
    <h2 class="screen-title">Change password</h2>
    <form class="panel" id="f">
      <label>Current password <input name="current" type="password" autocomplete="current-password" required></label>
      <label>New password (10+ characters) <input name="next" type="password" autocomplete="new-password" minlength="10" required></label>
      <label>Repeat new password <input name="again" type="password" autocomplete="new-password" minlength="10" required></label>
      <button class="btn">Change password</button>
    </form>
  </div>`;
  $('#f').addEventListener('submit', async e => {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(e.target));
    if (fd.next !== fd.again) return toast('New passwords do not match', 'err');
    try { await api('POST', '/change-password', { current: fd.current, next: fd.next }); toast('Password changed', 'ok'); location.hash = MENUS[state.user.role][0][0]; }
    catch (err) { toast(err.message, 'err'); }
  });
}

// ---------- shared proposal form ----------
/** mode: 'edit' (dept can type) | 'view' (read-only). extra: HTML for screen-specific fields. */
function proposalFormHTML(p, mode, { refFields = false } = {}) {
  const ro = mode === 'view' ? 'disabled' : '';
  const h = p.history || {};
  const f = (k, label, type = 'text', extra = '') =>
    `<label for="${k}">${label}</label><input id="${k}" type="${type}" value="${esc(p[k])}" ${ro} ${extra}>`;
  return `
  <div class="panel">
    <h3>${refFields ? 'Approval By Expert Committee for Nomination Contracts' : 'Put Up Expert Committee approval'}</h3>
    <div class="grid">
      <label for="dept">Dept/Sect</label>
      <select id="dept" ${mode === 'view' || state.user.dept ? 'disabled' : ''} class="req">${deptOptions(p.dept)}</select>
      <label for="budget_year">Budget Year</label>
      <input id="budget_year" value="${esc(p.budget_year)}" placeholder="2026-27" pattern="\\d{4}-\\d{2}" ${ro} class="req">
      ${refFields
        ? `<label>Exp.Ref.no</label><input readonly value="${esc(p.exp_ref_no)}">`
        : `<label>S.No</label><input readonly value="${esc(p.sno ?? 0)}">`}

      <label for="notesheet_no">Notesheet No</label>
      <input id="notesheet_no" class="span-3 req" value="${esc(p.notesheet_no)}" ${ro}>
      <label for="notesheet_date">NoteSheet Date</label>
      <input id="notesheet_date" type="date" value="${esc(p.notesheet_date)}" ${ro} class="req">

      <label for="work_desc">Work desc</label><input id="work_desc" class="span-all req" value="${esc(p.work_desc)}" ${ro}>
      <label for="agency_name">Agency Name</label><input id="agency_name" class="span-all req" value="${esc(p.agency_name)}" ${ro}>

      <label for="classif1">Classif.1</label><select id="classif1" ${ro}>${lookupOptions('CLASSIF1', p.classif1)}</select>
      <label for="classif2">Classif.2</label><select id="classif2" ${ro}>${lookupOptions('CLASSIF2', p.classif2)}</select>
      ${refFields
        ? `<label>Dept Incharg</label><input readonly value="${esc(p.dept_incharge)}">`
        : `<label>Prop.empno</label><input readonly value="${esc(p.prop_empno || state.user.empno)}">`}

      <label for="category">Category</label><select id="category" ${ro}>${lookupOptions('CATEGORY', p.category)}</select>
      <label for="award_history">Award Histry</label><select id="award_history" ${ro}>${lookupOptions('AWARD_HISTORY', p.award_history)}</select>
      ${refFields ? `<label>Prop.empno</label><input readonly value="${esc(p.prop_empno)}">` : ''}
    </div>

    <div class="hist">
      <span></span><span class="hd">Period</span><span class="hd">Value</span><span class="hd agency">Name of Agency</span>
      ${ROWS.map(([k, label]) => {
        const r = h[k] || {};
        return `<label>${label}</label>
          <input id="h_${k}_period" value="${esc(r.period)}" ${ro} ${k === 'PROPOSED' ? 'class="req"' : ''}>
          <input id="h_${k}_value" type="number" min="0" step="0.01" value="${esc(r.value)}" ${ro} ${k === 'PROPOSED' ? 'class="req"' : ''}>
          <input id="h_${k}_agency" class="agency" value="${esc(r.agency_name)}" ${ro}>`;
      }).join('')}
    </div>

    <label for="justification"><b>Justification</b></label>
    <textarea id="justification" ${mode === 'view' ? 'readonly' : ''}>${esc(p.justification)}</textarea>
  </div>`;
}

function collectProposal() {
  const v = id => $('#' + id).value.trim();
  const history = {};
  ROWS.forEach(([k]) => (history[k] = { period: v(`h_${k}_period`), value: v(`h_${k}_value`), agency_name: v(`h_${k}_agency`) }));
  return {
    dept: $('#dept').value || state.user.dept, budget_year: v('budget_year'), notesheet_no: v('notesheet_no'),
    notesheet_date: v('notesheet_date'), work_desc: v('work_desc'), agency_name: v('agency_name'),
    classif1: v('classif1'), classif2: v('classif2'), category: v('category'), award_history: v('award_history'),
    justification: $('#justification').value, history,
  };
}

function printDoc(title, p, extraHTML = '') {
  const w = window.open('', '_blank');
  if (!w) return toast('Allow pop-ups to print', 'err');
  const h = p.history || {};
  const lookup = (t, c) => (state.masters.lookups[t] || []).find(x => x.code === c)?.label || c || '';
  w.document.write(`<!doctype html><title>${esc(title)}</title>
  <style>body{font:13px Arial;margin:30px}h1{font-size:18px;text-align:center}table{border-collapse:collapse;width:100%;margin:10px 0}
  td,th{border:1px solid #444;padding:5px 8px;text-align:left;vertical-align:top}th{background:#eee;width:22%}pre{white-space:pre-wrap;font:inherit}</style>
  <h1>${esc(title)}</h1>
  <table>
   <tr><th>Dept/Sect</th><td>${esc(p.dept)}</td><th>Budget Year</th><td>${esc(p.budget_year)}</td></tr>
   <tr><th>S.No</th><td>${esc(p.sno)}</td><th>Exp.Ref.no</th><td>${esc(p.exp_ref_no)}</td></tr>
   <tr><th>Notesheet No / Date</th><td>${esc(p.notesheet_no)}</td><th>NoteSheet Date</th><td>${esc(p.notesheet_date)}</td></tr>
   <tr><th>Work description</th><td colspan="3">${esc(p.work_desc)}</td></tr>
   <tr><th>Agency</th><td colspan="3">${esc(p.agency_name)}</td></tr>
   <tr><th>Classif.1 / 2</th><td>${esc(lookup('CLASSIF1', p.classif1))} / ${esc(lookup('CLASSIF2', p.classif2))}</td>
       <th>Category / Award history</th><td>${esc(lookup('CATEGORY', p.category))} / ${esc(lookup('AWARD_HISTORY', p.award_history))}</td></tr>
  </table>
  <table><tr><th></th><th>Period</th><th>Value</th><th>Name of Agency</th></tr>
   ${ROWS.map(([k, l]) => `<tr><th>${l}</th><td>${esc(h[k]?.period)}</td><td>${money(h[k]?.value)}</td><td>${esc(h[k]?.agency_name)}</td></tr>`).join('')}</table>
  <b>Justification</b><pre>${esc(p.justification)}</pre>${extraHTML}`);
  w.document.close();
  setTimeout(() => w.print(), 300);
}

// ---------- screen 1: put up ----------
async function renderPutUp(id) {
  const p = id ? await api('GET', `/proposals/${id}`) : { dept: state.user.dept, budget_year: state.masters.fin.fy, history: {} };
  $('#app').innerHTML = `
    <h2 class="screen-title">Put-Up the proposal For Expert Committee.</h2>
    ${p.status === 'SENT_BACK' ? `<div class="banner err"><b>Sent back:</b> ${esc(p.recommendation)}</div>` : ''}
    ${proposalFormHTML(p, p.status && !['SENT_BACK', 'PUT_UP'].includes(p.status) ? 'view' : 'edit')}
    <div class="actions">
      <button class="btn" id="print">Print Copy</button>
      <button class="btn" id="save">${id ? 'Save &amp; re-put-up' : 'Put Up for HOD'}</button>
    </div>`;
  $('#print').onclick = () => printDoc('Put-Up the proposal For Expert Committee', { ...p, ...collectProposal() });
  act($('#save'), async () => {
    const saved = await api('POST', '/proposals', { ...collectProposal(), id: p.id });
    toast(`Proposal put up – S.No ${saved.sno}, sent to HOD`, 'ok');
    location.hash = '#/my';
  });
}

async function renderMyProposals() {
  const rows = await api('GET', '/proposals');
  $('#app').innerHTML = `<h2 class="screen-title">My Proposals</h2>` + listTable(rows, '#/put-up/', true);
}

function listTable(rows, linkBase, showRef = false) {
  if (!rows.length) return '<div class="empty">Nothing here.</div>';
  return `<table class="list"><tr><th>S.No</th><th>Dept</th><th>Budget Yr</th><th>Notesheet</th><th>Work</th><th>Agency</th>
    ${showRef ? '<th>Exp Ref</th>' : ''}<th>Status</th><th></th></tr>
    ${rows.map(r => `<tr><td>${r.sno}</td><td>${esc(r.dept)}</td><td>${esc(r.budget_year)}</td><td>${esc(r.notesheet_no)}</td>
      <td>${esc(r.work_desc)}</td><td>${esc(r.agency_name)}</td>${showRef ? `<td>${esc(r.exp_ref_no)}</td>` : ''}
      <td><span class="badge ${r.status}">${r.status.replace('_', ' ')}</span></td>
      <td><a href="${linkBase}${r.id}">Open</a></td></tr>`).join('')}</table>`;
}

async function renderQueue(title, status, linkBase) {
  const rows = await api('GET', `/proposals?status=${status}`);
  $('#app').innerHTML = `<h2 class="screen-title">${esc(title)}</h2>` + listTable(rows, linkBase, status !== 'PUT_UP');
}

function auditHTML(rows) {
  return `<details class="audit"><summary>History (${rows.length})</summary><ul>${rows.map(a =>
    `<li>${esc(a.at)} – ${esc(a.action)} by ${esc(a.empno)}${a.remarks ? ': ' + esc(a.remarks) : ''}</li>`).join('')}</ul></details>`;
}

// ---------- screen 2: HOD clearance ----------
async function renderHod(id) {
  const [p, audit] = await Promise.all([api('GET', `/proposals/${id}`), api('GET', `/proposals/${id}/audit`)]);
  const open = p.status === 'PUT_UP';
  $('#app').innerHTML = `
    <h2 class="screen-title">Put for Expert Committee clearance</h2>
    ${proposalFormHTML(p, 'view')}
    <div class="panel" style="border-top:0"><label for="remarks"><b>HOD remarks</b> (required to return to department)</label>
      <textarea id="remarks" class="short" ${open ? '' : 'readonly'}></textarea></div>
    <div class="actions">
      <button class="btn" id="print">Print Copy</button>
      ${open ? '<button class="btn danger" id="ret">Return to Dept</button><button class="btn" id="submit">Submit to Exp</button>' : `<span class="badge ${p.status}">${p.status}</span>`}
    </div>${auditHTML(audit)}`;
  $('#print').onclick = () => printDoc('Put for Expert Committee clearance', p);
  if (open) {
    act($('#submit'), async () => {
      const r = await api('POST', `/proposals/${id}/hod-submit`, { remarks: $('#remarks').value });
      toast(`Submitted to Expert Committee – Ref ${r.exp_ref_no}`, 'ok'); location.hash = '#/hod';
    });
    act($('#ret'), async () => {
      await api('POST', `/proposals/${id}/hod-return`, { remarks: $('#remarks').value });
      toast('Returned to department', 'ok'); location.hash = '#/hod';
    });
  }
}

// ---------- screen 3: committee approval ----------
async function renderCommittee(id) {
  const [p, audit] = await Promise.all([api('GET', `/proposals/${id}`), api('GET', `/proposals/${id}/audit`)]);
  const open = p.status === 'HOD_CLEARED';
  $('#app').innerHTML = `
    <h2 class="screen-title">Approval Screen</h2>
    ${proposalFormHTML(p, 'view', { refFields: true })}
    <div class="panel" style="border-top:0"><label for="reco"><b>Recommendation</b></label>
      <textarea id="reco" class="short" ${open ? '' : 'readonly'}>${open ? '' : esc(p.recommendation)}</textarea></div>
    <div class="actions">
      ${open ? '<button class="btn danger" id="back">Send back to Dept</button><button class="btn" id="approve">Approve</button>'
             : `<span class="badge ${p.status}">${p.status}</span>`}
      <button class="btn" id="print">Print Recomm.Copy</button>
    </div>${auditHTML(audit)}`;
  $('#print').onclick = () => printDoc('Expert Committee Recommendation', p,
    `<b>Recommendation</b><pre>${esc(open ? $('#reco').value : p.recommendation)}</pre>`);
  if (open) {
    act($('#approve'), async () => {
      await api('POST', `/proposals/${id}/approve`, { recommendation: $('#reco').value });
      toast(`Approved – ${p.exp_ref_no}`, 'ok'); location.hash = '#/committee';
    });
    act($('#back'), async () => {
      await api('POST', `/proposals/${id}/send-back`, { recommendation: $('#reco').value });
      toast('Sent back to department', 'ok'); location.hash = '#/committee';
    });
  }
}

// ---------- screen 4: generate work order ----------
async function renderGenerateWO() {
  const today = new Date().toISOString().slice(0, 10);
  $('#app').innerHTML = `
    <h2 class="screen-title">Generation of Work Orders</h2>
    <div class="panel">
      <div class="grid">
        <label for="dept">Dept/Sec</label><select id="dept" class="req">${deptOptions(state.user.dept)}</select>
        <span class="sp2"></span>
        <label for="exp_ref_no">Exp Ref No</label><input id="exp_ref_no" placeholder="EXP/2026-27/0001" class="req">

        <label>WO No</label><input id="wo_no" readonly>
        <label>WO Date</label><input id="wo_date" readonly>
        <label>Fin Year</label><input id="fin_year" readonly value="${esc(state.masters.fin.fy)}">

        <label>Qtr Fin Year</label><input id="qtr" readonly value="${state.masters.fin.qtr}"><span class="sp4"></span>
        <label>Work Descr.</label><input id="work_desc" class="span-all" readonly>
        <label>Agency Name</label><input id="agency_name" class="span-all" readonly>
      </div>
      <div id="refmsg" class="banner" hidden style="margin-top:12px"></div>
      <div class="grid" style="margin-top:16px">
        <label for="veh_type">Veh type</label><input id="veh_type">
        <label for="veh_model">Veh Model</label><input id="veh_model">
        <label for="veh_no">Veh No</label><input id="veh_no">

        <label for="neg_done">Neg Done</label><select id="neg_done"><option>No</option><option>Yes</option></select><span class="sp4"></span>
        <label for="estimate_value">Estimate Value</label><input id="estimate_value" type="number" min="0" step="0.01" class="req">
        <label for="est_remarks">Est Remarks</label><input id="est_remarks" class="span-r">
        <label for="award_value">Award Value</label><input id="award_value" type="number" min="0" step="0.01" class="req">
        <label for="award_remarks">Award Remarks</label><input id="award_remarks" class="span-r">
        <label for="cont_period">Cont period (Days)</label><input id="cont_period" type="number" min="1" step="1" class="req">
        <label for="fin_concur_done">Fin.Concur.Done</label><select id="fin_concur_done"><option>No</option><option>Yes</option></select><span class="sp2"></span>
        <label for="approved_by">Approved by</label><input id="approved_by" class="req">
        <label for="approved_dt">Approved Dt</label><input id="approved_dt" type="date" value="${today}" class="req"><span class="sp2"></span>
        <label for="wo_desc">Work Order Desc</label><textarea id="wo_desc" class="short span-all"></textarea>
      </div>
      <div class="actions">
        <button class="btn" id="gen" disabled>Generate Work Order</button>
        <button class="btn" id="list">List of Work Orders</button>
      </div>
    </div>`;

  let proposal = null;
  async function lookup() {
    proposal = null; $('#gen').disabled = true;
    const dept = $('#dept').value, ref = $('#exp_ref_no').value.trim();
    const msg = $('#refmsg');
    ['work_desc', 'agency_name'].forEach(k => ($('#' + k).value = ''));
    if (!dept || !ref) { msg.hidden = true; return; }
    try {
      proposal = await api('GET', `/lookup-ref?dept=${encodeURIComponent(dept)}&exp_ref_no=${encodeURIComponent(ref)}`);
      $('#work_desc').value = proposal.work_desc; $('#agency_name').value = proposal.agency_name;
      msg.hidden = proposal.status === 'APPROVED';
      msg.className = 'banner err';
      msg.textContent = `This proposal is ${proposal.status.replace('_', ' ')} – only APPROVED proposals can get a work order.`;
      $('#gen').disabled = proposal.status !== 'APPROVED';
    } catch (e) { msg.hidden = false; msg.className = 'banner err'; msg.textContent = e.message; }
  }
  $('#exp_ref_no').addEventListener('change', lookup);
  $('#dept').addEventListener('change', lookup);
  $('#list').onclick = () => (location.hash = '#/wo-list');

  act($('#gen'), async () => {
    const body = { dept: $('#dept').value, exp_ref_no: $('#exp_ref_no').value.trim() };
    ['veh_type', 'veh_model', 'veh_no', 'neg_done', 'est_remarks', 'estimate_value', 'award_remarks', 'award_value',
     'fin_concur_done', 'cont_period', 'approved_by', 'approved_dt', 'wo_desc'].forEach(k => (body[k] = $('#' + k).value));
    const w = await api('POST', '/work-orders', body);
    $('#wo_no').value = w.wo_no; $('#wo_date').value = w.wo_date; $('#fin_year').value = w.fin_year; $('#qtr').value = w.qtr_fin_year;
    $('#gen').disabled = true;
    toast(`Work order ${w.wo_no} generated`, 'ok');
  });
}

// ---------- screen 5: list of work orders ----------
async function renderWOList() {
  $('#app').innerHTML = `
    <h2 class="screen-title">List of Work Orders</h2>
    <div class="row-line"><label for="fy">Fin Year</label><input id="fy" class="req" value="${esc(state.masters.fin.fy)}" placeholder="2026-27"></div>
    <div id="tbl"></div>`;
  async function load() {
    const fy = $('#fy').value.trim();
    const rows = await api('GET', `/work-orders?fin_year=${encodeURIComponent(fy)}`);
    $('#tbl').innerHTML = rows.length ? `<table class="list"><tr><th>WO NO</th><th>WO DATE</th><th>EXP REF NO</th><th>DEPT</th><th>Work Order Selection</th></tr>
      ${rows.map(r => `<tr><td>${esc(r.wo_no)}</td><td>${esc(r.wo_date)}</td><td>${esc(r.exp_ref_no)}</td><td>${esc(r.dept)}</td>
        <td><button class="btn" data-id="${r.id}">Generate Work Order</button></td></tr>`).join('')}</table>`
      : '<div class="empty">No work orders for this financial year.</div>';
    $('#tbl').querySelectorAll('button[data-id]').forEach(b => (b.onclick = () => printWO(b.dataset.id)));
  }
  $('#fy').addEventListener('change', () => load().catch(e => toast(e.message, 'err')));
  await load();
}

/** The "Generate Work Order" button on the list prints the issued work order document. */
async function printWO(id) {
  try {
    const w = await api('GET', `/work-orders/${id}`);
    const win = window.open('', '_blank');
    if (!win) return toast('Allow pop-ups to print', 'err');
    const rows = [['Work Order No', w.wo_no], ['Date', w.wo_date], ['Financial Year / Qtr', `${w.fin_year} / Q${w.qtr_fin_year}`],
      ['Department', `${w.dept} – ${w.dept_name}`], ['Expert Committee Ref', w.exp_ref_no], ['Agency', w.agency_name],
      ['Work', w.work_desc], ['Vehicle', [w.veh_type, w.veh_model, w.veh_no].filter(Boolean).join(' / ')],
      ['Negotiation done', w.neg_done], ['Estimate Value', money(w.estimate_value)], ['Award Value', money(w.award_value)],
      ['Contract period', `${w.cont_period} days`], ['Financial concurrence', w.fin_concur_done],
      ['Approved by / on', `${w.approved_by} / ${w.approved_dt}`], ['Remarks', [w.est_remarks, w.award_remarks].filter(Boolean).join(' | ')],
      ['Description', w.wo_desc]];
    win.document.write(`<!doctype html><title>${esc(w.wo_no)}</title><style>body{font:14px Arial;margin:40px}h1{text-align:center}
      table{border-collapse:collapse;width:100%}td,th{border:1px solid #444;padding:7px 10px;text-align:left;vertical-align:top}th{width:30%;background:#eee}</style>
      <h1>WORK ORDER</h1><table>${rows.map(([k, v]) => `<tr><th>${k}</th><td>${esc(v)}</td></tr>`).join('')}</table>`);
    win.document.close();
    setTimeout(() => win.print(), 300);
  } catch (e) { toast(e.message, 'err'); }
}

route();
