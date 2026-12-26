import { FIREBASE_CONFIG, ZONE_COUNT } from './firebase-config.js';

const DEMO = !FIREBASE_CONFIG.apiKey;
const SDK = 'https://www.gstatic.com/firebasejs/10.12.2/';
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const KINDS = { sensor: 'sensors', valve: 'valves', repeater: 'repeaters' };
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
    set: async (path, v) => { await D.set(D.ref(db, path), v); if (/^config\/(sensors|valves|repeaters)\//.test(path)) await D.set(D.ref(db, 'cmd/cfg'), { action: 'reload', ts: D.serverTimestamp() }); },
    remove: async (path) => { await D.remove(D.ref(db, path)); if (/^config\/(sensors|valves|repeaters)\//.test(path)) await D.set(D.ref(db, 'cmd/cfg'), { action: 'reload', ts: D.serverTimestamp() }); },
    cmd: (zone, action, force = false) => D.set(D.ref(db, 'cmd/' + zone), { action, force, ts: D.serverTimestamp() }),
    resetStats: (mac) => D.set(D.ref(db, 'cmd/stats'), { action: 'reset', mac, ts: D.serverTimestamp() }),
    log: async (mac) => Object.values((await D.get(D.query(D.ref(db, 'valve_log/' + mac), D.orderByKey(), D.limitToLast(60)))).val() || {}),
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
    'F412FA0C1188': { role: 'valve', loc: 'EV1 Baie mică', zone: 1, state: 'open', fault: 'none', water_local: false, move_ms: 7200, rssi: -52, configured: true, cfg_sync: true, ts: now - 12000 },
    'F412FA0C22A0': { role: 'valve', loc: 'EV2 Bucătărie', zone: 3, state: 'open', fault: 'none', water_local: false, move_ms: 7200, rssi: -61, configured: true, cfg_sync: true, ts: now - 22000 },
    'F412FA0C3390': { role: 'valve', loc: 'Robinet general', zone: 0, state: 'open', fault: 'none', water_local: false, move_ms: 7200, rssi: -66, configured: true, cfg_sync: true, ts: now - 8000 },
  };
  state.nodes['3485189A7710'] = { role: 'repeater', loc: 'Repetitor hol', zone: 0, rssi: -64, clients: 2, relayed: 1284, configured: true, cfg_sync: true, ts: now - 9000 };
  for (const m of ['3485189A1C20', 'F412FA0C1188']) state.nodes[m].via = '3485189A7710';
  state.config = {
    zones: { 1: 'Baie mică', 2: 'Baie mare', 3: 'Bucătărie', 4: 'Spălătorie' },
    sensors: {}, valves: {}, repeaters: {},
  };
  for (const [m, n] of Object.entries(state.nodes)) {
    const target = KINDS[n.role];
    state.config[target][m] = n.role === 'sensor' ? { loc: n.loc, zone: n.zone, threshold: 1500, interval: 120 } : { loc: n.loc, zone: n.zone };
  }
  state.gateway = { ts: now - 20000, ip: '192.168.1.40', channel: 6, wifi_rssi: -48, nodes: 8, stream: true,
    alarm: false, maint_state: 'idle',
    maint_mday: 1, maint_hour: 2, maint_closed_s: 10, maint_msg: '' };
  // istoric simulat: EV1 si robinetul general sunt stabile, EV2 incetineste in timp
  const logs = {};
  const mean = (a) => Math.round(a.reduce((x, y) => x + y, 0) / a.length);
  const night = (back) => { const d = new Date(now); d.setDate(1); d.setMonth(d.getMonth() - back); d.setHours(2, 0, 20, 0); return d.getTime(); };
  for (const [m, slow] of [['F412FA0C1188', 0.02], ['F412FA0C22A0', 0.42], ['F412FA0C3390', 0.05]]) {
    const L = logs[m] = [];
    for (let i = 0; i < 14; i++) for (const dir of ['close', 'open']) {
      const ms = Math.round((dir === 'close' ? 3300 : 3150) * (1 + slow * Math.max(0, i - 4) / 9) + ((i * 37 + (dir === 'open' ? 19 : 0)) % 60));
      L.push({ dir, ms, ok: true, full: true, test: true, retries: slow > 0.3 && dir === 'open' && i === 12 ? 1 : 0, ts: night(13 - i) + (dir === 'open' ? 15000 : 0) });
    }
    const of = (d) => L.filter((x) => x.dir === d && !x.retries).map((x) => x.ms);
    const st = { total: L.length, bad: L.slice(-8).filter((x) => x.retries).length, need: 5, n_open: 5, n_close: 5, test_ok: true, test_ts: L[L.length - 1].ts };
    for (const d of ['open', 'close']) { const v = of(d); st['base_' + d] = mean(v.slice(0, 5)); st['avg_' + d] = mean(v.slice(-5)); st['last_' + d] = st['test_' + d] = v[v.length - 1]; }
    const w = Math.max(st.avg_open / st.base_open, st.avg_close / st.base_close) - 1;
    st.level = w >= 0.5 ? 2 : w >= 0.25 ? 1 : 0;
    Object.assign(state.nodes[m], { stats: st, move_ms: st.last_open });
  }
  state.gateway.maint_last = night(0); state.gateway.maint_next = night(-1);
  state.gateway.maint_msg = `Test trecut ${new Date(night(0)).toLocaleString('ro-RO', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(',', '')}: 3 valva/e`;
  let evId = 0;
  const ev = (o) => { state.events['e' + (++evId)] = { ts: Date.now(), ...o }; };
  ev({ type: 'valve_opened', loc: 'EV1 Baie mică', zone: 1, ts: now - 86400000 });
  ev({ type: 'lowbat', loc: 'Bucătărie', zone: 3, bat_pct: 18, ts: now - 3600000 });

  const valvesOfZone = (z) => Object.entries(state.nodes).filter(([, n]) => n.role === 'valve' && (z === 0 || n.zone === z));
  const moveValves = (z, target) => {
    for (const [, v] of valvesOfZone(z)) {
      if (v.state === target) continue;
      if (target === 'open' && v.water_local) continue;      // valva refuza singura
      v.state = 'moving';
      setTimeout(() => {
        v.state = target; v.fault = 'none'; v.ts = Date.now(); ev({ type: target === 'closed' ? 'valve_closed' : 'valve_opened', loc: v.loc, zone: v.zone });
        if (state.gateway.alarm && !zoneWet(0) && !localWet() && valvesOfZone(0).every(([, x]) => x.state === 'open')) state.gateway.alarm = false;
        render();
      }, 2500);
    }
  };
  // test simulat (timpi scurtati: 3 s inchidere, 4 s inchis, 3 s deschidere)
  const demoMaint = () => {
    const g = state.gateway;
    if (g.maint_state !== 'idle') { toast('Testul este deja în curs'); return; }
    if (zoneWet(0) || localWet()) { toast('Refuzat: alarmă de inundație activă'); return; }
    const vs = valvesOfZone(0).map(([, v]) => v).filter((v) => v.state === 'open');
    ev({ type: 'maint_start', loc: 'Valve', msg: `${vs.length} valvă/e se închid 10 s` });
    g.maint_state = 'closing'; vs.forEach((v) => (v.state = 'moving')); render();
    setTimeout(() => { g.maint_state = 'closed'; vs.forEach((v) => (v.state = 'closed')); render(); }, 3000);
    setTimeout(() => { g.maint_state = 'opening'; vs.forEach((v) => (v.state = 'moving')); render(); }, 7000);
    setTimeout(() => {
      g.maint_state = 'idle'; vs.forEach((v) => (v.state = 'open'));
      g.maint_last = Date.now();
      for (const v of vs) if (v.stats) { v.stats.total += 2; v.stats.test_ok = true; v.stats.test_ts = Date.now(); }
      g.maint_msg = `Test trecut ${new Date().toLocaleString('ro-RO', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(',', '')}: ${vs.length} valva/e`;
      ev({ type: 'maint_done', loc: 'Valve', msg: g.maint_msg }); render();
    }, 10000);
  };
  const localWet = () => valvesOfZone(0).some(([, v]) => v.water_local);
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
      if (zone === 'maint') { demoMaint(); return; }
      let msg;
      const cnt = valvesOfZone(zone).length;
      if (!cnt) msg = 'Nicio valvă configurată în zonă';
      else if (action === 'open' && zoneWet(zone) && !force) msg = 'Refuzat: un senzor din zonă încă detectează apă';
      else if (action === 'open' && valvesOfZone(zone).every(([, v]) => v.water_local)) msg = 'Refuzat de valvă: apă la sonda ei locală';
      else { moveValves(zone, action === 'close' ? 'closed' : 'open'); msg = `Comandă de ${action === 'close' ? 'închidere' : 'deschidere'} trimisă la ${cnt} valvă/e`; }
      setTimeout(() => { state.cmdResult[zone] = { msg, ts: Date.now() }; render(); }, 700);
    },
    log: async (mac) => logs[mac] || [],
    async resetStats(mac) { const n = state.nodes[mac]; if (n?.stats) n.stats = { total: n.stats.total, need: 5, level: 0, bad: 0, n_open: 0, n_close: 0 }; render(); toast('Statistica a fost resetată'); },
    demo(what) {
      if (what === 'flood') {
        const n = state.nodes['3485189A1C20']; n.water = 1; n.water_mV = 2950; n.reason = 'water'; n.ts = Date.now();
        ev({ type: 'flood', loc: n.loc, zone: n.zone }); moveValves(n.zone, 'closed'); state.gateway.alarm = true;
      } else if (what === 'dry') {
        for (const n of Object.values(state.nodes)) if (n.role === 'sensor' && n.water) { n.water = 0; n.water_mV = 10; ev({ type: 'dry', loc: n.loc, zone: n.zone }); }
        for (const [, v] of valvesOfZone(0)) if (v.water_local) { v.water_local = false; ev({ type: 'local_dry', loc: v.loc, zone: v.zone }); }
      } else if (what === 'fault') {
        const v = state.nodes['F412FA0C1188']; v.state = 'error'; v.fault = 'timeout'; v.move_ms = 25000; v.ts = Date.now();
        ev({ type: 'valve_fault', loc: v.loc, zone: v.zone, fault: v.fault });
      } else if (what === 'local') {
        const v = state.nodes['F412FA0C22A0'];
        if (!v.water_local) {
          v.water_local = true; v.ts = Date.now(); state.gateway.alarm = true;
          ev({ type: 'local_water', loc: v.loc, zone: v.zone });
          if (v.state !== 'closed') { v.state = 'moving'; setTimeout(() => { v.state = 'closed'; v.fault = 'none'; v.ts = Date.now(); ev({ type: 'valve_closed', loc: v.loc, zone: v.zone }); render(); }, 2500); }
        }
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
const viaName = (n) => (n.via ? `prin ${state.nodes[n.via]?.loc || 'repetitor'}` : '');
const byteLen = (s) => new TextEncoder().encode(s).length;
const VSTATE = { open: 'Deschisă', closed: 'Închisă', moving: 'Se mișcă…', error: 'Eroare', unknown: 'Necunoscut' };
const FAULT = { timeout: 'cursa nu a fost confirmată la timp (motor, alimentare sau feedback)', conflict: 'conflict între semnalele de feedback', unknown: 'avarie necunoscută' };
const faultText = (v) => (v.fault && v.fault !== 'none' ? FAULT[v.fault] || FAULT.unknown : v.state === 'error' ? FAULT.unknown : '');
const EVTXT = { valve_fault: 'Avarie valvă', local_water: 'Apă la sonda valvei', local_dry: 'Sonda valvei uscată', flood: 'Apă detectată', dry: 'Senzor uscat', lowbat: 'Baterie descărcată', valve_closed: 'Valvă închisă', valve_opened: 'Valvă deschisă',
  valve_wear: 'Uzură valvă', maint_start: 'Test valve pornit', maint_done: 'Test valve', maint_fail: 'Test valve, problemă' };
const fmtDay = (ts) => ts ? new Date(ts).toLocaleString('ro-RO', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';

// statistica de uzura: praguri calculate in gateway, aici doar afisare
const WEAR = [['stare bună', 'ok'], ['de urmărit', 'warn'], ['de verificat', 'bad']];
const sec = (ms) => (ms ? (ms / 1000).toFixed(2).replace('.', ',') + ' s' : '—');
const calibrating = (s) => Math.min(s.n_open || 0, s.n_close || 0) < (s.need || 5);
const deltaPct = (s, d) => ((s['n_' + d] || 0) >= (s.need || 5) && s['base_' + d] ? Math.round((s['avg_' + d] / s['base_' + d] - 1) * 100) : null);
const fmtDelta = (p) => (p == null ? 'în calibrare' : `${p > 0 ? '+' : p < 0 ? '−' : ''}${Math.abs(p)}%`);
const wearText = (s) => (s.level ? WEAR[s.level][0] : calibrating(s) ? `calibrare ${Math.min(s.n_open || 0, s.n_close || 0)}/${s.need || 5}` : WEAR[0][0]);
const fmtFull = (ts) => (ts ? new Date(ts).toLocaleString('ro-RO', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'oră necunoscută');
const testText = (s) => (s?.test_ok == null ? 'nefăcut încă' : `${s.test_ok ? 'trecut' : 'PICAT'} · ${fmtFull(s.test_ts)}`);

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 4200);
}

/* ====================== RENDER ====================== */
function render() {
  const entries = Object.entries(state.nodes || {});
  const sensors = entries.filter(([, n]) => n.role === 'sensor').sort((a, b) => (b[1].water - a[1].water) || (a[1].zone - b[1].zone) || String(a[1].loc).localeCompare(b[1].loc));
  const valves = entries.filter(([, n]) => n.role === 'valve').sort((a, b) => a[1].zone - b[1].zone);
  const reps = entries.filter(([, n]) => n.role === 'repeater');
  const gwOff = !state.gateway?.ts || Date.now() - state.gateway.ts > 180000;

  // gateway
  $('#gwStatus').innerHTML = `<span class="dot ${gwOff ? 'bad' : 'ok'}"></span>Gateway ${gwOff ? 'offline' : 'online'}${state.gateway?.channel ? ` · canal ${state.gateway.channel}` : ''}${!gwOff && state.gateway?.stream != null ? (state.gateway.stream ? ' · streaming' : ' · polling') : ''}`;

  // banner
  const wet = sensors.filter(([, n]) => n.water);
  const localWet = valves.filter(([, v]) => v.water_local);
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
    if (faultText(v)) warns.push(`${v.loc || fmtMac(m)}: avarie valvă, ${faultText(v)}.`);
  }
  for (const [m, n] of reps) if (isOffline(n)) warns.push(`${n.loc || fmtMac(m)}: repetitorul nu mai răspunde.`);
  for (const [m, v] of valves) if (v.stats?.level) warns.push(`${v.loc || fmtMac(m)}: valvă ${WEAR[v.stats.level][0]}, vezi Statistică.`);
  if (!wet.length && !localWet.length && state.gateway?.alarm) warns.push('Alarmă memorată (LED roșu): redeschide valvele pentru resetare.');
  const b = $('#banner');
  if (wet.length || localWet.length) {
    b.className = 'banner alarm';
    const where = [...wet.map(([, n]) => n.loc || 'senzor nou'), ...localWet.map(([, v]) => `${v.loc || 'valvă nouă'} (sonda valvei)`)];
    const info = [
      ...wet.map(([, n]) => (n.no_valve ? `${zoneName(n.zone)}: nicio valvă în zonă!` : `Valvele din ${zoneName(n.zone)} au primit comanda de închidere.`)),
      ...localWet.map(([, v]) => `${v.loc || 'Valva'}: ${isOffline(v) ? 'valva nu mai răspunde, verifică la fața locului!' : faultText(v) ? `NU s-a închis: ${faultText(v)}!` : v.state === 'closed' ? 'valva este închisă.' : 'valva se închide.'}`),
    ];
    b.innerHTML = `<strong>INUNDAȚIE: ${where.map(esc).join(', ')}</strong><span>${info.map(esc).join(' ')}</span>`;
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
      <div class="meta"><span>Sondă</span><b>${n.water_mV ?? '—'} mV / prag ${n.threshold ?? 1500}</b><span>Ultimul raport</span><b>${ago(n.ts)}</b><span>Semnal</span><b>${n.rssi ?? '—'} dBm${n.via ? ` · ${esc(viaName(n))}` : ''}</b><span>MAC</span><b>${fmtMac(m)}</b></div>
      ${sync}
      <div class="card-actions"><button class="btn sm" data-edit="sensor" data-mac="${m}" type="button">Configurează</button></div>
    </article>`;
  }).join('') : '<div class="empty">Niciun senzor încă. Alimentează un senzor: apare aici automat după primul raport.</div>';

  // valves
  $('#valves').innerHTML = valves.length ? valves.map(([m, v]) => {
    const st = isOffline(v) ? 'unknown' : v.state || 'unknown';
    const pc = { open: 'open', closed: 'closed', moving: 'moving', error: 'error' }[st] || 'off';
    const ft = faultText(v);
    const details = `<div class="card-sub">${v.water_local == null ? '' : `Sondă locală: <b class="${v.water_local ? 'txt-alarm' : ''}">${v.water_local ? 'APĂ' : 'uscată'}</b>`}${v.move_ms && !v.stats ? ` · ultima cursă ${(v.move_ms / 1000).toFixed(1).replace('.', ',')} s` : ''}</div>${v.stats ? `<div class="card-sub">Închidere <b>${sec(v.stats.last_close)}</b> · Deschidere <b>${sec(v.stats.last_open)}</b> · <span class="wear ${WEAR[v.stats.level || 0][1]}">${wearText(v.stats)}</span></div>
      <div class="card-sub">Test: <b class="${v.stats.test_ok === false ? 'txt-alarm' : ''}">${testText(v.stats)}</b></div>` : ''}`;
    return `<article class="card valve-row ${v.water_local ? 'wet' : ''}">
      <div><div class="card-title">${esc(v.loc || 'Valvă nouă')}</div><div class="card-sub">${esc(zoneLabel(v.zone))} · ${ago(v.ts)} · ${v.rssi ?? '—'} dBm${v.via ? ` · ${esc(viaName(v))}` : ''}</div>${details}</div>
      <span class="pill ${pc}">${VSTATE[st]}</span>
      <div class="card-actions">
        <button class="btn sm danger" data-cmd="close" data-zone="${v.zone}" type="button">${+v.zone === 0 ? 'Închide tot' : 'Închide zona'}</button>
        <button class="btn sm" data-cmd="open" data-zone="${v.zone}" type="button">${+v.zone === 0 ? 'Deschide tot' : 'Deschide zona'}</button>
        ${v.stats ? `<button class="btn sm ghost" data-stats="${m}" type="button">Statistică</button>` : ''}
        <button class="btn sm ghost" data-edit="valve" data-mac="${m}" type="button">Configurează</button>
      </div>
      ${ft ? `<div class="sync txt-alarm" style="grid-column:1/-1">Avarie: ${esc(ft)}.</div>` : ''}
      ${!v.configured ? '<div class="sync" style="grid-column:1/-1">Neconfigurată: setează numele și zona.</div>' : !v.cfg_sync ? '<div class="sync" style="grid-column:1/-1">Configurare în curs de sincronizare…</div>' : ''}
    </article>`;
  }).join('') : '<div class="empty">Nicio electrovalvă detectată.</div>';

  // repetitoare (sectiunea apare doar daca exista)
  $('#repSec').hidden = !reps.length;
  $('#reps').innerHTML = reps.map(([m, n]) => {
    const off = isOffline(n), weak = !off && n.rssi < -80;
    return `<article class="card valve-row">
      <div><div class="card-title">${esc(n.loc || 'Repetitor nou')}</div>
      <div class="card-sub">Semnal cu gateway-ul <b>${n.rssi ?? '—'} dBm</b> · ${ago(n.ts)}</div>
      <div class="card-sub">${n.clients || 0} dispozitive în ultimele 10 min · ${n.relayed || 0} rapoarte duse</div></div>
      <span class="pill ${off || weak ? 'off' : 'open'}">${off ? 'Offline' : weak ? 'Semnal slab' : 'Activ'}</span>
      <div class="card-actions"><button class="btn sm ghost" data-edit="repeater" data-mac="${m}" type="button">Denumește</button></div>
      ${weak ? '<div class="sync" style="grid-column:1/-1">Mută repetitorul mai aproape de gateway.</div>' : ''}
    </article>`;
  }).join('');

  // test lunar valve
  const g = state.gateway || {};
  const MST = { idle: '', closing: 'Valvele se închid…', closed: 'Valve închise pentru test', opening: 'Valvele se redeschid…' };
  const running = g.maint_state && g.maint_state !== 'idle';
  $('#maint').innerHTML = valves.length ? `<article class="card valve-row">
      <div><div class="card-title">Test lunar valve</div>
      <div class="card-sub">${running ? esc(MST[g.maint_state] || '') : `Pe ${g.maint_mday || 1} ale lunii, la ${String(g.maint_hour ?? 2).padStart(2, '0')}:00, închise ${g.maint_closed_s || 10} s · următorul: ${fmtDay(g.maint_next)}`}</div>
      ${g.maint_msg && !running ? `<div class="card-sub">${esc(g.maint_msg)}</div>` : ''}</div>
      <span class="pill ${running ? 'moving' : 'open'}">${running ? 'În curs' : 'Programat'}</span>
      <div class="card-actions"><button class="btn sm ghost" data-maint="1" type="button" ${running ? 'disabled' : ''}>Testează acum</button></div>
    </article>` : '';

  // events
  const evs = Object.values(state.events || {}).sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 60);
  $('#events').innerHTML = evs.length ? evs.map((e) => `<li><span class="ev-ico ev-${esc(e.type)}"></span><span>${String(e.type).startsWith('maint') ? `${EVTXT[e.type] || esc(e.type)}${e.msg ? `: ${esc(e.msg)}` : ''}` : `${EVTXT[e.type] || esc(e.type)}: <b>${esc(e.loc || e.mac || '')}</b>`}${e.bat_pct != null && e.type === 'lowbat' ? ` (${e.bat_pct}%)` : ''}${e.type === 'valve_fault' ? `, ${esc(FAULT[e.fault] || FAULT.unknown)}` : ''}${e.type === 'valve_wear' ? `, ${WEAR[e.level]?.[0] || ''}` : ''}</span><time>${ago(e.ts)} · ${esc(zoneLabel(e.zone ?? 0))}</time></li>`).join('') : '<li class="muted">Niciun eveniment.</li>';

  // rezultate comenzi
  for (const r of Object.values(state.cmdResult || {})) if (r?.ts > lastResultTs) { lastResultTs = r.ts; toast(r.msg); }

  // alerta noua
  const nowWet = new Set([...wet, ...localWet].map(([m]) => m));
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
    sw.ready.then((r) => r.showNotification('INUNDAȚIE', { body: `Apă detectată: ${n.loc || (n.role === 'valve' ? 'sonda valvei' : 'senzor')} (${zoneName(n.zone)})`, tag: 'flood', requireInteraction: true, icon: 'icon-192.png' }))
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
  const c = state.config?.[KINDS[kind]]?.[mac] || {};
  const loc = c.loc ?? n.loc ?? '', zone = c.zone ?? n.zone ?? 0;
  form.innerHTML = `<h3>${{ sensor: 'Configurare senzor', valve: 'Configurare electrovalvă', repeater: 'Denumire repetitor' }[kind]}</h3>
    <div class="card-sub">MAC ${fmtMac(mac)}</div>
    <label>${kind === 'sensor' ? 'Locație' : 'Nume'} <input name="loc" maxlength="23" required value="${esc(loc)}" placeholder="${{ sensor: 'ex. Baie mică', valve: 'ex. EV1 Baie mică', repeater: 'ex. Repetitor hol' }[kind]}"><span class="hint">Max. 23 de caractere.${kind === 'repeater' ? '' : ' Se scrie în memoria ESP-ului.'}</span></label>
    ${kind === 'repeater' ? '' : `<label>Zonă <select name="zone">${zoneOptions(zone)}</select>
      <span class="hint">${kind === 'sensor' ? 'La apă se închid valvele din această zonă. Zona 0 închide toate valvele.' : 'Valva se închide când un senzor din această zonă (sau din zona 0) detectează apă.'}</span></label>`}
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
    const v = kind === 'repeater' ? { loc: locV } : { loc: locV, zone: +f.get('zone') };
    if (kind === 'sensor') {
      v.threshold = Math.min(3000, Math.max(200, +f.get('threshold') || 1500));
      v.interval = Math.min(3600, Math.max(30, +f.get('interval') || 120));
    }
    try { await backend.set(`config/${KINDS[kind]}/${mac}`, v); dlg.close(); toast(kind === 'repeater' ? 'Salvat.' : 'Salvat. Gateway-ul trimite configurarea la dispozitiv.'); }
    catch (err) { $('#dlgErr').textContent = err.message; }
  };
  form.querySelector('[data-act=cancel]').onclick = () => dlg.close();
  form.querySelector('[data-act=delete]').onclick = async () => {
    await backend.remove(`config/${KINDS[kind]}/${mac}`);
    await backend.remove(`nodes/${mac}`);
    dlg.close(); toast('Dispozitiv șters. Reapare dacă mai transmite.');
  };
  dlg.showModal();
}

// grafic: durata fiecarei curse in timp; punctat = referinta
function strokeChart(log, s, dir) {
  const L = log.filter((x) => x.dir === dir).sort((a, b) => a.ts - b.ts).slice(-30);
  if (!L.length) return '<p class="hint">Nicio cursă înregistrată încă.</p>';
  const W = 400, H = 120, l = 34, r = 8, t = 8, b = 20, base = s['base_' + dir] || 0;
  const good = L.filter((x) => x.ok), vals = [...good.map((x) => x.ms), ...(base ? [base] : [])];
  const top = Math.max(1000, ...vals) * 1.15;
  const x = (i) => (L.length === 1 ? (l + W - r) / 2 : l + 4 + i * (W - l - r - 8) / (L.length - 1));
  const y = (v) => t + (H - t - b) * (1 - Math.min(v, top) / top);
  const step = top > 6000 ? 2 : 1; let grid = '';
  for (let v = 0; v * 1000 <= top; v += step) grid += `<line x1="${l}" x2="${W - r}" y1="${y(v * 1000)}" y2="${y(v * 1000)}" class="ch-grid"/><text x="${l - 6}" y="${y(v * 1000) + 4}" text-anchor="end">${v} s</text>`;
  const normal = L.map((e, i) => [e, i]).filter(([e]) => e.ok && e.full && !e.retries);
  const line = normal.map(([e, i]) => `${x(i)},${y(e.ms)}`).join(' ');
  const dots = L.map((e, i) => `<circle cx="${x(i)}" cy="${y(e.ok ? e.ms : top)}" r="3.5" class="${!e.ok ? 'ch-bad' : e.retries ? 'ch-warn' : e.full ? 'ch-dot' : 'ch-part'}"><title>${fmtFull(e.ts)}: ${sec(e.ms)}${!e.ok ? ', avarie' : e.retries ? `, ${e.retries} reîncercări` : e.full ? '' : ', cursă parțială'}${e.test ? ', test' : ''}</title></circle>`).join('');
  const day = (ts) => new Date(ts).toLocaleDateString('ro-RO', { day: '2-digit', month: 'short', year: '2-digit' });
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Durata curselor de ${dir === 'close' ? 'închidere' : 'deschidere'}">${grid}${base ? `<line x1="${l}" x2="${W - r}" y1="${y(base)}" y2="${y(base)}" class="ch-base"/>` : ''}<polyline points="${line}" class="ch-line"/>${dots}<text x="${l}" y="${H - 4}">${day(L[0].ts)}</text>${L.length > 1 ? `<text x="${W - r}" y="${H - 4}" text-anchor="end">${day(L[L.length - 1].ts)}</text>` : ''}</svg>`;
}

async function openStats(mac) {
  const v = state.nodes[mac] || {}, s = v.stats || {};
  const row = (d, name) => `<tr><th>${name}</th><td>${sec(s['base_' + d])}</td><td>${sec(s['avg_' + d])}</td><td>${fmtDelta(deltaPct(s, d))}</td></tr>`;
  form.innerHTML = `<h3>${esc(v.loc || 'Valvă')}: statistică</h3>
    <div><span class="wear ${WEAR[s.level || 0][1]}">${wearText(s)}</span> <span class="card-sub">· ${s.total || 0} curse în total · ${s.bad || 0} cu blocaj sau avarie din ultimele 8</span></div>
    <table class="stats"><thead><tr><th></th><th>La început</th><th>Acum</th><th>Diferență</th></tr></thead><tbody>${row('close', 'Închidere')}${row('open', 'Deschidere')}</tbody></table>
    <div class="card-sub">Ultimul test: <b>${testText(s)}</b></div>
    <div id="stCharts"><p class="hint">Se încarcă istoricul…</p></div>
    <span class="hint">„La început” este media primelor ${s.need || 5} curse, „Acum” media ultimelor ${s.need || 5}. Linia punctată este valoarea de la început; portocaliu = deblocare, roșu = avarie, gri = cursă parțială.</span>
    <div class="dlg-actions"><button class="btn ghost left" type="button" data-act="reset">Resetează (valvă nouă)</button><button class="btn primary" type="button" data-act="cancel">Gata</button></div>`;
  form.onsubmit = (e) => e.preventDefault();
  form.querySelector('[data-act=cancel]').onclick = () => dlg.close();
  form.querySelector('[data-act=reset]').onclick = (e) => {
    const b = e.currentTarget;
    if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Sigur? Apasă din nou'; b.classList.add('danger'); return; }
    backend.resetStats(mac); dlg.close();
  };
  const box = form.querySelector('#stCharts');
  dlg.showModal();
  try {
    const log = await backend.log(mac);
    box.innerHTML = `<h4>Închidere</h4>${strokeChart(log, s, 'close')}<h4>Deschidere</h4>${strokeChart(log, s, 'open')}`;
  } catch { box.innerHTML = '<p class="err">Istoricul nu poate fi citit. Publică noile reguli Firebase (database.rules.json).</p>'; }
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
  else if (t.dataset.stats) openStats(t.dataset.stats);
  else if (t.dataset.maint) { backend.cmd('maint', 'start'); toast('Test pornit…'); }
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
