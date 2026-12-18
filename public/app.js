// Single-page client for the four apps (Supplier, Buyer, Driver, Admin).
// The PoC has no sign-in: pick a role and a demo user at the top.

const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const peso = (n) => (n == null ? '—' : `₱${Number(n).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const pct = (n) => (n == null ? '—' : `${Math.round(n * 100)}%`);
const kg = (n) => `${Number(n ?? 0).toLocaleString('en-PH')} kg`;
const badge = (s) => `<span class="status ${esc(s)}">${esc(String(s).replace('_', ' '))}</span>`;

const state = { role: localStorage.getItem('role') || 'buyer', userId: null, users: [], crops: [], today: '', config: {}, quote: null, orderLines: [], cardGrade: {}, cardQty: {} };
const cropImg = (name) => `/img/crops/${String(name).toLowerCase().replace(/[^a-z]+/g, '-')}.jpg`;

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json();
  if (res.status === 401 && state.me?.authEnabled && path !== '/api/me') {
    state.me = null; // session ended: show the sign-in screen again
    setTimeout(render, 0);
  }
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

// ------------------------------------------------------------------ Google sign-in
const signedInAs = () => state.me?.authEnabled && state.me.user;
const isAdmin = () => !state.me?.authEnabled || state.me.user?.role === 'admin';

function signInView(error) {
  return `<section class="panel signin">
    <h1>Farm-to-Market</h1>
    <p class="muted">Sign in to sell produce, order, drive, or run the platform.</p>
    ${error ? `<p class="note">${esc(error)}</p>` : ''}
    <a class="gbtn" href="/auth/google"><svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9 3.6l6.7-6.7C35.6 2.5 30.2 0 24 0 14.6 0 6.6 5.4 2.7 13.3l7.8 6C12.4 13.7 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.1 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.4c-.5 2.9-2.2 5.3-4.6 6.9l7.4 5.7c4.3-4 6.9-9.9 6.9-17.1z"/><path fill="#FBBC05" d="M10.5 28.7c-.5-1.4-.8-3-.8-4.7s.3-3.3.8-4.7l-7.8-6C1 16.6 0 20.2 0 24s1 7.4 2.7 10.7l7.8-6z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.8-5.8l-7.4-5.7c-2.1 1.4-4.8 2.3-8.4 2.3-6.3 0-11.6-4.2-13.5-10l-7.8 6C6.6 42.6 14.6 48 24 48z"/></svg>Sign in with Google</a>
    <p class="muted" style="font-size:12px">Demo only: PayPal sandbox, no real money. <a href="/privacy.html">Privacy policy</a></p>
  </section>`;
}

function onboardView() {
  const p = state.me.profile;
  const roles = [['buyer', 'Buyer', 'restaurant, store, reseller'], ['supplier', 'Supplier', 'farmer or co-op'], ['driver', 'Driver', 'byahero or pasabuy'],
    ...(state.me.canBeAdmin ? [['admin', 'Admin', 'run the platform']] : [])];
  return `<section class="panel signin onboard">
    <h1>Welcome, ${esc(p.name)}</h1>
    <p class="muted">Signed in as ${esc(p.email)}. Set up your account once.</p>
    <form data-form="onboard">
      <div class="roles-pick">${roles.map(([v, l, d], i) => `<label><input type="radio" name="role" value="${v}" ${i === 0 ? 'checked' : ''}>${l}<div class="muted" style="font-size:12px">${d}</div></label>`).join('')}</div>
      <label>Name or business name<input name="name" value="${esc(p.name)}" required></label>
      <label>Business type (optional)<input name="businessType" placeholder="carinderia, restaurant, co-op…"></label>
      <label>Location<select name="location">${['Metro Manila', 'Benguet', 'Nueva Ecija', 'Pampanga', 'Bulacan'].map((l) => `<option>${l}</option>`).join('')}</select></label>
      <label>Mobile number (optional, for SMS)<input name="phone" placeholder="09XXXXXXXXX" pattern="09[0-9]{9}"></label>
      <button>Create account</button>
    </form>
    <button class="secondary" data-act="logout">Use a different Google account</button>
  </section>`;
}

function renderAccount() {
  const el = $('#account');
  const show = !!state.me?.authEnabled && !!state.me.profile;
  el.hidden = !show;
  if (!show) return;
  const p = state.me.profile;
  el.innerHTML = `${p.picture ? `<img src="${esc(p.picture)}" alt="" referrerpolicy="no-referrer">` : ''}
    <span title="${esc(p.email)}">${esc(state.me.user?.name || p.name)}${state.me.user ? ` <span class="muted">(${esc(state.me.user.role)})</span>` : ''}</span>
    <button class="secondary" data-act="logout">Sign out</button>`;
}

function toast(msg, error = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast${error ? ' error' : ''}`;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 4000);
}

async function act(fn, okMsg) {
  try {
    const r = await fn();
    if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg);
    await render();
    return r;
  } catch (e) { toast(e.message, true); }
}

const formData = (form) => Object.fromEntries(new FormData(form).entries());

function readPhoto(input) {
  const f = input?.files?.[0];
  if (!f) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsDataURL(f);
  });
}

// ------------------------------------------------------------------ shell
async function loadShell() {
  const s = await api('/api/state');
  state.today = s.today; state.config = s.config;
  $('#today').textContent = s.today;
  state.crops = await api('/api/crops');
  if (!state.payments) state.payments = await api('/api/payments/config');
  if (!isAdmin()) {
    // Signed in as a buyer, supplier or driver: only your own account and role.
    state.role = state.me.user.role;
    state.users = [state.me.user];
  } else if (state.role !== 'admin') {
    state.users = await api(`/api/users?role=${state.role}`);
  } else {
    state.users = state.me?.authEnabled ? [state.me.user] : await api('/api/users?role=admin');
  }
  document.querySelectorAll('#roles button').forEach((b) => { b.hidden = !isAdmin() && b.dataset.role !== state.role; });
  $('#advanceDay').hidden = !isAdmin();
  $('#userSelect').disabled = state.users.length < 2;
  const saved = Number(localStorage.getItem(`user:${state.role}`));
  state.userId = state.users.some((u) => u.id === saved) ? saved : state.users[0]?.id;
  $('#userSelect').innerHTML = state.users.map((u) => `<option value="${u.id}" ${u.id === state.userId ? 'selected' : ''}>${esc(u.name)}</option>`).join('');
  document.querySelectorAll('#roles button').forEach((b) => b.classList.toggle('active', b.dataset.role === state.role));
}

