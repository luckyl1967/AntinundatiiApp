import { FIREBASE_CONFIG, ZONE_COUNT } from './firebase-config.js';

const DEMO = !FIREBASE_CONFIG.apiKey;
const SDK = 'https://www.gstatic.com/firebasejs/10.12.2/';
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = { nodes: {}, config: {}, gateway: null, events: {}, cmdResult: {} };
let backend;
let prevWet = new Set();
let lastResultTs = Date.now();

/* ====================== BACKEND: FIREBASE ====================== */
async function firebaseBackend() {
  const [{ initializeApp }, A, D] = await Promise.all([
    import(SDK + 'firebase-app.js'), import(SDK + 'firebase-auth.js'), import(SDK + 'firebase-database.js'),
  ]);
  const app = initializeApp(FIREBASE_CONFIG);
  const auth = A.getAuth(app);
  const db = D.getDatabase(app);
  let unsubs = [];
  const sub = (path, key, q) => unsubs.push(D.onValue(q || D.ref(db, path), (s) => { state[key] = s.val() || (key === 'gateway' ? null : {}); render(); }));
  return {
    onAuth(cb) {
      A.onAuthStateChanged(auth, (u) => {
        unsubs.forEach((f) => f()); unsubs = [];
        if (u) {
          sub('nodes', 'nodes'); sub('config', 'config'); sub('gateway', 'gateway'); sub('cmd_result', 'cmdResult');
          sub('events', 'events', D.query(D.ref(db, 'events'), D.orderByChild('ts'), D.limitToLast(60)));
        }
        cb(!!u);
      });
    },
    login: (e, p) => A.signInWithEmailAndPassword(auth, e, p),
    logout: () => A.signOut(auth),
    // dupa orice schimbare de configurare, anuntam gateway-ul instant prin stream (/cmd/cfg)
    set: async (path, v) => { await D.set(D.ref(db, path), v); if (/^config\/(sensors|valves)\//.test(path)) await D.set(D.ref(db, 'cmd/cfg'), { action: 'reload', ts: D.serverTimestamp() }); },
    remove: async (path) => { await D.remove(D.ref(db, path)); if (/^config\/(sensors|valves)\//.test(path)) await D.set(D.ref(db, 'cmd/cfg'), { action: 'reload', ts: D.serverTimestamp() }); },
    cmd: (zone, action, force = false) => D.set(D.ref(db, 'cmd/' + zone), { action, force, ts: D.serverTimestamp() }),
  };
}

/* ====================== BACKEND: DEMO ====================== */
function demoBackend() {
  const now = Date.now();
  const S = (loc, zone, bat, ago, extra = {}) => ({ role: 'sensor', loc, zone, water: 0, water_mV: 12, bat_mV: bat, bat_pct: pct(bat), rssi: -58 - zone * 4, interval: 120, threshold: 1500, configured: true, cfg_sync: true, ts: now - ago * 1000, ...extra });
  state.nodes = {
    '3485189A1C20': S('Baie mică', 1, 2980, 40),
    '3485189A2F44': S('Baie mare', 2, 2710, 75),
    '3485189A33B8': S('Bucătărie', 3, 2310, 18),
    '3485189A41D0': S('Centrală termică', 0, 2890, 101),
    'F412FA0C1188': { role: 'valve', loc: 'EV1 Baie mică', zone: 1, state: 'open', rssi: -52, configured: true, cfg_sync: true, ts: now - 12000 },
    'F412FA0C22A0': { role: 'valve', loc: 'EV2 Bucătărie', zone: 3, state: 'open', rssi: -61, configured: true, cfg_sync: true, ts: now - 22000 },
    'F412FA0C3390': { role: 'valve', loc: 'Robinet general', zone: 0, state: 'open', rssi: -66, configured: true, cfg_sync: true, ts: now - 8000 },
  };
  state.config = {
    zones: { 1: 'Baie mică', 2: 'Baie mare', 3: 'Bucătărie', 4: 'Spălătorie' },
    sensors: {}, valves: {},
  };
  for (const [m, n] of Object.entries(state.nodes)) {
    const target = n.role === 'sensor' ? 'sensors' : 'valves';
    state.config[target][m] = n.role === 'sensor' ? { loc: n.loc, zone: n.zone, threshold: 1500, interval: 120 } : { loc: n.loc, zone: n.zone };
  }
  state.gateway = { ts: now - 20000, ip: '192.168.1.40', channel: 6, wifi_rssi: -48, nodes: 7, stream: true };
  let evId = 0;
  const ev = (o) => { state.events['e' + (++evId)] = { ts: Date.now(), ...o }; };
  ev({ type: 'valve_opened', loc: 'EV1 Baie mică', zone: 1, ts: now - 86400000 });
  ev({ type: 'lowbat', loc: 'Bucătărie', zone: 3, bat_pct: 18, ts: now - 3600000 });

  const valvesOfZone = (z) => Object.entries(state.nodes).filter(([, n]) => n.role === 'valve' && (z === 0 || n.zone === z));
  const moveValves = (z, target) => {
    for (const [, v] of valvesOfZone(z)) {
      if (v.state === target) continue;
      v.state = 'moving';
      setTimeout(() => { v.state = target; v.ts = Date.now(); ev({ type: target === 'closed' ? 'valve_closed' : 'valve_opened', loc: v.loc, zone: v.zone }); render(); }, 2500);
    }
  };
  const zoneWet = (z) => Object.values(state.nodes).some((n) => n.role === 'sensor' && n.water && (z === 0 || n.zone === 0 || n.zone === z));

  // heartbeats simulati
  setInterval(() => {
    const t = Date.now();
    for (const n of Object.values(state.nodes)) if (t - n.ts > (n.role === 'sensor' ? (n.water ? 30000 : 120000) : 30000)) n.ts = t;
    state.gateway.ts = t; render();
  }, 5000);

  return {
    onAuth(cb) { cb(true); },
    login: async () => {}, logout: async () => location.reload(),
    async set(path, v) {
      const [root, kind, key] = path.split('/');
      if (root === 'config' && kind === 'zones') { state.config.zones[key] = v; }
      else if (root === 'config') {
        state.config[kind][key] = v;
        const n = state.nodes[key];
        if (n) { n.configured = true; n.cfg_sync = false; setTimeout(() => { Object.assign(n, v, { cfg_sync: true, ts: Date.now() }); render(); }, 4000); }
      }
      render();
    },
    async remove(path) {
      const [, kind, key] = path.split('/');
      if (kind) delete state.config[kind]?.[key];
      if (path.startsWith('nodes/')) delete state.nodes[path.slice(6)];
      render();
    },
    async cmd(zone, action, force = false) {
      let msg;
      const cnt = valvesOfZone(zone).length;
      if (!cnt) msg = 'Nicio valvă configurată în zonă';
      else if (action === 'open' && zoneWet(zone) && !force) msg = 'Refuzat: un senzor din zonă încă detectează apă';
      else { moveValves(zone, action === 'close' ? 'closed' : 'open'); msg = `Comandă de ${action === 'close' ? 'închidere' : 'deschidere'} trimisă la ${cnt} valvă/e`; }
      setTimeout(() => { state.cmdResult[zone] = { msg, ts: Date.now() }; render(); }, 700);
    },
    demo(what) {
      if (what === 'flood') {
        const n = state.nodes['3485189A1C20']; n.water = 1; n.water_mV = 2950; n.reason = 'water'; n.ts = Date.now();
        ev({ type: 'flood', loc: n.loc, zone: n.zone }); moveValves(n.zone, 'closed');
      } else if (what === 'dry') {
        for (const n of Object.values(state.nodes)) if (n.role === 'sensor' && n.water) { n.water = 0; n.water_mV = 10; ev({ type: 'dry', loc: n.loc, zone: n.zone }); }
      } else if (what === 'new') {
        state.nodes['3485189A5E7C'] = { role: 'sensor', loc: '', zone: 0, water: 0, water_mV: 8, bat_mV: 3120, bat_pct: 100, rssi: -63, interval: 120, threshold: 1500, configured: false, cfg_sync: false, ts: Date.now() };
      }
      render();
    },
  };
}

/* ====================== HELPERS ====================== */
function pct(mv) {
  const V = [3000, 2800, 2600, 2400, 2200, 2000], P = [100, 80, 50, 25, 10, 0];
  if (mv >= V[0]) return 100;
  for (let i = 1; i < V.length; i++) if (mv >= V[i]) return Math.round(P[i] + (mv - V[i]) * (P[i - 1] - P[i]) / (V[i - 1] - V[i]));
  return 0;
}
const zoneName = (z) => (Number(z) === 0 ? 'General (toate zonele)' : state.config?.zones?.[z] || `Zona ${z}`);
const zoneLabel = (z) => (Number(z) === 0 ? 'General' : `Z${z} · ${state.config?.zones?.[z] || 'fără nume'}`);
function ago(ts) {
  if (!ts) return '—';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `acum ${s} s`;
  if (s < 3600) return `acum ${Math.round(s / 60)} min`;
  if (s < 86400) return `acum ${Math.round(s / 3600)} h`;
  return new Date(ts).toLocaleString('ro-RO', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}
function isOffline(n) {
  if (!n.ts) return true;
  const limit = n.role === 'sensor' ? ((n.water ? 30 : (n.interval || 120)) * 2.5 + 30) * 1000 : 120000;
  return Date.now() - n.ts > limit;
}
const fmtMac = (m) => m.match(/.{2}/g).join(':');
const byteLen = (s) => new TextEncoder().encode(s).length;
const VSTATE = { open: 'Deschisă', closed: 'Închisă', moving: 'Se mișcă…', error: 'Eroare', unknown: 'Necunoscut' };
const EVTXT = { flood: 'Apă detectată', dry: 'Senzor uscat', lowbat: 'Baterie descărcată', valve_closed: 'Valvă închisă', valve_opened: 'Valvă deschisă' };

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 4200);
}

/* ====================== RENDER ====================== */
function render() {
  const entries = Object.entries(state.nodes || {});
  const sensors = entries.filter(([, n]) => n.role === 'sensor').sort((a, b) => (b[1].water - a[1].water) || (a[1].zone - b[1].zone) || String(a[1].loc).localeCompare(b[1].loc));
  const valves = entries.filter(([, n]) => n.role === 'valve').sort((a, b) => a[1].zone - b[1].zone);
  const gwOff = !state.gateway?.ts || Date.now() - state.gateway.ts > 180000;

  // gateway
  $('#gwStatus').innerHTML = `<span class="dot ${gwOff ? 'bad' : 'ok'}"></span>Gateway ${gwOff ? 'offline' : 'online'}${state.gateway?.channel ? ` · canal ${state.gateway.channel}` : ''}${!gwOff && state.gateway?.stream != null ? (state.gateway.stream ? ' · streaming' : ' · polling') : ''}`;

  // banner
  const wet = sensors.filter(([, n]) => n.water);
  const warns = [];
  if (gwOff) warns.push('Gateway-ul nu a mai raportat de peste 3 minute.');
  else if (state.gateway?.stream === false) warns.push('Gateway-ul nu are streaming activ: comenzile pot întârzia până la 3 s.');
  for (const [m, n] of sensors) {
    if (!n.configured) warns.push(`Senzor nou neconfigurat (${fmtMac(m)}).`);
    else if (isOffline(n)) warns.push(`${n.loc || fmtMac(m)}: senzorul nu mai raportează.`);
    if (n.bat_pct != null && n.bat_pct <= 20) warns.push(`${n.loc || fmtMac(m)}: baterie ${n.bat_pct}%, schimbă bateriile.`);
  }
  for (const [m, v] of valves) {
    if (isOffline(v)) warns.push(`${v.loc || fmtMac(m)}: valva nu mai răspunde.`);
    if (v.state === 'error') warns.push(`${v.loc || fmtMac(m)}: eroare valvă.`);
  }
  const b = $('#banner');
  if (wet.length) {
    b.className = 'banner alarm';
    b.innerHTML = `<strong>INUNDAȚIE: ${wet.map(([, n]) => esc(n.loc || 'senzor nou')).join(', ')}</strong>
      <span>${wet.map(([, n]) => n.no_valve ? `${esc(zoneName(n.zone))}: nicio valvă în zonă!` : `Valvele din ${esc(zoneName(n.zone))} au primit comanda de închidere.`).join(' ')}</span>`;
  } else if (warns.length) {
    b.className = 'banner warn';
    b.innerHTML = `<strong>Atenție</strong><ul>${warns.slice(0, 6).map((w) => `<li>${esc(w)}</li>`).join('')}</ul>`;
  } else {
    b.className = 'banner ok';
    b.innerHTML = `<strong>Totul în regulă</strong><span>${sensors.length} senzori uscați · ${valves.length} electrovalve</span>`;
  }

  // sensors
  $('#sensors').innerHTML = sensors.length ? sensors.map(([m, n]) => {
    const off = isOffline(n);
    const p = n.bat_pct ?? pct(n.bat_mV || 0);
    const cls = n.water ? 'wet' : !n.configured ? 'new' : off ? 'offline' : '';
    const pill = n.water ? '<span class="pill wet">APĂ</span>' : off ? '<span class="pill off">Offline</span>' : '<span class="pill dry">Uscat</span>';
    const sync = !n.configured ? '<div class="sync">Neconfigurat: setează locația și zona.</div>'
      : !n.cfg_sync ? '<div class="sync">Configurare trimisă, se aplică la următoarea trezire.</div>' : '';
    return `<article class="card ${cls}">
      <div class="card-head"><div><div class="card-title">${esc(n.loc || 'Senzor nou')}</div><div class="card-sub">${esc(zoneLabel(n.zone))}</div></div>${pill}</div>
      <div class="bat" title="${n.bat_mV || 0} mV"><span>Baterie</span><span class="bat-bar"><i class="${p <= 20 ? 'low' : p <= 40 ? 'mid' : ''}" style="width:${p}%"></i></span><b>${p}%</b></div>
      <div class="meta"><span>Sondă</span><b>${n.water_mV ?? '—'} mV / prag ${n.threshold ?? 1500}</b><span>Ultimul raport</span><b>${ago(n.ts)}</b><span>Semnal</span><b>${n.rssi ?? '—'} dBm</b><span>MAC</span><b>${fmtMac(m)}</b></div>
      ${sync}
      <div class="card-actions"><button class="btn sm" data-edit="sensor" data-mac="${m}" type="button">Configurează</button></div>
    </article>`;
  }).join('') : '<div class="empty">Niciun senzor încă. Alimentează un senzor: apare aici automat după primul raport.</div>';

  // valves
  $('#valves').innerHTML = valves.length ? valves.map(([m, v]) => {
    const st = isOffline(v) ? 'unknown' : v.state || 'unknown';
    const pc = { open: 'open', closed: 'closed', moving: 'moving', error: 'error' }[st] || 'off';
    return `<article class="card valve-row">
      <div><div class="card-title">${esc(v.loc || 'Valvă nouă')}</div><div class="card-sub">${esc(zoneLabel(v.zone))} · ${ago(v.ts)} · ${v.rssi ?? '—'} dBm</div></div>
      <span class="pill ${pc}">${VSTATE[st]}</span>
      <div class="card-actions">
        <button class="btn sm danger" data-cmd="close" data-zone="${v.zone}" type="button">${+v.zone === 0 ? 'Închide tot' : 'Închide zona'}</button>
        <button class="btn sm" data-cmd="open" data-zone="${v.zone}" type="button">${+v.zone === 0 ? 'Deschide tot' : 'Deschide zona'}</button>
        <button class="btn sm ghost" data-edit="valve" data-mac="${m}" type="button">Configurează</button>
      </div>
      ${!v.configured ? '<div class="sync" style="grid-column:1/-1">Neconfigurată: setează numele și zona.</div>' : !v.cfg_sync ? '<div class="sync" style="grid-column:1/-1">Configurare în curs de sincronizare…</div>' : ''}
    </article>`;
  }).join('') : '<div class="empty">Nicio electrovalvă detectată.</div>';

  // events
  const evs = Object.values(state.events || {}).sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 60);
  $('#events').innerHTML = evs.length ? evs.map((e) => `<li><span class="ev-ico ev-${esc(e.type)}"></span><span>${EVTXT[e.type] || esc(e.type)}: <b>${esc(e.loc || e.mac || '')}</b>${e.bat_pct != null && e.type === 'lowbat' ? ` (${e.bat_pct}%)` : ''}</span><time>${ago(e.ts)} · ${esc(zoneLabel(e.zone ?? 0))}</time></li>`).join('') : '<li class="muted">Niciun eveniment.</li>';

  // rezultate comenzi
  for (const r of Object.values(state.cmdResult || {})) if (r?.ts > lastResultTs) { lastResultTs = r.ts; toast(r.msg); }

  // alerta noua
  const nowWet = new Set(wet.map(([m]) => m));
  for (const m of nowWet) if (!prevWet.has(m)) alarm(state.nodes[m]);
  prevWet = nowWet;
}

function alarm(n) {
  try {
    const ctx = new AudioContext(); const o = ctx.createOscillator(); const g = ctx.createGain();
    o.type = 'square'; o.frequency.value = 880; g.gain.value = 0.08; o.connect(g).connect(ctx.destination);
    o.start(); o.stop(ctx.currentTime + 0.9);
  } catch {}
  navigator.vibrate?.([400, 150, 400, 150, 400]);
  if ('Notification' in window && Notification.permission === 'granted') {
    let sw = null; try { sw = navigator.serviceWorker; } catch {}
    if (!sw) { try { new Notification('INUNDAȚIE', { body: n.loc }); } catch {} return; }
    sw.ready.then((r) => r.showNotification('INUNDAȚIE', { body: `Apă detectată: ${n.loc || 'senzor'} (${zoneName(n.zone)})`, tag: 'flood', requireInteraction: true, icon: 'icon-192.png' }))
      .catch(() => new Notification('INUNDAȚIE', { body: n.loc }));
  }
}

/* ====================== DIALOGURI ====================== */
const dlg = $('#dlg'), form = $('#dlgForm');
const zoneOptions = (sel, allowGeneral = true) => {
  let h = allowGeneral ? `<option value="0" ${+sel === 0 ? 'selected' : ''}>0 · General (închide toate valvele)</option>` : '';
  for (let z = 1; z <= ZONE_COUNT; z++) h += `<option value="${z}" ${+sel === z ? 'selected' : ''}>${z} · ${esc(state.config?.zones?.[z] || 'fără nume')}</option>`;
  return h;
};

function openEdit(kind, mac) {
  const n = state.nodes[mac] || {};
  const c = state.config?.[kind === 'sensor' ? 'sensors' : 'valves']?.[mac] || {};
  const loc = c.loc ?? n.loc ?? '', zone = c.zone ?? n.zone ?? 0;
  form.innerHTML = `<h3>${kind === 'sensor' ? 'Configurare senzor' : 'Configurare electrovalvă'}</h3>
    <div class="card-sub">MAC ${fmtMac(mac)}</div>
    <label>${kind === 'sensor' ? 'Locație' : 'Nume'} <input name="loc" maxlength="23" required value="${esc(loc)}" placeholder="${kind === 'sensor' ? 'ex. Baie mică' : 'ex. EV1 Baie mică'}"><span class="hint">Max. 23 de caractere. Se scrie în memoria ESP-ului.</span></label>
    <label>Zonă <select name="zone">${zoneOptions(zone)}</select>
      <span class="hint">${kind === 'sensor' ? 'La apă se închid valvele din această zonă. Zona 0 închide toate valvele.' : 'Valva se închide când un senzor din această zonă (sau din zona 0) detectează apă.'}</span></label>
    ${kind === 'sensor' ? `<div class="row2">
      <label>Prag sondă (mV) <input name="threshold" type="number" min="200" max="3000" step="50" value="${c.threshold ?? n.threshold ?? 1500}"></label>
      <label>Interval (s) <input name="interval" type="number" min="30" max="3600" step="10" value="${c.interval ?? n.interval ?? 120}"></label></div>
      <span class="hint">Senzorul aplică setările la următoarea trezire (maxim un interval).</span>` : ''}
    <p class="err" id="dlgErr"></p>
    <div class="dlg-actions">
      <button class="btn ghost left" value="delete" type="button" data-act="delete">Șterge</button>
      <button class="btn" value="cancel" type="button" data-act="cancel">Renunță</button>
      <button class="btn primary" type="submit">Salvează</button>
    </div>`;
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(form); const locV = String(f.get('loc')).trim();
    if (!locV || byteLen(locV) > 23) { $('#dlgErr').textContent = 'Numele trebuie să aibă între 1 și 23 de octeți (diacriticele ocupă câte 2).'; return; }
    const v = { loc: locV, zone: +f.get('zone') };
    if (kind === 'sensor') {
      v.threshold = Math.min(3000, Math.max(200, +f.get('threshold') || 1500));
      v.interval = Math.min(3600, Math.max(30, +f.get('interval') || 120));
    }
    try { await backend.set(`config/${kind === 'sensor' ? 'sensors' : 'valves'}/${mac}`, v); dlg.close(); toast('Salvat. Gateway-ul trimite configurarea la dispozitiv.'); }
    catch (err) { $('#dlgErr').textContent = err.message; }
  };
  form.querySelector('[data-act=cancel]').onclick = () => dlg.close();
  form.querySelector('[data-act=delete]').onclick = async () => {
    await backend.remove(`config/${kind === 'sensor' ? 'sensors' : 'valves'}/${mac}`);
    await backend.remove(`nodes/${mac}`);
    dlg.close(); toast('Dispozitiv șters. Reapare dacă mai transmite.');
  };
  dlg.showModal();
}

function openZones() {
  let rows = '';
  for (let z = 1; z <= ZONE_COUNT; z++) rows += `<label>Zona ${z} <input name="z${z}" maxlength="30" value="${esc(state.config?.zones?.[z] || '')}" placeholder="ex. Baie mică"></label>`;
  form.innerHTML = `<h3>Denumire zone</h3><span class="hint">Zona 0 este rezervată: un senzor din zona 0 închide toate valvele.</span>${rows}
    <div class="dlg-actions"><button class="btn" type="button" data-act="cancel">Renunță</button><button class="btn primary" type="submit">Salvează</button></div>`;
  form.onsubmit = async (e) => {
    e.preventDefault(); const f = new FormData(form);
    for (let z = 1; z <= ZONE_COUNT; z++) {
      const v = String(f.get('z' + z)).trim();
      if (v !== (state.config?.zones?.[z] || '')) await (v ? backend.set(`config/zones/${z}`, v) : backend.remove(`config/zones/${z}`));
    }
    dlg.close(); toast('Zonele au fost salvate.');
  };
  form.querySelector('[data-act=cancel]').onclick = () => dlg.close();
  dlg.showModal();
}

function confirmForceOpen(zone) {
  form.innerHTML = `<h3>Deschizi apa în ${esc(zoneName(zone))}?</h3>
    <p>Un senzor din această zonă încă detectează apă. Deschide doar dacă ai verificat locul și ai oprit scurgerea.</p>
    <div class="dlg-actions"><button class="btn" type="button" data-act="cancel">Renunță</button><button class="btn danger" type="submit">Deschide oricum</button></div>`;
  form.onsubmit = (e) => { e.preventDefault(); backend.cmd(zone, 'open', true); dlg.close(); };
  form.querySelector('[data-act=cancel]').onclick = () => dlg.close();
  dlg.showModal();
}

/* ====================== EVENIMENTE UI ====================== */
document.addEventListener('click', (e) => {
  const t = e.target.closest('button'); if (!t) return;
  if (t.dataset.edit) openEdit(t.dataset.edit, t.dataset.mac);
  else if (t.dataset.cmd) {
    const z = +t.dataset.zone;
    const wet = Object.values(state.nodes).some((n) => n.role === 'sensor' && n.water && (z === 0 || n.zone === 0 || n.zone === z));
    if (t.dataset.cmd === 'open' && wet) confirmForceOpen(z);
    else { backend.cmd(z, t.dataset.cmd); toast('Comandă trimisă…'); }
  } else if (t.dataset.demo) backend.demo?.(t.dataset.demo);
});
$('#btnZones').onclick = openZones;
$('#btnLogout').onclick = () => backend.logout();
$('#btnNotif').onclick = async () => {
  if (!('Notification' in window)) return toast('Browserul nu suportă notificări.');
  const p = await Notification.requestPermission();
  toast(p === 'granted' ? 'Notificările sunt activate cât timp aplicația e deschisă.' : 'Notificările au fost refuzate.');
};
$('#loginForm').onsubmit = async (e) => {
  e.preventDefault(); const f = new FormData(e.target);
  try { await backend.login(f.get('email'), f.get('password')); $('#loginErr').textContent = ''; }
  catch { $('#loginErr').textContent = 'Email sau parolă greșite.'; }
};

/* ====================== START ====================== */
(async function start() {
  try { if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {}); } catch {}
  backend = DEMO ? demoBackend() : await firebaseBackend();
  $('#demoBadge').hidden = !DEMO; $('#demoTools').hidden = !DEMO;
  backend.onAuth((logged) => { $('#login').hidden = logged; $('#main').hidden = !logged; if (logged) render(); });
  setInterval(render, 15000);   // reimprospateaza "acum X min" / offline
})();