async function render() {
  if (!state.me) state.me = await api('/api/me');
  renderAccount();
  if (state.me.authEnabled && !state.me.user) {
    // Not signed in, or signed in but no account yet.
    document.querySelector('.topbar').classList.add('locked');
    for (const s of ['#roles', '.who', '.clock']) $(s).hidden = true;
    $('#app').innerHTML = state.me.profile ? onboardView() : signInView(state.authError);
    return;
  }
  for (const s of ['#roles', '.who', '.clock']) $(s).hidden = false;
  await loadShell();
  const view = { supplier: supplierView, buyer: buyerView, driver: driverView, admin: adminView }[state.role];
  $('#app').innerHTML = await view();
  if ($('#paypal-buttons')) mountPayPalButtons();
}

// ------------------------------------------------------------------ PayPal sandbox checkout
let paypalSdk = null;
function loadPayPalSdk() {
  if (!paypalSdk) {
    const { clientId, currency } = state.payments.paypal;
    paypalSdk = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(clientId)}&currency=${currency}&intent=capture&components=buttons`;
      s.onload = () => resolve(window.paypal);
      s.onerror = () => { paypalSdk = null; reject(new Error('Could not load PayPal. Check your internet connection.')); };
      document.head.appendChild(s);
    });
  }
  return paypalSdk;
}

async function mountPayPalButtons() {
  const el = $('#paypal-buttons');
  try {
    const paypal = await loadPayPalSdk();
    if (!document.body.contains(el)) return; // page re-rendered meanwhile
    await paypal.Buttons({
      style: { layout: 'horizontal', tagline: false, height: 38 },
      createOrder: async () => {
        const d = formData($('form[data-form="order"]'));
        const r = await api('/api/payments/paypal/orders', { body: { buyerId: state.userId, kind: d.kind, needDate: d.needDate || null, lines: state.orderLines } });
        return r.id;
      },
      onApprove: async (data) => {
        try {
          const o = await api(`/api/payments/paypal/orders/${encodeURIComponent(data.orderID)}/capture`, { body: {} });
          state.quote = null;
          toast(`Paid with PayPal: order #${o.id} placed for ${o.need_date}`);
        } catch (e) { toast(e.message, true); }
        await render();
      },
      onCancel: () => toast('PayPal payment cancelled. Nothing was charged.'),
      onError: (err) => toast(err?.message || 'PayPal error', true),
    }).render(el);
  } catch (e) {
    el.innerHTML = `<span class="muted">${esc(e.message)}</span>`;
  }
}

$('#roles').addEventListener('click', (e) => {
  const role = e.target.dataset.role;
  if (!role) return;
  state.role = role; state.quote = null;
  localStorage.setItem('role', role);
  render();
});
$('#userSelect').addEventListener('change', (e) => {
  localStorage.setItem(`user:${state.role}`, e.target.value);
  state.quote = null;
  render();
});
$('#advanceDay').addEventListener('click', () => act(() => api('/api/admin/advance-day', { body: {} }),
  (r) => `Now ${r.date}: ${r.autoConfirmed} auto-confirmed, ${peso(r.payouts)} paid out, ${r.flagged} late flagged, ${r.autoResourced} re-sourced.`));

// ------------------------------------------------------------------ shared panels
function notificationsPanel(list) {
  return `<section class="panel"><h2>Notifications</h2>
    ${list.length ? list.map((n) => `<div class="notif"><span class="d">${esc(n.date)}</span>${esc(n.text)}</div>`).join('') : '<p class="muted">Nothing yet.</p>'}
  </section>`;
}

function priceTable(rows, { admin = false, net = false } = {}) {
  return `<table><thead><tr><th>Crop</th><th>Grade</th>
    ${admin ? '<th class="num">P_market</th><th class="num">P_platform</th><th class="num">P_ask</th><th class="num">Supply</th><th class="num">Demand</th><th class="num">Adj.</th>' : ''}
    <th class="num">${net ? 'You get /kg' : 'P_ref'}</th>${net ? '' : '<th class="num">Transport</th><th class="num">Commission</th>'}<th class="num">Buyer pays /kg</th>
    ${admin ? '<th>Set market price</th>' : ''}</tr></thead><tbody>
    ${rows.map((r) => `<tr><td>${esc(r.crop)} <span class="muted">${esc(r.local_name || '')}</span></td><td>${esc(r.grade)}</td>
      ${admin ? `<td class="num">${peso(r.p_market)}</td><td class="num">${peso(r.p_platform)}</td><td class="num">${peso(r.p_ask)}</td>
        <td class="num">${kg(r.supply_kg)}</td><td class="num">${kg(r.demand_kg)}</td><td class="num">${(r.adjustment * 100).toFixed(1)}%</td>` : ''}
      <td class="num"><strong>${peso(r.farmer)}</strong></td>${net ? '' : `<td class="num">${peso(r.transport)}</td><td class="num">${peso(r.commission)}</td>`}
      <td class="num">${peso(r.buyer)}</td>
      ${admin ? `<td><form class="inline" data-form="market-price"><input type="hidden" name="cropId" value="${r.crop_id}"><input type="hidden" name="grade" value="${r.grade}">
        <input type="number" step="0.01" name="price" placeholder="${r.p_market ?? ''}" required><button class="small secondary">Set</button></form></td>` : ''}
    </tr>`).join('')}</tbody></table>`;
}

function assignmentRow(a, actions = '') {
  const late = a.days_late > 0 && ['assigned', 'picked_up'].includes(a.status);
  return `<tr>
    <td>#${a.id}<div class="muted">order #${a.order_id}</div></td>
    <td>${esc(a.crop)} ${esc(a.grade)}</td>
    <td class="num">${kg(a.qty_kg)}${a.delivered_kg != null ? `<div class="muted">delivered ${kg(a.delivered_kg)}</div>` : ''}${a.accepted_kg != null ? `<div class="muted">accepted ${kg(a.accepted_kg)}</div>` : ''}</td>
    <td>${esc(a.due_date)}${a.expected_date ? `<div class="muted">expected ${esc(a.expected_date)}</div>` : ''}</td>
    <td>${badge(a.status)} ${late ? badge('late') : ''}${a.price_cut > 0 ? `<div class="muted">price cut ${pct(a.price_cut)}</div>` : ''}${a.late_decision ? `<div class="muted">buyer: ${esc(a.late_decision)}</div>` : ''}</td>
    <td>${esc(a.supplier)}</td>
    <td>${esc(a.buyer)}</td>
    <td>${a.driver ? `${esc(a.driver)} <span class="muted">(${esc(a.trip_kind)})</span>` : '<span class="muted">no transport</span>'}</td>
    <td>${[a.pickup_photo, a.delivery_photo].filter((p) => p && p.startsWith('/uploads/')).map((p) => `<a href="${esc(p)}" target="_blank"><img class="thumb" src="${esc(p)}" alt="proof photo"></a>`).join(' ')}</td>
    <td><div class="actions">${actions}</div></td>
  </tr>`;
}
const assignmentHead = '<tr><th>Assignment</th><th>Item</th><th class="num">Qty</th><th>Due</th><th>Status</th><th>Supplier</th><th>Buyer</th><th>Transport</th><th>Proof</th><th></th></tr>';

function haggleTable(haggles, side) {
  if (!haggles.length) return '<p class="muted">No haggles.</p>';
  return `<table><thead><tr><th>#</th><th>Item</th><th class="num">Qty</th><th>Need date</th><th>Offers (₱/kg)</th><th>Status</th><th></th></tr></thead><tbody>
    ${haggles.map((h) => {
      const last = h.offers[h.offers.length - 1];
      const myTurn = h.status === 'open' && last && last.side !== side;
      return `<tr><td>${h.id}</td><td>${esc(h.crop)} ${esc(h.grade)}<div class="muted">${esc(side === 'buyer' ? h.supplier : h.buyer)}</div></td>
      <td class="num">${kg(h.qty_kg)}</td><td>${esc(h.need_date)}</td>
      <td>${h.offers.map((o) => `${o.side === side ? 'You' : 'Them'}: ${peso(o.price)}`).join('<br>')}<div class="muted">min ${peso(h.minOffer)}, P_ref ${peso(h.p_ref)}</div></td>
      <td>${badge(h.status)}${h.agreed_price ? `<div>${peso(h.agreed_price)}/kg</div>` : ''}</td>
      <td>${h.status === 'open' ? `<div class="actions">
        ${myTurn ? `<form class="inline" data-form="haggle-offer" data-id="${h.id}"><input type="number" step="0.01" name="price" placeholder="Counter" required><button class="small">Counter</button></form>
        <button class="small" data-act="haggle-accept" data-id="${h.id}">Accept ${peso(last.price)}</button>` : '<span class="muted">Waiting for other side</span>'}
        ${h.canMeetHalfway ? `<button class="small secondary" data-act="haggle-halfway" data-id="${h.id}">Meet halfway (${peso(h.halfwayPrice)})</button>` : ''}
        <button class="small danger" data-act="haggle-cancel" data-id="${h.id}">Cancel</button></div>` : ''}</td></tr>`;
    }).join('')}</tbody></table>`;
}

const cropOptions = () => state.crops.map((c) => `<option value="${c.id}">${esc(c.name)} (${esc(c.local_name)})</option>`).join('');

// ------------------------------------------------------------------ Supplier app
async function supplierView() {
  const id = state.userId;
  const [summary, prices, listings, assignments, notes, haggles] = await Promise.all([
    api(`/api/suppliers/${id}/summary`), api('/api/prices'), api(`/api/listings?supplierId=${id}&all=1`),
    api(`/api/assignments?supplierId=${id}`), api(`/api/notifications/${id}`),
    state.config.release2 ? api(`/api/haggles?userId=${id}`) : [],
  ]);
  const r = summary.rating;
  return `
  <div class="cards">
    <div class="card"><div class="label">Rating tier</div><div class="value">${badge(r.tier)}</div><div class="sub">${r.jobs} jobs in 90 days</div></div>
    <div class="card"><div class="label">Rating score</div><div class="value">${r.score == null ? '—' : pct(r.score)}</div><div class="sub">on-time ${pct(r.onTime)} · qty ${pct(r.quantity)} · quality ${pct(r.quality)}</div></div>
    <div class="card"><div class="label">Earned to date</div><div class="value">${peso(summary.earned)}</div><div class="sub">${kg(summary.kgSold)} sold</div></div>
    <div class="card"><div class="label">Average net per kg</div><div class="value">${peso(summary.avgNetPerKg)}</div></div>
    <div class="card"><div class="label">Pending payout</div><div class="value">${peso(summary.pendingPayout)}</div><div class="sub">paid out next day (24–48 h)</div></div>
  </div>
  <div class="grid2">
    <section class="panel"><h2>List produce for sale <small>update daily</small></h2>
      <form class="inline" data-form="listing">
        <label>Crop<select name="cropId">${cropOptions()}</select></label>
        <label>Grade<select name="grade"><option>A</option><option>B</option></select></label>
        <label>Quantity (kg)<input type="number" name="qtyKg" min="1" required></label>
        <label>Asking price ₱/kg<input type="number" step="0.01" name="askPrice" min="1" required></label>
        <label>Harvest date<input type="date" name="harvestDate" value="${state.today}"></label>
        ${state.config.release2 ? '<label>Lowest haggle price (hidden)<input type="number" step="0.01" name="haggleFloor"></label>' : ''}
        <button>List</button>
      </form>
      <p class="muted">Asks more than ${pct(state.config.maxAskOverRef)} above today's reference price are not matched. You are paid the reference price shown below, less any late-delivery cut.</p>
    </section>
    <section class="panel"><h2>Today's prices <small>what you get per kg</small></h2>${priceTable(prices, { net: true })}</section>
  </div>
  <section class="panel"><h2>My pickups and deliveries</h2>
    <table><thead>${assignmentHead}</thead><tbody>
    ${assignments.map((a) => assignmentRow(a, ['assigned', 'picked_up'].includes(a.status)
    ? `<form class="inline" data-form="delay" data-id="${a.id}"><input type="number" name="days" min="1" max="10" value="1" style="width:60px"><button class="small secondary">Report delay (days)</button></form>` : '')).join('') || '<tr><td colspan="10" class="muted">No assignments yet.</td></tr>'}
    </tbody></table>
  </section>
  ${state.config.release2 ? `<section class="panel"><h2>Haggles <small>Release 2</small></h2>${haggleTable(haggles, 'supplier')}</section>` : ''}
  <div class="grid2">
    <section class="panel"><h2>My listings</h2>
      <table><thead><tr><th>#</th><th>Item</th><th class="num">Left / listed</th><th class="num">Ask</th>${state.config.release2 ? '<th class="num">Haggle floor</th>' : ''}<th>Harvest</th><th>Status</th><th></th></tr></thead><tbody>
      ${listings.map((l) => `<tr><td>${l.id}</td><td>${esc(l.crop)} ${esc(l.grade)}</td><td class="num">${kg(l.qty_left)} / ${kg(l.qty_kg)}</td>
        <td class="num">${peso(l.ask_price)}</td>${state.config.release2 ? `<td class="num">${peso(l.haggle_floor)}</td>` : ''}<td>${esc(l.harvest_date)}</td><td>${badge(l.status)}</td>
        <td>${l.status === 'active' ? `<button class="small danger" data-act="withdraw" data-id="${l.id}">Withdraw</button>` : ''}</td></tr>`).join('')}
      </tbody></table>
    </section>
    ${notificationsPanel(notes)}
  </div>`;
}

// ------------------------------------------------------------------ Buyer app
async function buyerView() {
  const id = state.userId;
  const [orders, notes, wallet, listings, prices, haggles] = await Promise.all([
    api(`/api/orders?buyerId=${id}`), api(`/api/notifications/${id}`), api(`/api/wallet/${id}`),
    api('/api/listings'), api('/api/prices'), state.config.release2 ? api(`/api/haggles?userId=${id}`) : [],
  ]);
  const q = state.quote;
  const supply = {};
  for (const l of listings) {
    const k = `${l.crop_id}|${l.grade}`;
    supply[k] ??= { kg: 0, farms: new Set() };
    supply[k].kg += l.qty_left; supply[k].farms.add(l.supplier_id);
  }
  const priceOf = (cropId, grade) => prices.find((r) => r.crop_id === cropId && r.grade === grade);
  const cartKg = state.orderLines.reduce((t, l) => t + Number(l.qtyKg || 0), 0);
  const days = state.config.tripWeekdays.map((d) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d]).join(', ');
  const product = (c) => {
    const grade = state.cardGrade[c.id] || 'A';
    const p = priceOf(c.id, grade);
    const s = supply[`${c.id}|${grade}`];
    const inCart = state.orderLines.filter((l) => Number(l.cropId) === c.id).reduce((t, l) => t + Number(l.qtyKg), 0);
    return `<article class="product">
      <div class="pimg"><img src="${cropImg(c.name)}" alt="${esc(c.name)}" loading="lazy" onerror="this.remove()">
        ${inCart ? `<span class="incart">${kg(inCart)} in order</span>` : ''}</div>
      <div class="pbody">
        <div class="ptitle"><h3>${esc(c.name)}</h3><span class="muted">${esc(c.local_name || '')}</span></div>
        <div class="pprice">${p ? `${peso(p.buyer)}<small>/kg</small>` : '<span class="muted">no price yet</span>'}</div>
        <div class="pstock ${s ? '' : 'out'}">${s ? `${kg(s.kg)} available · ${s.farms.size} farm${s.farms.size > 1 ? 's' : ''}` : 'Out of stock for this grade'}</div>
        <div class="seg" role="group" aria-label="Grade">${['A', 'B'].map((g) => `<button type="button" class="${g === grade ? 'on' : ''}" data-act="card-grade" data-id="${c.id}" data-grade="${g}">Grade ${g}</button>`).join('')}</div>
        <div class="padd"><label class="qty"><input type="number" min="1" step="10" value="${esc(state.cardQty[c.id] || 50)}" data-cardqty="${c.id}" aria-label="Quantity in kg"><span>kg</span></label>
          <button type="button" data-act="add-cart" data-id="${c.id}" ${s ? '' : 'disabled'}>Add</button></div>
      </div>
    </article>`;
  };
  const lateCount = orders.flatMap((o) => o.lines.flatMap((l) => l.assignments)).filter((a) => a.days_late > 0 && ['assigned', 'picked_up'].includes(a.status) && !a.late_decision).length;
  return `
  <section class="shop-hero">
    <div><h1>Fresh from the farm, straight to your kitchen</h1>
      <p>Benguet highland produce, priced daily. Trucks run ${esc(days)}; order by the day before.</p></div>
    <div class="hero-stats">
      <div><span>${peso(wallet.balance)}</span>wallet credit</div>
      <div><span>${orders.length}</span>orders</div>
      <div class="${lateCount ? 'warn' : ''}"><span>${lateCount}</span>late, need a decision</div>
    </div>
  </section>
  <div class="shop">
    <section class="products">${state.crops.map(product).join('')}</section>
    <aside class="panel cart">
      <h2>Your order <small>${state.orderLines.length ? `${state.orderLines.length} item${state.orderLines.length > 1 ? 's' : ''} · ${kg(cartKg)}` : ''}</small></h2>
      <form data-form="order">
      ${state.orderLines.length ? `<ul class="cart-lines">${state.orderLines.map((l, i) => {
        const c = state.crops.find((x) => x.id === Number(l.cropId));
        const p = priceOf(Number(l.cropId), l.grade);
        return `<li><img src="${cropImg(c?.name || '')}" alt="" onerror="this.style.visibility='hidden'">
          <div class="cl-name"><strong>${esc(c?.name)}</strong> <span class="muted">Grade ${esc(l.grade)}${p ? ` · ${peso(p.buyer)}/kg` : ''}</span></div>
          <label class="qty small"><input type="number" min="1" data-line="${i}" data-field="qtyKg" value="${esc(l.qtyKg)}" aria-label="Quantity in kg"><span>kg</span></label>
          <button type="button" class="link" data-act="del-line" data-id="${i}" aria-label="Remove ${esc(c?.name)}">✕</button></li>`;
      }).join('')}</ul>
        <div class="cart-opts">
          <label>Delivery<select name="kind"><option value="ondemand">Next truck</option><option value="preorder">Pick a date</option></select></label>
          <label>Date (if picked)<input type="date" name="needDate" min="${state.today}"></label>
        </div>
        ${q ? `<div class="cart-quote">
          <div class="row"><span>Delivery</span><strong>${esc(q.needDate)}</strong></div>
          ${q.lines.map((l) => `<div class="row"><span>${esc(state.crops.find((c) => c.id === Number(l.cropId))?.name)} ${esc(l.grade)} · ${kg(l.assigned)}${l.unfilled > 0 ? ` <em class="short">${kg(l.unfilled)} short</em>` : ''}</span><span>${peso(l.total)}</span></div>`).join('')}
          ${q.creditApplied > 0 ? `<div class="row"><span>Wallet credit</span><span>−${peso(q.creditApplied)}</span></div>` : ''}
          <div class="row total"><span>To pay</span><strong>${peso(q.toPay)}</strong></div>
          <details><summary>Price breakdown and farms</summary>
            ${q.lines.map((l) => `<p><strong>${esc(state.crops.find((c) => c.id === Number(l.cropId))?.name)} ${esc(l.grade)}</strong>: farmer ${peso(l.unit.farmer)} + transport ${peso(l.unit.transport)} + fee ${peso(l.unit.commission)} = ${peso(l.unit.buyer)}/kg<br>
              ${l.allocations.map((a) => `${esc(a.supplierName)} ${kg(a.qty)} <span class="muted">(${esc(a.tier)}, ${Math.round(a.distanceKm)} km)</span>`).join('<br>') || '<span class="muted">no farm available</span>'}</p>`).join('')}
          </details>
          <p class="muted fine">Held in escrow until you confirm delivery.</p>
        </div>` : ''}
        <div class="cart-actions">
          ${q ? '' : '<button type="submit">Check price and availability</button>'}
          ${q && !(state.payments.paypal.enabled && q.toPay > 0) ? `<button type="button" data-act="place-order">${q.toPay > 0 ? `Pay ${peso(q.toPay)} (simulated)` : 'Place order (paid from credit)'}</button>` : ''}
          ${q && state.payments.paypal.enabled && q.toPay > 0 ? `<div class="muted fine">Pay with PayPal ${state.payments.paypal.mode === 'sandbox' ? '<span class="status">sandbox: test money only</span>' : ''}</div><div id="paypal-buttons"></div>` : ''}
        </div>`
      : '<p class="empty">Nothing yet. Pick a grade, set the kilos and press <strong>Add</strong> on any product.</p>'}
      </form>
    </aside>
  </div>
  <section class="panel"><h2>My deliveries</h2>
    <table><thead>${assignmentHead}</thead><tbody>
    ${orders.flatMap((o) => o.lines.flatMap((l) => l.assignments)).map((a) => {
    let actions = '';
    if (a.status === 'delivered') actions = `<form class="inline" data-form="confirm" data-id="${a.id}"><input type="number" step="0.01" name="acceptedKg" value="${Math.min(a.delivered_kg, a.qty_kg)}" style="width:80px"><button class="small">Confirm kg accepted</button></form>`;
    else if (a.days_late > 0 && ['assigned', 'picked_up'].includes(a.status) && a.late_decision !== 'wait') {
      actions = `<button class="small secondary" data-act="decision" data-decision="wait" data-id="${a.id}">Accept new date (${pct(a.price_cut)} off)</button>
        <button class="small" data-act="decision" data-decision="resource" data-id="${a.id}">Re-source</button>`;
    }
    return assignmentRow(a, actions);
  }).join('') || '<tr><td colspan="10" class="muted">No orders yet.</td></tr>'}
    </tbody></table>
  </section>
  ${state.config.release2 ? `<div class="grid2">
    <section class="panel"><h2>Haggle with a supplier <small>Release 2</small></h2>
      <form class="inline" data-form="haggle-start">
        <label>Listing<select name="listingId">${listings.map((l) => `<option value="${l.id}">#${l.id} ${esc(l.crop)} ${esc(l.grade)} · ${esc(l.supplier)} · ask ${peso(l.ask_price)} · ${kg(l.qty_left)}</option>`).join('')}</select></label>
        <label>Qty (kg)<input type="number" name="qtyKg" min="1" required></label>
        <label>Date<input type="date" name="needDate" min="${state.today}"></label>
        <label>Your offer ₱/kg<input type="number" step="0.01" name="price" required></label>
        <label>Your highest price (hidden)<input type="number" step="0.01" name="buyerCeiling"></label>
        <button>Make offer</button>
      </form>
      <p class="muted">Offers can't go below ${pct(state.config.haggleFloorPctOfRef)} of the reference price. Transport and the ${pct(state.config.commissionRate)} fee are added to the agreed price.</p>
    </section>
    <section class="panel"><h2>My haggles</h2>${haggleTable(haggles, 'buyer')}</section>
  </div>` : ''}
  <div class="grid2">
    <section class="panel"><h2>Today's prices</h2>${priceTable(prices)}</section>
    ${notificationsPanel(notes)}
  </div>`;
}

// ------------------------------------------------------------------ Driver app
async function driverView() {
  const id = state.userId;
  const [trips, assignments, notes] = await Promise.all([
    api(`/api/trips?driverId=${id}&from=${state.today}`), api(`/api/assignments?driverId=${id}`), api(`/api/notifications/${id}`),
  ]);
  const me = state.users.find((u) => u.id === id);
  const active = assignments.filter((a) => ['assigned', 'picked_up', 'delivered'].includes(a.status));
  const done = assignments.filter((a) => !['assigned', 'picked_up', 'delivered'].includes(a.status));
  const row = (a) => {
    let actions = '';
    if (a.status === 'assigned') actions = `<form class="inline" data-form="pickup" data-id="${a.id}"><input type="number" step="0.01" name="pickedKg" value="${a.qty_kg}" style="width:80px"><input type="file" name="photo" accept="image/*" capture="environment" style="width:170px"><button class="small">Picked up (weighed)</button></form>`;
    if (a.status === 'picked_up') actions = `<form class="inline" data-form="deliver" data-id="${a.id}"><input type="number" step="0.01" name="deliveredKg" value="${a.picked_kg ?? a.qty_kg}" style="width:80px"><input type="file" name="photo" accept="image/*" capture="environment" style="width:170px"><button class="small">Delivered</button></form>`;
    return assignmentRow(a, actions);
  };
  return `
  <div class="grid2">
    <section class="panel"><h2>My trips</h2>
      <table><thead><tr><th>Date</th><th>Type</th><th>Route</th><th class="num">Load</th></tr></thead><tbody>
      ${trips.map((t) => `<tr><td>${esc(t.date)}</td><td>${badge(t.kind)}</td><td>${esc(t.from_area)} → ${esc(t.to_area)}</td>
        <td class="num">${kg(t.load_kg)} / ${kg(t.capacity_kg)}<div class="bar"><span style="width:${Math.min(100, (t.load_kg / t.capacity_kg) * 100)}%"></span></div></td></tr>`).join('') || '<tr><td colspan="4" class="muted">No upcoming trips.</td></tr>'}
      </tbody></table>
    </section>
    ${state.config.release2 ? `<section class="panel"><h2>Post a backload (pasabuy) trip <small>Release 2</small></h2>
      <form class="inline" data-form="trip">
        <label>From<input name="fromArea" value="Benguet" required></label>
        <label>To<input name="toArea" value="Metro Manila" required></label>
        <label>Date<input type="date" name="date" min="${state.today}" value="${state.today}" required></label>
        <label>Space (kg)<input type="number" name="capacityKg" min="1" value="500" required></label>
        <button>Post trip</button>
      </form>
      <p class="muted">${me?.business_type === 'contracted' ? 'You are a contracted byahero: fixed trips are scheduled for you automatically.' : 'Orders without transport on that date are added to your trip. You earn the transport fee per kg.'}</p>
    </section>` : ''}
  </div>
  <section class="panel"><h2>Pickups and drop-offs <small>weigh and photograph at the hub</small></h2>
    <table><thead>${assignmentHead}</thead><tbody>${active.map(row).join('') || '<tr><td colspan="10" class="muted">Nothing to carry right now.</td></tr>'}</tbody></table>
  </section>
  <div class="grid2">
    <section class="panel"><h2>Completed</h2><table><thead>${assignmentHead}</thead><tbody>${done.map(row).join('') || '<tr><td colspan="10" class="muted">None yet.</td></tr>'}</tbody></table></section>
    ${notificationsPanel(notes)}
  </div>`;
}

// ------------------------------------------------------------------ Admin console
const eventClass = (t) => (t === 'SALE' || t === 'PAYMENT.CAPTURE.COMPLETED' ? 'confirmed'
  : /REFUND|REVERS|DENIED|DISPUTE/.test(t) ? 'failed' : '');

function salesPanel(feed, notes) {
  const pp = feed.paypal;
  const status = !pp.enabled ? '<span class="status">PayPal off: payments are simulated</span>'
    : pp.webhookConfigured ? `<span class="status confirmed">webhooks on (${esc(pp.mode)})</span>`
      : `<span class="status replaced">webhooks off: local mode (${esc(pp.mode)})</span>`;
  return `<section class="panel"><h2>PayPal sales and events ${status}</h2>
    <div class="actions" style="margin-bottom:8px">
      <button class="small secondary" data-act="refresh">Refresh</button>
      ${pp.enabled ? '<button class="small secondary" data-act="fetch-events" title="Pull recent events from PayPal; works without a public URL">Fetch events from PayPal</button>' : ''}
    </div>
    <table><thead><tr><th>Received</th><th>Event</th><th class="num">Amount</th><th>Order</th><th>Buyer</th><th>Details</th><th>Via</th></tr></thead><tbody>
    ${feed.events.map((e) => `<tr><td>${esc(new Date(e.received_at).toLocaleString('en-PH'))}</td><td><span class="status ${eventClass(e.event_type)}">${esc(e.event_type)}</span></td>
      <td class="num">${e.amount != null ? `${esc(e.currency || '')} ${Number(e.amount).toLocaleString('en-PH', { minimumFractionDigits: 2 })}` : ''}</td>
      <td>${e.order_id ? `#${e.order_id}` : ''}</td><td>${esc(e.buyer || '')}</td>
      <td class="muted">${esc(e.summary || '')}<div>${esc(e.resource_id || '')}</div></td><td>${esc(e.source)}</td></tr>`).join('')
      || '<tr><td colspan="7" class="muted">No PayPal sales yet.</td></tr>'}
    </tbody></table>
    ${notes.length ? `<h2 style="margin-top:14px">Admin notifications</h2>${notes.slice(0, 8).map((n) => `<div class="notif"><span class="d">${esc(n.date)}</span>${esc(n.text)}</div>`).join('')}` : ''}
  </section>`;
}

// Pop-up for admins when a new sale or PayPal event arrives (checks every 15 s).
let lastEventId;
setInterval(async () => {
  if (state.role !== 'admin' || document.hidden) return;
  try {
    const { events } = await api('/api/admin/payment-events');
    const newest = events[0]?.id;
    if (lastEventId !== undefined && newest && newest !== lastEventId) {
      const e = events[0];
      toast(`New PayPal ${e.event_type === 'SALE' ? 'sale' : e.event_type}: ${e.currency || ''} ${e.amount ?? ''}${e.order_id ? ` · order #${e.order_id}` : ''}`);
      if (!document.querySelector('#app input:focus, #app select:focus')) render();
    }
    lastEventId = newest ?? null;
  } catch { /* server restarting */ }
}, 15000);

async function adminView() {
  const [m, prices, suppliers, assignments, ledger, trips, feed, notes] = await Promise.all([
    api('/api/admin/metrics'), api('/api/prices'), api('/api/admin/suppliers'), api('/api/assignments'),
    api('/api/admin/ledger'), api(`/api/trips?from=${state.today}`), api('/api/admin/payment-events'), api(`/api/notifications/${state.userId}`),
  ]);
  lastEventId = feed.events[0]?.id ?? null;
  const cfg = state.config;
  const kpi = (label, value, sub = '', cls = '') => `<div class="card ${cls}"><div class="label">${label}</div><div class="value">${value}</div><div class="sub">${sub}</div></div>`;
  const open = assignments.filter((a) => ['assigned', 'picked_up', 'delivered'].includes(a.status));
  return `
  <div class="cards">
    ${kpi('On-time delivery', pct(m.onTimeRate), `go/no-go target ${pct(m.goNoGo.onTime.target)}`, m.goNoGo.onTime.pass ? 'pass' : 'fail')}
    ${kpi('Repeat buyers', pct(m.repeatBuyerRate), `go/no-go target ${pct(m.goNoGo.repeatBuyers.target)}`, m.goNoGo.repeatBuyers.pass ? 'pass' : 'fail')}
    ${kpi('Orders', m.orders, `avg ${peso(m.avgOrderValue)}`)}
    ${kpi('GMV (net of refunds)', peso(m.gmv))}
    ${kpi('Commission', peso(m.commission), `contribution ${peso(m.contribution)} after fees and reserve`)}
    ${kpi('Penalty reserve', peso(m.reserveBalance), `credits paid ${peso(m.penaltyCredits)} · gaps ${peso(m.priceGapsCovered)}`)}
    ${kpi('Escrow held', peso(m.escrowBalance))}
    ${kpi('Farmer payouts', peso(m.farmerPayouts))}
    ${kpi('Open / late', `${m.openAssignments} / ${m.lateAssignments}`, `${m.noTransport} without transport`)}
  </div>
  ${salesPanel(feed, notes)}
  <section class="panel"><h2>Jobs</h2>
    <div class="actions">
      <button class="secondary" data-act="run-pricing">Run daily pricing</button>
      <button class="secondary" data-act="run-late">Run late-order check</button>
      <button data-act="advance">Advance to next day</button>
      <button class="danger" data-act="reset">Reset demo data</button>
    </div>
  </section>
  <section class="panel"><h2>Universal pricing <small>P_ref = ${cfg.pricingWeights.market}·P_market + ${cfg.pricingWeights.platform}·P_platform + ${cfg.pricingWeights.ask}·P_ask, ±${pct(cfg.maxImbalanceAdj)} for imbalance</small></h2>
    ${priceTable(prices, { admin: true })}
    <p class="muted">P_market is a simulated DA price feed (placeholder data). Missing components are left out and the other weights re-normalised.</p>
  </section>
  <section class="panel"><h2>Open assignments</h2>
    <table><thead>${assignmentHead}</thead><tbody>
    ${open.map((a) => assignmentRow(a, !a.driver && a.status === 'assigned' && trips.length
    ? `<form class="inline" data-form="set-trip" data-id="${a.id}"><select name="tripId">${trips.map((t) => `<option value="${t.id}">${esc(t.date)} ${esc(t.driver)} (${kg(t.capacity_kg - t.load_kg)} free)</option>`).join('')}</select><button class="small secondary">Assign trip</button></form>` : '')).join('')
    || '<tr><td colspan="10" class="muted">None.</td></tr>'}
    </tbody></table>
  </section>
  <div class="grid2">
    <section class="panel"><h2>Supplier ratings <small>on-time 50% · qty 25% · quality 25%, 90 days</small></h2>
      <table><thead><tr><th>Supplier</th><th>Tier</th><th class="num">Score</th><th class="num">Jobs</th><th class="num">Net /kg</th><th class="num">Earned</th></tr></thead><tbody>
      ${suppliers.map((s) => `<tr><td>${esc(s.name)}<div class="muted">${esc(s.coop || 'independent')}</div></td><td>${badge(s.rating.tier)}</td>
        <td class="num">${s.rating.score == null ? '—' : pct(s.rating.score)}</td><td class="num">${s.rating.jobs}</td><td class="num">${peso(s.avgNetPerKg)}</td><td class="num">${peso(s.earned)}</td></tr>`).join('')}
      </tbody></table>
    </section>
    <section class="panel"><h2>Settings</h2>
      <form class="inline" data-form="settings">
        <label>Commission rate<input type="number" step="0.01" name="commissionRate" value="${cfg.commissionRate}"></label>
        <label>Transport ₱/kg<input type="number" step="0.5" name="transportPerKg" value="${cfg.transportPerKg}"></label>
        <label>Late cut per day<input type="number" step="0.01" name="lateCutPerDay" value="${cfg.lateCutPerDay}"></label>
        <label>Late cut cap<input type="number" step="0.01" name="lateCutCap" value="${cfg.lateCutCap}"></label>
        <label>Release 2 features<select name="release2"><option value="true" ${cfg.release2 ? 'selected' : ''}>On</option><option value="false" ${!cfg.release2 ? 'selected' : ''}>Off</option></select></label>
        <button>Save</button>
      </form>
      <p class="muted">Changes apply to new orders. Locked prices on existing orders do not change.</p>
      <p>Buyer payments: ${state.payments.paypal.enabled ? `<span class="status confirmed">PayPal ${esc(state.payments.paypal.mode)}</span>` : '<span class="status">simulated</span> <span class="muted">set Paypal_Client_ID and PaypalSecretKey and restart to use PayPal sandbox</span>'}</p>
      <h2 style="margin-top:16px">SMS simulator <small>fallback for farmers</small></h2>
      <form class="sms" data-form="sms">
        <div class="inline" style="display:flex;gap:8px;flex-wrap:wrap"><label>From<input name="from" value="09170000001"></label>
        <label style="flex:1">Message<input name="text" value="PRICE cabbage A" style="width:100%"></label><button>Send</button></div>
        <pre id="smsReply">Try: PRICE carrots · LIST cabbage A 300 32 · PICKUPS · HELP</pre>
      </form>
    </section>
  </div>
  <section class="panel"><h2>Ledger <small>every peso moves between two accounts</small></h2>
    <table><thead><tr><th>Date</th><th>Kind</th><th>From</th><th>To</th><th class="num">Amount</th><th>Order</th><th>Memo</th></tr></thead><tbody>
    ${ledger.slice(0, 60).map((t) => `<tr><td>${esc(t.date)}</td><td>${esc(t.kind)}</td><td>${esc(t.from_acct)}</td><td>${esc(t.to_acct)}</td><td class="num">${peso(t.amount)}</td><td>${t.order_id ?? ''}</td><td class="muted">${esc(t.memo || '')}</td></tr>`).join('')}
    </tbody></table>
  </section>`;
}

// ------------------------------------------------------------------ events
document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.dataset.line != null) {
    state.orderLines[Number(el.dataset.line)][el.dataset.field] = el.value;
    state.quote = null;
    if (el.closest('.cart')) render();
  }
  if (el.dataset.cardqty != null) state.cardQty[el.dataset.cardqty] = el.value;
});

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const id = Number(b.dataset.id);
  const uid = state.userId;
  switch (b.dataset.act) {
    case 'withdraw': return act(() => api(`/api/listings/${id}`, { method: 'DELETE', body: { supplierId: uid } }), 'Listing withdrawn');
    case 'add-line': state.orderLines.push({ cropId: state.crops[0].id, grade: 'A', qtyKg: 100 }); state.quote = null; return render();
    case 'card-grade': state.cardGrade[id] = b.dataset.grade; return render();
    case 'add-cart': {
      const grade = state.cardGrade[id] || 'A';
      const qty = Number(b.closest('.product').querySelector('[data-cardqty]').value);
      if (!(qty > 0)) return toast('Enter how many kg', true);
      const line = state.orderLines.find((l) => Number(l.cropId) === id && l.grade === grade);
      if (line) line.qtyKg = Number(line.qtyKg) + qty; else state.orderLines.push({ cropId: id, grade, qtyKg: qty });
      state.quote = null;
      toast(`Added ${kg(qty)} ${state.crops.find((c) => c.id === id)?.name} (grade ${grade})`);
      return render();
    }
    case 'del-line': state.orderLines.splice(id, 1); state.quote = null; return render();
    case 'place-order': {
      const f = $('form[data-form="order"]');
      const d = formData(f);
      return act(async () => {
        const o = await api('/api/orders', { body: { buyerId: uid, kind: d.kind, needDate: d.needDate || null, lines: state.orderLines } });
        state.quote = null;
        return o;
      }, (o) => `Order #${o.id} placed for ${o.need_date}`);
    }
    case 'decision': return act(() => api(`/api/assignments/${id}/decision`, { body: { buyerId: uid, decision: b.dataset.decision } }),
      (r) => (r.replacedBy ? (r.replacedBy.length ? `Re-sourced from ${r.replacedBy.length} supplier(s)` : `No replacement found: refund and ₱${r.credit} credit`) : 'New date accepted'));
    case 'haggle-accept': return act(() => api(`/api/haggles/${id}/accept`, { body: { userId: uid } }), 'Deal agreed: order placed');
    case 'haggle-halfway': return act(() => api(`/api/haggles/${id}/halfway`, { body: { userId: uid } }), 'Met halfway: order placed');
    case 'haggle-cancel': return act(() => api(`/api/haggles/${id}/cancel`, { body: { userId: uid } }), 'Haggle cancelled');
    case 'run-pricing': return act(() => api('/api/admin/run-pricing', { body: {} }), (r) => `Priced ${r.length} crop grades`);
    case 'run-late': return act(() => api('/api/admin/run-late-check', { body: {} }), (r) => `${r.flagged} flagged late, ${r.autoResourced} re-sourced`);
    case 'advance': return $('#advanceDay').click();
    case 'refresh': return render();
    case 'logout':
      await fetch('/auth/logout', { method: 'POST' });
      state.me = null; state.quote = null; state.orderLines = [];
      return render();
    case 'fetch-events': return act(() => api('/api/admin/paypal/fetch-events', { body: {} }), (r) => `PayPal returned ${r.fetched} event(s); ${r.added} new`);
    case 'reset':
      if (!confirm('Delete all demo data and reseed?')) return;
      state.orderLines = []; state.quote = null;
      return act(() => api('/api/admin/reset', { body: {} }), 'Demo data reset');
  }
});

document.addEventListener('submit', async (e) => {
  const f = e.target;
  const kind = f.dataset.form;
  if (!kind) return;
  e.preventDefault();
  const d = formData(f);
  const id = Number(f.dataset.id);
  const uid = state.userId;
  switch (kind) {
    case 'listing': return act(() => api('/api/listings', { body: { ...d, supplierId: uid } }), (l) => `Listed #${l.id}`);
    case 'delay': return act(() => api(`/api/assignments/${id}/delay`, { body: { supplierId: uid, days: Number(d.days) } }), 'Delay reported; buyer notified');
    case 'order':
      return act(async () => {
        state.quote = await api('/api/orders/quote', { body: { buyerId: uid, kind: d.kind, needDate: d.needDate || null, lines: state.orderLines } });
      });
    case 'confirm': return act(() => api(`/api/assignments/${id}/confirm`, { body: { acceptedKg: Number(d.acceptedKg) } }),
      (r) => `Confirmed. ${r.settlement.refund > 0 ? `${peso(r.settlement.refund)} back to your wallet.` : ''}`);
    case 'pickup': return act(async () => api(`/api/assignments/${id}/pickup`, { body: { pickedKg: Number(d.pickedKg), photo: await readPhoto(f.elements.photo) } }), 'Pickup recorded');
    case 'deliver': return act(async () => api(`/api/assignments/${id}/deliver`, { body: { deliveredKg: Number(d.deliveredKg), photo: await readPhoto(f.elements.photo) } }), 'Delivery recorded; buyer asked to confirm');
    case 'trip': return act(() => api('/api/trips', { body: { ...d, driverId: uid } }), (t) => `Trip posted; ${kg(t.load_kg)} loaded`);
    case 'set-trip': return act(() => api(`/api/assignments/${id}/trip`, { body: { tripId: Number(d.tripId) } }), 'Trip assigned');
    case 'haggle-start': return act(() => api('/api/haggles', { body: { ...d, buyerId: uid } }), (h) => (h.status === 'agreed' ? `Accepted at once: order #${h.order_id}` : `Offer sent (haggle #${h.id})`));
    case 'haggle-offer': return act(() => api(`/api/haggles/${id}/offer`, { body: { userId: uid, price: Number(d.price) } }), (h) => (h.status === 'agreed' ? 'Deal agreed: order placed' : 'Counter-offer sent'));
    case 'market-price': return act(() => api('/api/admin/market-price', { body: d }), 'Market price set; reference prices recomputed');
    case 'settings': {
      const body = {};
      for (const k of ['commissionRate', 'transportPerKg', 'lateCutPerDay', 'lateCutCap']) body[k] = Number(d[k]);
      body.release2 = d.release2 === 'true';
      return act(() => api('/api/admin/settings', { body }), 'Settings saved');
    }
    case 'onboard':
      return act(async () => {
        const u = await api('/api/me/onboard', { body: d });
        state.me = null;
        state.role = u.role;
        localStorage.setItem('role', u.role);
        return u;
      }, (u) => `Welcome! Your ${u.role} account is ready.`);
    case 'sms': {
      try {
        const r = await api('/api/sms', { body: d });
        $('#smsReply').textContent = r.reply;
      } catch (err) { toast(err.message, true); }
    }
  }
});

// A failed Google sign-in comes back as /?auth_error=...
{
  const q = new URLSearchParams(location.search);
  if (q.get('auth_error')) {
    state.authError = q.get('auth_error');
    history.replaceState(null, '', '/');
  }
}

render().catch((e) => { $('#app').innerHTML = `<div class="panel">Could not load: ${esc(e.message)}</div>`; });
