// Server senza dipendenze:  node server.js   →  http://localhost:3000
process.env.TZ = process.env.TZ || 'Europe/Rome';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { createStore } = require('./lib/store');
const { sendReminders, sendCampaign, campaignHtml, sendPasswordReset, startScheduler, notifyOwner, longDate, isoDate } = require('./lib/mail');
const { createTestData, removeTestData } = require('./lib/seed');
const push = require('./lib/push');

/* ---------- configurazione (.env) ---------- */
try {
  for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(l);
    if (m && !l.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}
const env = process.env;
const PORT = env.PORT || 3000;
const HOST = env.HOST || '127.0.0.1';
const PUBLIC = path.join(__dirname, 'public');
const CATS = ['uomo', 'donna', 'estetica'];

/* ---------- dati iniziali ---------- */
const uid = () => Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const SERVICES = {
  uomo: [['Taglio', 15, 30], ['Barba', 8, 30], ['Taglio + barba', 20, 45], ['Rasatura con panno caldo', 12, 30]],
  donna: [['Taglio', 25, 45], ['Piega', 18, 30], ['Colore', 45, 90], ['Colpi di sole', 70, 120], ['Trattamento ristrutturante', 30, 40]],
  estetica: [['Manicure', 20, 45], ['Smalto semipermanente', 25, 60], ['Ricostruzione unghie', 45, 90], ['Pedicure', 25, 60], ['Pulizia viso', 35, 60], ['Ceretta gambe', 20, 30], ['Ceretta sopracciglia', 8, 15]],
};
const SEED_STAFF = [
  { id: 'enrico', name: 'Enrico Grasso', role: 'Titolare · Hair stylist', bio: 'Taglio, colore e piega per donna e uomo, con una passione speciale per il taglio femminile.', active: true, is_owner: true, boss_id: '', sort: 1, cats: ['donna', 'uomo'] },
  { id: 'grazia', name: 'Grazia Di Mauro', role: 'Titolare · Estetista e Nail artist', bio: 'Nail art, ricostruzione unghie e trattamenti estetici per il tuo benessere.', active: true, is_owner: true, boss_id: '', sort: 2, cats: ['estetica'] },
  { id: 'soraya', name: 'Soraya', role: 'Hair stylist', bio: 'Lavora con Enrico: taglio, colore e piega.', active: true, is_owner: false, boss_id: 'enrico', sort: 3, cats: ['donna'] },
  { id: 'chiara', name: 'Chiara', role: 'Hair stylist', bio: 'Lavora con Enrico: taglio, colore e piega.', active: true, is_owner: false, boss_id: 'enrico', sort: 4, cats: ['donna'] },
  { id: 'alessia', name: 'Alessia', role: 'Estetista', bio: 'Lavora con Grazia: manicure, pedicure e trattamenti estetici.', active: true, is_owner: false, boss_id: 'grazia', sort: 5, cats: ['estetica'] },
];
const day = (o, c) => ({ closed: !o, open: o || '09:00', close: c || '19:30' });
const SEED_SHOP = {
  name: 'Voglia di', tagline: 'Parrucchieri · Estetica', currency: '€', city: 'Catania',
  address: 'Via Messina 441, 95126 Catania (CT)', phone: '+39 095 094 0857', whatsapp: '', email: '',
  instagram: 'https://www.instagram.com/vogliadiparrucchieri_enrico_/', facebook: '', maps: 'https://maps.app.goo.gl/k7CNoWfwgGCtBmof7',
  hours: [day(), day(), day('09:00', '19:30'), day('09:00', '19:30'), day('09:00', '19:30'), day('09:00', '20:00'), day('09:00', '20:00')],
  closures: [], openings: [], slot_step: 30, subPrice: 32, subUses: 4, reminder_hour: 10,
  wa_template: 'Ciao {nome}, ti ricordo il tuo appuntamento di domani {data} alle {ora} ({servizio}) da {negozio}. A domani!',
  bd_template: 'Ciao {nome}, tanti auguri di buon compleanno! 🎂 Il team di {negozio}',
};

// copia il listino del titolare a un dipendente (così si può prenotare subito con lui)
async function copyServices(store, fromId, toId) {
  const have = new Set(store.rows('services').filter(v => v.staff_id === toId).map(v => v.category + '|' + v.name.trim().toLowerCase()));
  for (const v of store.rows('services').filter(x => x.staff_id === fromId)) {
    if (have.has(v.category + '|' + v.name.trim().toLowerCase())) continue;
    const row = { id: uid(), staff_id: toId, category: v.category, name: v.name, price: v.price, minutes: v.minutes, active: v.active };
    if (v.price_max) row.price_max = v.price_max;
    await store.insert('services', row);
  }
}
async function seed(store) {
  if (!store.get('settings', 'shop')) await store.insert('settings', { id: 'shop', value: SEED_SHOP });
  if (!store.rows('staff').length) {
    for (const s of SEED_STAFF) {
      const { cats, ...row } = s;
      await store.insert('staff', { photo: '', ...row });
      for (const c of cats) for (const [n, p, m] of SERVICES[c])
        await store.insert('services', { id: uid(), staff_id: s.id, category: c, name: n, price: p, minutes: m, active: true });
    }
  }
  // collega le dipendenti già esistenti al loro titolare
  for (const t of SEED_STAFF) {
    const row = store.get('staff', t.id);
    if (row && t.boss_id && !row.is_owner && !row.boss_id) await store.update('staff', t.id, { boss_id: t.boss_id });
  }
  // una tantum: i dipendenti già creati senza listino ricevono quello del loro titolare
  if (!store.get('settings', 'mig_staff_services')) {
    for (const st of store.rows('staff').filter(x => x.boss_id && !store.rows('services').some(v => v.staff_id === x.id)))
      await copyServices(store, st.boss_id, st.id);
    await store.insert('settings', { id: 'mig_staff_services', value: { done: true } });
  }
  const cur = store.get('settings', 'shop');
  if (cur && cur.value.currency === '$') await store.update('settings', 'shop', { value: { ...cur.value, currency: '€' } });
  // sostituisce i dati d'esempio ancora presenti con quelli reali del salone (non tocca nulla di ciò che è già stato modificato)
  if (cur) {
    const v = { ...cur.value }, ph = { city: 'La tua città', address: 'Via Esempio 1, 00000 Città', phone: '+39 000 000 0000', whatsapp: '390000000000', email: 'info@esempio.it' };
    let changed = false;
    for (const k of Object.keys(ph)) if (v[k] === ph[k]) { v[k] = SEED_SHOP[k]; changed = true; }
    for (const k of ['instagram', 'maps']) if (v[k] === undefined) { v[k] = SEED_SHOP[k]; changed = true; }
    if (v.facebook === undefined) { v.facebook = ''; changed = true; }
    if (changed) await store.update('settings', 'shop', { value: v });
  }
  // account: due titolari + pannello owner
  for (const [username, staff_id] of [['Errico10', 'enrico'], ['Grazia86', 'grazia']]) {
    const a = store.get('admins', username);
    if (!a) await store.insert('admins', { id: username, username, pass: null, staff_id, role: 'titolare' });
    else if (!a.role) await store.update('admins', username, { role: 'titolare' });
  }
  if (!store.get('admins', 'owner'))
    await store.insert('admins', { id: 'owner', username: 'owner', pass: hashPw(env.PASS_owner || 'owner1020'), staff_id: '', role: 'owner' });
}

/* ---------- utilità ---------- */
const json = (res, code, obj, headers = {}) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
};
const fail = (code, msg) => Object.assign(new Error(msg), { code });
function readBody(req, max = 8e6) {
  return new Promise((ok, ko) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > max) { ko(fail(413, 'Richiesta troppo grande')); req.destroy(); } });
    req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch { ko(fail(400, 'JSON non valido')); } });
  });
}
const hits = new Map();
function limited(ip, key, max, ms) {
  const k = ip + key, now = Date.now();
  const l = (hits.get(k) || []).filter(t => now - t < ms);
  if (l.length >= max) { hits.set(k, l); return true; }
  l.push(now); hits.set(k, l); return false;
}
const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
function checkPw(pw, stored) {
  if (!stored) return false;
  const [salt, h] = stored.split(':');
  const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(pw, salt, 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const toMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const fromMin = n => String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');
const validDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + 'T12:00:00'));
const validTime = s => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
// numero di telefono confrontabile: solo cifre, senza prefisso italiano (+39 / 0039)
const normPhone = v => { let d = String(v || '').replace(/\D/g, ''); if (d.startsWith('0039')) d = d.slice(4); else if (d.startsWith('39') && d.length >= 11) d = d.slice(2); return d; };
const clean = (s, n) => String(s ?? '').replace(/[<>]/g, '').trim().slice(0, n);

/* ---------- sessioni firmate (cookie) ---------- */
let SECRET;
function initSecret(store) {
  SECRET = env.SESSION_SECRET;
  if (!SECRET) {
    const m = store.get('settings', 'secret');
    if (m) SECRET = m.value.v;
    else { SECRET = crypto.randomBytes(32).toString('hex'); store.insert('settings', { id: 'secret', value: { v: SECRET } }); }
  }
}
const sign = p => crypto.createHmac('sha256', SECRET).update(p).digest('hex');
function makeToken(user, days = 14) {
  const p = Buffer.from(JSON.stringify({ u: user, e: Date.now() + days * 864e5 })).toString('base64url');
  return p + '.' + sign(p);
}
function readToken(req, name = 'sid') {
  const m = new RegExp('(?:^|; )' + name + '=([\\w-]+\\.[a-f0-9]+)').exec(req.headers.cookie || '');
  if (!m) return null;
  const [p, s] = m[1].split('.');
  const good = sign(p);
  if (s.length !== good.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(good))) return null;
  try { const d = JSON.parse(Buffer.from(p, 'base64url').toString()); return d.e > Date.now() ? d.u : null; } catch { return null; }
}
const cookie = (v, age) => `sid=${v}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${env.NODE_ENV === 'production' ? '; Secure' : ''}`;

// recupero password: link firmato, valido 1 ora e utilizzabile una volta sola (contiene l'impronta della password attuale)
const pwPrint = a => crypto.createHash('sha256').update(String(a.pass || '')).digest('hex').slice(0, 16);
function makeResetToken(a) {
  const p = Buffer.from(JSON.stringify({ a: a.id, e: Date.now() + 3600e3, f: pwPrint(a) })).toString('base64url');
  return p + '.' + sign(p);
}
function readResetToken(store, token) {
  const [p, s] = String(token || '').split('.');
  if (!p || !s) return null;
  const good = sign(p);
  if (s.length !== good.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(good))) return null;
  try {
    const d = JSON.parse(Buffer.from(p, 'base64url').toString()), a = store.get('accounts', d.a);
    return a && d.e > Date.now() && d.f === pwPrint(a) ? a : null;
  } catch { return null; }
}
// cookie degli account clienti: "resta connesso" = 180 giorni, altrimenti scade alla chiusura del browser
const ccookie = (v, age) => `cid=${v}; HttpOnly; SameSite=Lax; Path=/${v === '' ? '; Max-Age=0' : age ? '; Max-Age=' + age : ''}${env.NODE_ENV === 'production' || env.VERCEL ? '; Secure' : ''}`;

/* ---------- campi consentiti per tabella ---------- */
const FIELDS = {
  staff: { name: 's:60', role: 's:80', bio: 's:400', photo: 's:300', active: 'b', sort: 'n', boss_id: 's:40' },
  services: { staff_id: 's:40', category: 'c', name: 's:80', price: 'n', price_max: 'n', minutes: 'n', active: 'b' },
  clients: { name: 's:80', phone: 's:30', email: 's:120', birthday: 'd?', notes: 's:2000' },
  appointments: {
    client_id: 's:40', client_name: 's:80', staff_id: 's:40', service_id: 's:40', service_name: 's:80', category: 'ac', price: 'n', minutes: 'n',
    date: 'd', time: 't', status: 'status', notes: 's:1000', seen: 'b', from_sub: 'b', wa_sent: 'b', reminder_email_sent: 'b', color: 's:1200',
  },
  subscriptions: { client_id: 's:40', staff_id: 's:40', start_date: 'd', price: 'n', total: 'n', uses: 'a' },
  purchases: { client_id: 's:40', staff_id: 's:40', date: 'd', product: 's:120', price: 'n' },
  gallery: { url: 's:300', caption: 's:120', sort: 'n' },
};
const REQUIRED = { staff: ['name'], services: ['staff_id', 'category', 'name'], clients: ['name'], appointments: ['staff_id', 'date', 'time'], subscriptions: ['client_id', 'start_date'], purchases: ['client_id', 'date', 'product'], gallery: ['url'] };
function coerce(type, v) {
  const [t, len] = type.split(':');
  if (t === 's') return clean(v, +len);
  if (t === 'n') { v = Number(v); if (!isFinite(v) || v < 0 || v > 1e6) throw fail(400, 'Numero non valido'); return v; }
  if (t === 'b') return !!v;
  if (t === 'c') { if (!CATS.includes(v)) throw fail(400, 'Categoria non valida'); return v; }
  if (t === 'ac') { if (!CATS.includes(v) && v !== 'laser') throw fail(400, 'Categoria non valida'); return v; } // appuntamenti: anche laser
  if (t === 'd') { if (!validDate(v)) throw fail(400, 'Data non valida'); return v; }
  if (t === 'd?') { if (v && !validDate(v)) throw fail(400, 'Data non valida'); return v || ''; }
  if (t === 't') { if (!validTime(v)) throw fail(400, 'Ora non valida'); return v; }
  if (t === 'status') { if (!['booked', 'done', 'cancelled', 'noshow'].includes(v)) throw fail(400, 'Stato non valido'); return v; }
  if (t === 'a') { if (!Array.isArray(v) || v.some(x => !validDate(x))) throw fail(400, 'Elenco date non valido'); return v; }
}
function pick(table, data) {
  const out = {};
  for (const [k, type] of Object.entries(FIELDS[table])) if (data[k] !== undefined) out[k] = coerce(type, data[k]);
  return out;
}

/* ---------- assenze / orari bloccati (per operatore, da giorno a giorno, anche solo da un'ora a un'altra) ---------- */
/* ---------- ordine dei servizi (salvato nelle impostazioni, nessuna colonna in più) ---------- */
const svcOrder = store => (store.get('settings', 'svorder')?.value.list) || [];
function sortSvc(store, list) {
  const pos = new Map(svcOrder(store).map((id, i) => [id, i]));
  return [...list].sort((a, b) => (pos.has(a.id) ? pos.get(a.id) : 1e9) - (pos.has(b.id) ? pos.get(b.id) : 1e9));
}
const blocksOf = store => (store.get('settings', 'blocks')?.value.list) || [];
async function saveBlocks(store, list) {
  if (store.get('settings', 'blocks')) await store.update('settings', 'blocks', { value: { list } });
  else await store.insert('settings', { id: 'blocks', value: { list } });
}
// intervalli bloccati [inizio, fine] in minuti per un operatore in una data
function blockedRanges(store, staffId, date) {
  return blocksOf(store).filter(b => b.staff_id === staffId && b.from_date <= date && date <= b.to_date)
    .map(b => b.from_time && b.to_time ? [toMin(b.from_time), toMin(b.to_time)] : [0, 1440]);
}

/* ---------- laser: il macchinario è in affitto, si prenota solo nelle giornate aperte dal salone ---------- */
const LASER_TAG = 'Laser · ';
function laserOf(store) {
  return { staff_id: 'grazia', text: '', dates: [], services: [], ...(store.get('settings', 'laser')?.value || {}) };
}
function cleanLaser(store, b, cur) {
  const v = { ...cur };
  if (typeof b.text === 'string') v.text = clean(b.text, 1500);
  if (b.staff_id !== undefined) { if (!store.get('staff', b.staff_id)) throw fail(400, 'Scegli chi fa il laser'); v.staff_id = b.staff_id; }
  if (Array.isArray(b.dates)) {
    const seen = new Set(), today = isoDate(new Date());
    v.dates = b.dates.slice(0, 100).map(d => {
      if (!validDate(d.date) || !validTime(d.from) || !validTime(d.to) || toMin(d.to) <= toMin(d.from)) throw fail(400, 'Giornata non valida: controlla data e orari');
      if (seen.has(d.date)) throw fail(400, 'Questa data è già aperta');
      seen.add(d.date);
      return { date: d.date, from: d.from, to: d.to };
    }).filter(d => d.date >= today).sort((a, b) => a.date.localeCompare(b.date));
  }
  if (Array.isArray(b.services)) {
    const seen = new Set();
    v.services = b.services.slice(0, 60).map(x => {
      const name = clean(x.name, 60), minutes = Math.round(coerce('n', x.minutes));
      if (!name) throw fail(400, 'Scrivi il nome della zona');
      if (seen.has(name.toLowerCase())) throw fail(400, 'Zona già presente: ' + name);
      if (minutes < 5 || minutes > 600) throw fail(400, 'Durata non valida (da 5 a 600 minuti)');
      seen.add(name.toLowerCase());
      return { id: /^laser-\w+$/.test(x.id || '') ? x.id : 'laser-' + uid(), name, price: coerce('n', x.price), minutes };
    });
  }
  return v;
}

/* ---------- disponibilità ---------- */
// orario del negozio in una data: null se chiuso. Un'apertura straordinaria vince su chiusura settimanale e giorni di chiusura.
function dayHours(shop, date) {
  const op = (shop.openings || []).find(o => o.date === date);
  if (op) return { open: op.open, close: op.close, extra: true };
  if ((shop.closures || []).some(c => c.date === date)) return null;
  const h = shop.hours[new Date(date + 'T12:00:00').getDay()];
  return !h || h.closed ? null : { open: h.open, close: h.close };
}
// tutti gli orari del giorno per un operatore, con stato (ok = prenotabile)
// win = orario di una giornata laser: vale al posto degli orari del negozio
function allSlots(store, staffId, date, minutes, win, skipId) {
  const shop = store.get('settings', 'shop').value;
  const h = win || dayHours(shop, date);
  if (!h) return [];
  const busy = store.rows('appointments')
    .filter(a => a.id !== skipId && a.staff_id === staffId && a.date === date && (a.status === 'booked' || a.status === 'done'))
    .map(a => [toMin(a.time), toMin(a.time) + (a.minutes || 30)]);
  const off = blockedRanges(store, staffId, date);
  const now = new Date(), isToday = date === isoDate(now), nowMin = now.getHours() * 60 + now.getMinutes();
  const step = Math.max(10, +shop.slot_step || 30), out = [];
  for (let t = toMin(h.open); t + minutes <= toMin(h.close); t += step) {
    let ok = true, reason = '';
    if (isToday && t < nowMin + 15) { ok = false; reason = 'passato'; }
    else if (off.some(([s, e]) => t < e && t + minutes > s)) { ok = false; reason = 'non disponibile'; }
    else if (busy.some(([s, e]) => t < e && t + minutes > s)) { ok = false; reason = 'occupato'; }
    out.push({ time: fromMin(t), ok, reason });
  }
  return out;
}
const freeSlots = (store, staffId, date, minutes, win, skipId) => allSlots(store, staffId, date, minutes, win, skipId).filter(x => x.ok).map(x => x.time);
// orario della giornata laser: null = il giorno non è aperto
const laserWindow = (store, date) => { const d = laserOf(store).dates.find(x => x.date === date); return d ? { open: d.from, close: d.to } : null; };

// servizi prenotabili con quel nome/categoria (un operatore preciso oppure "any" = chiunque lo faccia)
function eligible(store, cat, name, staffId) {
  const n = String(name || '').trim().toLowerCase();
  if (cat === 'laser') {
    const L = laserOf(store), v = L.services.find(x => x.name.toLowerCase() === n), st = store.get('staff', L.staff_id);
    return v && st && st.active ? [{ svc: { ...v, category: 'laser', name: LASER_TAG + v.name }, st }] : [];
  }
  return store.rows('services')
    .filter(v => v.active && v.category === cat && v.name.trim().toLowerCase() === n && (staffId === 'any' || v.staff_id === staffId))
    .map(v => ({ svc: v, st: store.get('staff', v.staff_id) }))
    .filter(x => x.st && x.st.active)
    .sort((a, b) => (b.st.is_owner ? 1 : 0) - (a.st.is_owner ? 1 : 0) || a.st.sort - b.st.sort);
}
const bookingCode = () => Array.from(crypto.randomBytes(6), b => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');

/* ---------- ruoli e permessi ---------- */
// owner = vede tutto · titolare = vede sé stesso e i propri dipendenti · dipendente = solo i propri appuntamenti
const roleOf = a => a.role || 'titolare';
function teamIds(store, a) {
  const r = roleOf(a);
  if (r === 'owner') return store.rows('staff').map(s => s.id);
  if (r === 'dipendente') return [a.staff_id];
  return [a.staff_id, ...store.rows('staff').filter(s => s.boss_id === a.staff_id).map(s => s.id)];
}
const findAdmin = (store, name) => { const n = String(name || '').toLowerCase(); return n ? store.rows('admins').find(a => a.username.toLowerCase() === n) : undefined; };
const forbid = () => fail(403, 'Non hai il permesso per questa operazione');

// cosa vede ciascun ruolo
function bootstrapFor(store, admin, shop, env) {
  const r = roleOf(admin), ids = teamIds(store, admin);
  const staff = [...store.rows('staff')].filter(s => ids.includes(s.id)).sort((a, b) => a.sort - b.sort)
    .map(s => ({ ...s, account: (store.rows('admins').find(a => a.staff_id === s.id && roleOf(a) === 'dipendente') || {}).username || '' }));
  const base = {
    me: { username: admin.username, staff_id: admin.staff_id, role: r },
    staff, services: sortSvc(store, store.rows('services').filter(v => ids.includes(v.staff_id))),
    appointments: store.rows('appointments').filter(a => ids.includes(a.staff_id)),
    blocks: blocksOf(store).filter(b => ids.includes(b.staff_id)),
    laser: laserOf(store),
  };
  if (r === 'dipendente') {
    const { subPrice, subUses, ...lite } = shop;
    return {
      ...base, shop: lite, subscriptions: [], purchases: [], gallery: [],
      laser: { ...base.laser, services: base.laser.services.map(({ price, ...v }) => v) },
      services: base.services.map(({ price, ...v }) => v),
      appointments: base.appointments.map(({ price, ...a }) => a),
      clients: store.rows('clients').map(({ id, name, phone, email, birthday }) => ({ id, name, phone, email, birthday, notes: '' })),
      status: {},
    };
  }
  return {
    ...base, shop, clients: store.rows('clients'),
    subscriptions: store.rows('subscriptions').filter(x => ids.includes(x.staff_id) || (r === 'owner' && !x.staff_id)),
    purchases: store.rows('purchases').filter(x => ids.includes(x.staff_id) || (r === 'owner' && !x.staff_id)),
    gallery: [...store.rows('gallery')].sort((a, b) => a.sort - b.sort),
    status: { supabase: store.isSupabase, storage: store.adapter, resend: !!env.RESEND_API_KEY, from: env.RESEND_FROM || '' },
  };
}
// niente appuntamenti nei giorni di chiusura (giorni rossi del calendario)
function assertOpen(store, date, category) {
  if (!validDate(date) || (category === 'laser' && laserWindow(store, date))) return; // le giornate laser valgono anche se il negozio è chiuso
  const shop = store.get('settings', 'shop').value;
  if (!dayHours(shop, date)) {
    const cl = (shop.closures || []).find(c => c.date === date);
    throw fail(400, 'Il negozio è chiuso in questa data' + (cl && cl.label ? ' (' + cl.label + ')' : '') + ': scegli un altro giorno');
  }
}
// controlla che l'utente possa scrivere su quella riga
function authorize(store, admin, table, method, id, row) {
  const r = roleOf(admin);
  if (r === 'owner') return;
  const ids = teamIds(store, admin), existing = id ? store.get(table, id) : null;
  const inTeam = sid => { if (!ids.includes(sid)) throw forbid(); };
  if (r === 'dipendente' && !(table === 'appointments' || (table === 'clients' && method === 'POST'))) throw forbid();
  if (['appointments', 'subscriptions', 'services', 'purchases'].includes(table)) {
    if (existing) inTeam(existing.staff_id);
    if (row.staff_id !== undefined) inTeam(row.staff_id);
  }
  if (table === 'staff') {
    if (existing) inTeam(existing.id);
    if (method === 'DELETE' && existing && existing.id === admin.staff_id) throw forbid();
  }
}

/* ---------- notifiche push al gestionale ---------- */
// arrivano a chi vede quell'operatore (owner, titolare, dipendente interessato), tranne a chi ha fatto la modifica
function pushStaff(store, staffIds, title, body, except) {
  return Promise.all(push.devices(store).map(d => {
    const a = store.get('admins', d.user);
    if (!a || d.user === except || !teamIds(store, a).some(i => staffIds.includes(i))) return;
    return push.sendOne(store, env, d, { title, body, url: (roleOf(a) === 'owner' ? '/owner' : '/admin') + '/appuntamenti' });
  }));
}
// su Vercel la funzione si ferma appena risponde: lì si aspetta l'invio, sul server normale parte in sottofondo
const sendNow = (...tasks) => { const p = Promise.all(tasks).catch(e => console.error('Notifica:', e.message)); return ON_VERCEL ? p : undefined; };
const shortWhen = (date, time) => longDate(date) + ' alle ' + time;

/* ---------- caricamento immagini ---------- */
async function upload(store, dataUrl) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) throw fail(400, 'Immagine non valida (JPG, PNG o WEBP)');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 5e6) throw fail(413, 'Immagine troppo grande (max 5 MB)');
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
  const name = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  if (store.isSupabase) {
    const base = env.SUPABASE_URL.replace(/\/$/, '');
    const r = await fetch(`${base}/storage/v1/object/media/${name}`, {
      method: 'POST', body: buf,
      headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + env.SUPABASE_SERVICE_KEY, 'Content-Type': 'image/' + m[1] },
    });
    if (!r.ok) throw fail(502, 'Caricamento su Supabase Storage fallito: ' + (await r.text()).slice(0, 150));
    return `${base}/storage/v1/object/public/media/${name}`;
  }
  fs.mkdirSync(path.join(PUBLIC, 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(PUBLIC, 'uploads', name), buf);
  return '/uploads/' + name;
}

/* ---------- API ---------- */
async function api(store, req, res, url) {
  const ip = (ON_VERCEL && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress;
  const route = req.method + ' ' + url.pathname;
  const shop = store.get('settings', 'shop').value;

  /* --- pubbliche --- */
  if (route === 'GET /api/public') {
    const { subPrice, subUses, wa_template, bd_template, reminder_hour, slot_step, notify_email, ...pub } = shop;
    const staff = store.rows('staff').filter(s => s.active).sort((a, b) => a.sort - b.sort);
    // cache sulla CDN di Vercel: la home non interroga Supabase a ogni visita (le modifiche appaiono entro ~30 s)
    return json(res, 200, {
      shop: pub,
      laser: (({ text, dates, services }) => ({ text, dates: dates.filter(d => d.date >= isoDate(new Date())), services }))(laserOf(store)),
      staff: staff.map(({ id, name, role, bio, photo, is_owner }) => ({ id, name, role, bio, photo, is_owner })),
      services: sortSvc(store, store.rows('services').filter(s => s.active && staff.some(t => t.id === s.staff_id)))
        .sort((a, b) => { const x = staff.findIndex(t => t.id === a.staff_id), y = staff.findIndex(t => t.id === b.staff_id); return ((staff[x].is_owner ? 0 : 1) - (staff[y].is_owner ? 0 : 1)) || x - y; })
        .map(({ id, staff_id, category, name, price, price_max, minutes }) => ({ id, staff_id, category, name, price, price_max: +price_max > +price ? +price_max : 0, minutes })),
      gallery: [...store.rows('gallery')].sort((a, b) => a.sort - b.sort || (a.created_at || '').localeCompare(b.created_at || '')).map(({ id, url, caption }) => ({ id, url, caption })),
    }, { 'Cache-Control': 'public, max-age=0, s-maxage=30, stale-while-revalidate=300' });
  }
  if (route === 'GET /api/slots') {
    const sid = url.searchParams.get('staff') || 'any', date = url.searchParams.get('date');
    const cat = url.searchParams.get('cat'), name = url.searchParams.get('name');
    if (!(CATS.includes(cat) || cat === 'laser') || !validDate(date)) throw fail(400, 'Dati non validi');
    const ignore = clean(url.searchParams.get('ignore'), 60), win = cat === 'laser' ? laserWindow(store, date) : undefined;
    if (win === null) return json(res, 200, { slots: [] });
    const el = eligible(store, cat, name, sid);
    if (!el.length) throw fail(400, 'Servizio non disponibile');
    const map = new Map();
    for (const { svc, st } of el)
      for (const x of allSlots(store, st.id, date, svc.minutes || 30, win, ignore)) {
        const cur = map.get(x.time);
        if (!cur || (!cur.ok && x.ok)) map.set(x.time, x);
      }
    return json(res, 200, { slots: [...map.values()].sort((a, b) => a.time.localeCompare(b.time)) });
  }
  /* --- account clienti: prenotazione con dati precompilati e accesso che resta attivo --- */
  if (url.pathname.startsWith('/api/account/')) {
    if (req.method !== 'GET' && req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) throw fail(403, 'Origine non consentita');
    const digitsOf = normPhone;
    const mine = () => { const id = readToken(req, 'cid'); return id ? store.get('accounts', id) : null; };
    const view = a => ({ name: a.name, surname: a.surname, phone: a.phone, email: a.email });
    const session = (a, remember) => ({ 'Set-Cookie': ccookie(makeToken(a.id, remember ? 180 : 1), remember ? 180 * 86400 : 0) });
    const personal = b => {
      const first = clean(b.name, 40), last = clean(b.surname, 40), phone = clean(b.phone, 30), email = clean(b.email, 120).toLowerCase();
      if (first.length < 2 || last.length < 2 || digitsOf(phone).length < 6) throw fail(400, 'Inserisci nome, cognome e telefono validi');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw fail(400, "Inserisci un indirizzo email valido");
      return { first, last, phone, email };
    };
    if (route === 'GET /api/account/me') {
      const a = mine();
      if (!a) return json(res, 200, { account: null });
      const appointments = store.rows('appointments').filter(x => x.client_id === a.client_id && x.status !== 'cancelled')
        .sort((x, y) => (y.date + y.time).localeCompare(x.date + x.time)).slice(0, 40)
        .map(x => ({ id: x.id, date: x.date, time: x.time, minutes: x.minutes || 30, staff_id: x.staff_id, service_name: x.service_name, category: x.category, status: x.status, staff: store.get('staff', x.staff_id)?.name || '', code: x.booking_code || '' }));
      const sub = store.rows('subscriptions').filter(x => x.client_id === a.client_id && x.uses.length < x.total).sort((x, y) => y.start_date.localeCompare(x.start_date))[0];
      return json(res, 200, { account: view(a), appointments, sub: sub ? { total: sub.total, used: sub.uses.length, left: sub.total - sub.uses.length, start: sub.start_date, uses: [...sub.uses].sort() } : null });
    }
    if (route === 'POST /api/account/register') {
      if (limited(ip, 'acc-reg', 6, 3600e3)) throw fail(429, 'Troppe richieste, riprova più tardi');
      const b = await readBody(req), { first, last, phone, email } = personal(b), pw = String(b.password || '');
      if (pw.length < 8 || pw.length > 100) throw fail(400, 'La password deve avere almeno 8 caratteri');
      return store.lock(async () => {
        if (store.rows('accounts').some(x => digitsOf(x.phone) === digitsOf(phone) || (email && x.email === email))) throw fail(409, 'Esiste già un account con questo telefono o questa email: prova ad accedere.');
        let c = store.rows('clients').find(x => digitsOf(x.phone) === digitsOf(phone));
        if (!c) c = await store.insert('clients', { id: uid(), name: (first + ' ' + last).trim(), phone, email, birthday: '', notes: 'Cliente con account online', created_at: new Date().toISOString() });
        const a = await store.insert('accounts', { id: uid(), name: first, surname: last, phone, email, pass: hashPw(pw), client_id: c.id, created_at: new Date().toISOString() });
        return json(res, 200, { ok: true, account: view(a) }, session(a, b.remember !== false));
      });
    }
    if (route === 'POST /api/account/login') {
      if (limited(ip, 'acc-login', 10, 600e3)) throw fail(429, 'Troppi tentativi, attendi qualche minuto');
      const b = await readBody(req), id = String(b.id || '').trim().toLowerCase(), d = digitsOf(id);
      const a = store.rows('accounts').find(x => id.includes('@') ? x.email === id : d.length >= 6 && digitsOf(x.phone) === d);
      if (!a || !checkPw(String(b.password || ''), a.pass)) throw fail(401, 'Telefono, email o password errati');
      return json(res, 200, { ok: true, account: view(a) }, session(a, b.remember !== false));
    }
    if (route === 'POST /api/account/forgot') {
      if (limited(ip, 'acc-forgot', 5, 3600e3)) throw fail(429, 'Troppe richieste, riprova più tardi');
      const em = clean((await readBody(req)).email, 120).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(em)) throw fail(400, 'Inserisci un indirizzo email valido');
      const a = store.rows('accounts').find(x => x.email === em);
      // risposta sempre uguale: non si scopre quali email sono registrate
      if (a && !limited(ip, 'acc-forgot-' + em, 3, 3600e3)) {
        const host = req.headers.host || '', local = /^(localhost|127\.|192\.168\.|10\.)/.test(host);
        const link = (env.SITE_URL || (local ? 'http://' + host : 'https://www.vogliadiparrucchieri.shop')).replace(/\/$/, '') + '/account?reset=' + makeResetToken(a);
        try {
          const r = await sendPasswordReset(env, shop, a.email, a.name, link);
          if (!r.sent && env.NODE_ENV !== 'production') console.log('[recupero password, email non configurata] ' + link);
        } catch (e) { console.error('Recupero password: invio email non riuscito:', e.message); }
      }
      return json(res, 200, { ok: true });
    }
    if (route === 'POST /api/account/reset') {
      if (limited(ip, 'acc-reset', 10, 3600e3)) throw fail(429, 'Troppi tentativi, riprova più tardi');
      const b = await readBody(req), pw = String(b.password || '');
      if (pw.length < 8 || pw.length > 100) throw fail(400, 'La password deve avere almeno 8 caratteri');
      return store.lock(async () => {
        const a = readResetToken(store, b.token);
        if (!a) throw fail(400, 'Il link non è valido o è scaduto: richiedine uno nuovo.');
        await store.update('accounts', a.id, { pass: hashPw(pw) });
        return json(res, 200, { ok: true, account: view(a) }, session(a, true));
      });
    }
    if (route === 'POST /api/account/logout') return json(res, 200, { ok: true }, { 'Set-Cookie': ccookie('', 0) });
    if (route === 'PATCH /api/account/me') {
      const a = mine(); if (!a) throw fail(401, 'Accedi per modificare i tuoi dati');
      const { first, last, phone, email } = personal(await readBody(req));
      if (store.rows('accounts').some(x => x.id !== a.id && (digitsOf(x.phone) === digitsOf(phone) || (email && x.email === email)))) throw fail(409, 'Telefono o email già usati da un altro account');
      const row = await store.update('accounts', a.id, { name: first, surname: last, phone, email });
      return json(res, 200, { ok: true, account: view(row) });
    }
    {
      const am = /^\/api\/account\/appointments\/([\w-]+)$/.exec(url.pathname);
      if (am && (req.method === 'PATCH' || req.method === 'DELETE')) {
        const a0 = mine(); if (!a0) throw fail(401, 'Accedi per gestire i tuoi appuntamenti');
        if (limited(ip, 'acc-appt', 30, 3600e3)) throw fail(429, 'Troppe richieste, riprova più tardi');
        const body = req.method === 'PATCH' ? await readBody(req) : {};
        return store.lock(async () => {
          const ap = store.get('appointments', am[1]);
          if (!ap || ap.client_id !== a0.client_id) throw fail(404, 'Appuntamento non trovato');
          if (ap.status !== 'booked') throw fail(409, 'Questo appuntamento non si può più modificare');
          if (new Date(ap.date + 'T' + ap.time + ':00').getTime() < Date.now()) throw fail(409, 'L’appuntamento è già passato');
          const who = ap.client_name || (a0.name + ' ' + a0.surname);
          if (req.method === 'DELETE') {
            await store.update('appointments', ap.id, { status: 'cancelled', seen: true });
            await sendNow(
              notifyOwner(store, env, 'Appuntamento annullato dalla cliente', who + ' ha annullato l’appuntamento di ' + longDate(ap.date) + ' alle ' + ap.time + ' (' + ap.service_name + ').'),
              pushStaff(store, [ap.staff_id], 'Appuntamento annullato', who + ' · ' + ap.service_name + ' · ' + shortWhen(ap.date, ap.time)));
            return json(res, 200, { ok: true });
          }
          if (!validDate(body.date) || !validTime(body.time)) throw fail(400, 'Dati non validi');
          const horizon = new Date(); horizon.setDate(horizon.getDate() + 120);
          if (body.date < isoDate(new Date()) || body.date > isoDate(horizon)) throw fail(400, 'Data non prenotabile');
          const win = ap.category === 'laser' ? laserWindow(store, body.date) : undefined;
          if (win === null) throw fail(409, 'In questa data il laser non è disponibile, scegline un’altra');
          if (!freeSlots(store, ap.staff_id, body.date, ap.minutes || 30, win, ap.id).includes(body.time)) throw fail(409, 'Orario non più disponibile, scegline un altro');
          const before = longDate(ap.date) + ' ' + ap.time; // l'aggiornamento modifica "ap": il vecchio orario va letto prima
          await store.update('appointments', ap.id, { date: body.date, time: body.time, seen: false, reminder_email_sent: false, wa_sent: false });
          await sendNow(
            notifyOwner(store, env, 'Appuntamento spostato dalla cliente', who + ' ha spostato l’appuntamento (' + ap.service_name + ') da ' + before + ' a ' + longDate(body.date) + ' alle ' + body.time + '.'),
            pushStaff(store, [ap.staff_id], 'Appuntamento spostato', who + ' · ' + ap.service_name + ' · ora ' + shortWhen(body.date, body.time)));
          return json(res, 200, { ok: true });
        });
      }
    }
    throw fail(404, 'Non trovato');
  }
  if (route === 'POST /api/book') {
    if (limited(ip, 'book', 8, 3600e3)) throw fail(429, 'Troppe richieste, riprova più tardi');
    const b = await readBody(req);
    const accId = readToken(req, 'cid'), acc = accId ? store.get('accounts', accId) : null; // se sei collegato, i dati mancanti arrivano dal tuo account
    const first = clean(b.name || acc?.name, 40), last = clean(b.surname || acc?.surname, 40), phone = clean(b.phone || acc?.phone, 30), email = clean(b.email ?? acc?.email, 120).toLowerCase();
    const name = (first + ' ' + last).trim();
    if (first.length < 2 || last.length < 2 || phone.replace(/\D/g, '').length < 6) throw fail(400, 'Inserisci nome, cognome e telefono validi');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw fail(400, 'Inserisci un indirizzo email valido');
    if (!validDate(b.date) || !validTime(b.time) || !(CATS.includes(b.category) || b.category === 'laser')) throw fail(400, 'Dati non validi');
    const horizon = new Date(); horizon.setDate(horizon.getDate() + 120);
    if (b.date < isoDate(new Date()) || b.date > isoDate(horizon)) throw fail(400, 'Data non prenotabile');
    const note = clean(b.notes, 300);
    return store.lock(async () => {
      const win = b.category === 'laser' ? laserWindow(store, b.date) : undefined;
      if (win === null) throw fail(409, 'In questa data il laser non è disponibile, scegline un’altra');
      // "any" = primo operatore libero in quell'orario
      const pick = eligible(store, b.category, b.service_name, String(b.staff_id || 'any'))
        .find(({ svc, st }) => freeSlots(store, st.id, b.date, svc.minutes || 30, win).includes(b.time));
      if (!pick) throw fail(409, 'Orario non più disponibile, scegline un altro');
      const { svc, st } = pick;
      const digits = normPhone(phone);
      let c = store.rows('clients').find(x => normPhone(x.phone) === digits);
      // lo stesso servizio non si può prenotare più volte nella stessa settimana (servizi diversi sì)
      if (c) {
        const wk = d => { const x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return isoDate(x); };
        const key = svc.category + '|' + svc.name.trim().toLowerCase();
        if (store.rows('appointments').some(x => x.client_id === c.id && ['booked', 'done'].includes(x.status) && x.category + '|' + String(x.service_name).trim().toLowerCase() === key && wk(x.date) === wk(b.date)))
          throw fail(422, 'Hai già prenotato "' + svc.name + '" in questa settimana. Lo stesso servizio si può prenotare una sola volta a settimana: scegli un altro servizio oppure un’altra settimana.');
      }
      if (!c) c = await store.insert('clients', { id: uid(), name, phone, email, birthday: '', notes: 'Cliente da prenotazione online', created_at: new Date().toISOString() });
      else if (email && !c.email) await store.update('clients', c.id, { email });
      if (acc && acc.client_id !== c.id) await store.update('accounts', acc.id, { client_id: c.id });
      const code = bookingCode();
      await store.insert('appointments', {
        id: uid(), client_id: c.id, client_name: c.name, staff_id: st.id, service_id: svc.id, service_name: svc.name,
        category: svc.category, price: svc.price, minutes: svc.minutes || 30, date: b.date, time: b.time,
        status: 'booked', source: 'online', notes: note, seen: false, from_sub: false, wa_sent: false, reminder_email_sent: false,
        booking_code: code, created_at: new Date().toISOString(),
      });
      await sendNow(
        notifyOwner(store, env, 'Nuova prenotazione online', name + ' (' + phone + ') ha prenotato ' + svc.name + ' con ' + st.name + ' per ' + longDate(b.date) + ' alle ' + b.time + '.'),
        pushStaff(store, [st.id], 'Nuova prenotazione', name + ' · ' + svc.name + ' con ' + st.name + ' · ' + shortWhen(b.date, b.time)));
      return json(res, 200, { ok: true, code, staff: st.name, price: svc.price, minutes: svc.minutes || 30 });
    });
  }

  /* --- login --- */
  if (route === 'GET /api/login-state') {
    const a = findAdmin(store, url.searchParams.get('username'));
    return json(res, 200, { needsSetup: !!a && !a.pass && !env['PASS_' + a.username] });
  }
  if (route === 'POST /api/login') {
    if (limited(ip, 'login', 10, 600e3)) throw fail(429, 'Troppi tentativi, attendi qualche minuto');
    const b = await readBody(req);
    const a = findAdmin(store, b.username);
    if (!a || typeof b.password !== 'string') throw fail(401, 'Account o password errati');
    if (!a.pass) {
      const preset = env['PASS_' + a.username];
      if (preset ? b.password !== preset : b.password.length < 8) throw fail(400, preset ? 'Password errata' : 'Scegli una password di almeno 8 caratteri');
      await store.update('admins', a.id, { pass: hashPw(b.password) });
    } else if (!checkPw(b.password, a.pass)) throw fail(401, 'Account o password errati');
    return json(res, 200, { ok: true, role: roleOf(a) }, { 'Set-Cookie': cookie(makeToken(a.username), 14 * 86400) });
  }
  if (route === 'POST /api/logout') return json(res, 200, { ok: true }, { 'Set-Cookie': cookie('', 0) });

  /* --- area riservata --- */
  const username = readToken(req);
  const admin = username && store.get('admins', username);
  const role = admin ? roleOf(admin) : null;
  if (url.pathname.startsWith('/api/admin') || route === 'GET /api/me') {
    if (!admin) throw fail(401, 'Non autorizzato');
    if (req.method !== 'GET' && (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host)) throw fail(403, 'Origine non consentita');
  }
  if (route === 'GET /api/me') return json(res, 200, { username: admin.username, staff_id: admin.staff_id, role });
  if (role === 'dipendente') { // i dipendenti: solo appuntamenti (e la propria password)
    const okRoute = route === 'GET /api/admin/bootstrap' || url.pathname.startsWith('/api/admin/push/') || route === 'POST /api/admin/password' || route === 'POST /api/admin/clients'
      || /^(POST|PATCH) \/api\/admin\/appointments(\/[\w-]+)?$/.test(route);
    if (!okRoute) throw forbid();
  }

  if (route === 'GET /api/admin/bootstrap') return json(res, 200, bootstrapFor(store, admin, shop, env));
  // notifiche push di questo dispositivo
  if (route === 'GET /api/admin/push/key') return json(res, 200, { key: (await push.vapidKeys(store)).publicKey });
  if (route === 'POST /api/admin/push/subscribe') {
    const b = await readBody(req, 1e4), dev = await push.subscribe(store, admin.username, b);
    const sent = b.test ? await push.sendOne(store, env, dev, { title: 'Avvisi attivati', body: 'Riceverai le prenotazioni anche ad app chiusa.', url: (role === 'owner' ? '/owner' : '/admin') + '/appuntamenti' }) : undefined;
    return json(res, 200, { ok: true, sent });
  }
  if (route === 'POST /api/admin/push/unsubscribe') {
    await push.unsubscribe(store, (await readBody(req, 1e4)).endpoint);
    return json(res, 200, { ok: true });
  }
  if (route === 'PUT /api/admin/shop') {
    const b = await readBody(req), v = { ...shop };
    for (const k of ['name', 'tagline', 'city', 'address', 'phone', 'email', 'notify_email', 'currency']) if (typeof b[k] === 'string') v[k] = clean(b[k], 120);
    if (typeof b.whatsapp === 'string') v.whatsapp = b.whatsapp.replace(/\D/g, '').slice(0, 20);
    for (const k of ['instagram', 'facebook', 'maps']) if (typeof b[k] === 'string') v[k] = /^https:\/\/[^\s<>"']+$/.test(b[k].trim()) ? b[k].trim().slice(0, 300) : '';
    for (const k of ['wa_template', 'bd_template']) if (typeof b[k] === 'string') v[k] = clean(b[k], 500);
    for (const k of ['subPrice', 'subUses', 'reminder_hour', 'slot_step']) if (b[k] !== undefined) v[k] = coerce('n', b[k]);
    if (Array.isArray(b.hours) && b.hours.length === 7)
      v.hours = b.hours.map(h => ({ closed: !!h.closed, open: validTime(h.open) ? h.open : '09:00', close: validTime(h.close) ? h.close : '19:30' }));
    if (Array.isArray(b.closures)) v.closures = b.closures.filter(c => validDate(c.date)).slice(0, 200).map(c => ({ date: c.date, label: clean(c.label, 60) }));
    if (Array.isArray(b.openings)) v.openings = b.openings.filter(o => validDate(o.date) && validTime(o.open) && validTime(o.close) && toMin(o.close) > toMin(o.open)).slice(0, 200).map(o => ({ date: o.date, open: o.open, close: o.close, label: clean(o.label, 60) }));
    await store.update('settings', 'shop', { value: v });
    return json(res, 200, { ok: true });
  }
  if (route === 'POST /api/admin/upload') {
    const b = await readBody(req, 9e6);
    return json(res, 200, { url: await upload(store, b.dataUrl) });
  }
  if (route === 'POST /api/admin/password') {
    const b = await readBody(req);
    if (!checkPw(String(b.old || ''), admin.pass) || String(b.new || '').length < 8) throw fail(400, 'Password attuale errata o nuova troppo corta (min. 8)');
    await store.update('admins', admin.id, { pass: hashPw(b.new) });
    return json(res, 200, { ok: true });
  }
  if (route === 'POST /api/admin/reminders/run') {
    const b = await readBody(req);
    return json(res, 200, await sendReminders(store, env, validDate(b.date) ? b.date : undefined));
  }
  // email libere ai clienti (schermata "Email")
  if (route === 'POST /api/admin/email/preview') {
    const b = await readBody(req);
    return json(res, 200, { html: campaignHtml(shop, String(b.message || '').slice(0, 5000) || ' ', { name: 'Maria Rossi' }) });
  }
  if (route === 'POST /api/admin/email/send') {
    if (limited(ip, 'mail', 30, 600e3)) throw fail(429, 'Troppi invii, attendi qualche minuto');
    const b = await readBody(req);
    const clientIds = Array.isArray(b.clientIds) ? b.clientIds.map(String) : [];
    return json(res, 200, await sendCampaign(store, env, { subject: b.subject, message: b.message, clientIds, testTo: b.testTo ? String(b.testTo).trim() : '' }));
  }
  // dati di prova (solo owner): 50 clienti con appuntamenti passati/futuri e abbonamenti
  if (route === 'POST /api/admin/test-data') {
    if (role !== 'owner') throw forbid();
    const b = await readBody(req);
    if (b.action === 'remove') return json(res, 200, { removed: await removeTestData(store) });
    return json(res, 200, { created: await createTestData(store) });
  }

  // accesso di un dipendente (creato dal titolare o dall'owner)
  const am = /^\/api\/admin\/staff\/([\w-]+)\/account$/.exec(url.pathname);
  if (am && (req.method === 'PUT' || req.method === 'DELETE')) {
    const st = store.get('staff', am[1]);
    if (!st) throw fail(404, 'Non trovato');
    if (!teamIds(store, admin).includes(st.id) || (role === 'titolare' && st.id === admin.staff_id)) throw forbid();
    if (st.is_owner) throw fail(400, 'Gli accessi dei titolari non si gestiscono da qui');
    const acc = store.rows('admins').find(a => a.staff_id === st.id && roleOf(a) === 'dipendente');
    if (req.method === 'DELETE') { if (acc) await store.remove('admins', acc.id); return json(res, 200, { ok: true }); }
    const b = await readBody(req), u = String(b.username || '').trim(), pw = String(b.password || '');
    if (!/^[A-Za-z0-9_.-]{3,30}$/.test(u)) throw fail(400, 'Account: 3-30 caratteri (lettere, numeri, . _ -)');
    if (store.rows('admins').some(a => a.id !== acc?.id && a.username.toLowerCase() === u.toLowerCase())) throw fail(400, 'Questo nome account è già usato');
    if ((!acc || !acc.pass || pw) && pw.length < 8) throw fail(400, 'Password di almeno 8 caratteri');
    const pass = pw ? hashPw(pw) : acc.pass;
    if (acc) await store.remove('admins', acc.id);
    await store.insert('admins', { id: u, username: u, pass, staff_id: st.id, role: 'dipendente' });
    return json(res, 200, { ok: true });
  }

  // riordino dei servizi di un operatore
  if (route === 'POST /api/admin/services-order') {
    const b = await readBody(req);
    if (role === 'dipendente' || !teamIds(store, admin).includes(b.staff_id) || !Array.isArray(b.ids)) throw forbid();
    const own = new Set(store.rows('services').filter(v => v.staff_id === b.staff_id).map(v => v.id));
    const ids = b.ids.filter(i => own.has(i));
    return store.lock(async () => {
      const list = [...svcOrder(store).filter(i => !own.has(i) || !ids.includes(i)).filter(i => !own.has(i)), ...ids];
      if (store.get('settings', 'svorder')) await store.update('settings', 'svorder', { value: { list } });
      else await store.insert('settings', { id: 'svorder', value: { list } });
      return json(res, 200, { ok: true });
    });
  }

  // assenze / orari bloccati (titolari e owner)
  if (route === 'POST /api/admin/blocks') {
    const b = await readBody(req);
    if (!store.get('staff', b.staff_id)) throw fail(400, 'Scegli la persona');
    if (!teamIds(store, admin).includes(b.staff_id)) throw forbid();
    if (!validDate(b.from_date) || !validDate(b.to_date) || b.to_date < b.from_date) throw fail(400, 'Date non valide');
    const part = !!(b.from_time || b.to_time);
    if (part && (!validTime(b.from_time) || !validTime(b.to_time) || toMin(b.to_time) <= toMin(b.from_time))) throw fail(400, 'Orari non validi: l’ora di fine deve essere dopo quella di inizio');
    const row = { id: uid(), staff_id: b.staff_id, from_date: b.from_date, to_date: b.to_date, from_time: part ? b.from_time : '', to_time: part ? b.to_time : '', label: clean(b.label, 80) };
    return store.lock(async () => { await saveBlocks(store, [...blocksOf(store), row]); return json(res, 200, { row }); });
  }
  const bm = /^DELETE \/api\/admin\/blocks\/([\w-]+)$/.exec(route);
  if (bm) {
    const cur = blocksOf(store).find(x => x.id === bm[1]);
    if (!cur) throw fail(404, 'Non trovato');
    if (!teamIds(store, admin).includes(cur.staff_id)) throw forbid();
    return store.lock(async () => { await saveBlocks(store, blocksOf(store).filter(x => x.id !== bm[1])); return json(res, 200, { ok: true }); });
  }

  // laser: giornate aperte, zone e prezzi (titolari e owner)
  if (route === 'PUT /api/admin/laser') {
    const b = await readBody(req);
    return store.lock(async () => {
      const value = cleanLaser(store, b, laserOf(store));
      if (store.get('settings', 'laser')) await store.update('settings', 'laser', { value });
      else await store.insert('settings', { id: 'laser', value });
      return json(res, 200, { ok: true });
    });
  }

  // CRUD generico
  const m = /^\/api\/admin\/(\w+)(?:\/([\w-]+))?$/.exec(url.pathname);
  if (m && FIELDS[m[1]]) {
    const table = m[1], id = m[2];
    if (req.method === 'POST' && !id) {
      const row = pick(table, await readBody(req));
      if (table === 'services' && !row.price_max) delete row.price_max; // senza prezzo massimo non tocca la colonna
      if (role === 'dipendente' && table === 'appointments') row.staff_id = admin.staff_id;
      if (table === 'staff') { if (role === 'titolare') row.boss_id = admin.staff_id; row.is_owner = false; }
      if ((table === 'subscriptions' || table === 'purchases') && role !== 'owner' && row.staff_id === undefined) row.staff_id = admin.staff_id;
      for (const k of REQUIRED[table]) if (row[k] === undefined || row[k] === '') throw fail(400, 'Campo mancante: ' + k);
      authorize(store, admin, table, 'POST', null, row);
      if (table === 'appointments' && row.status !== 'cancelled') assertOpen(store, row.date, row.category);
      const defaults = {
        staff: { role: '', bio: '', photo: '', active: true, is_owner: false, boss_id: '', sort: store.rows('staff').length + 1 },
        services: { price: 0, minutes: 30, active: true },
        clients: { phone: '', email: '', birthday: '', notes: '' },
        appointments: { client_id: '', client_name: '', service_id: '', service_name: '', category: 'uomo', price: 0, minutes: 30, status: 'booked', source: 'admin', notes: '', seen: true, from_sub: false, wa_sent: false, reminder_email_sent: false, booking_code: '' },
        subscriptions: { staff_id: '', price: 0, total: 4, uses: [] },
        purchases: { staff_id: '', price: 0 },
        gallery: { caption: '', sort: store.rows('gallery').length + 1 },
      }[table];
      const full = { id: uid(), ...defaults, ...row, created_at: new Date().toISOString() };
      if (table === 'appointments' && role === 'dipendente') { delete row.price; full.price = store.get('services', full.service_id)?.price || 0; full.from_sub = false; }
      if (table === 'appointments' && full.client_id) full.client_name = store.get('clients', full.client_id)?.name || full.client_name;
      await store.insert(table, full);
      if (table === 'staff' && full.boss_id) await copyServices(store, full.boss_id, full.id);
      return json(res, 200, { row: role === 'dipendente' ? { ...full, price: undefined } : full });
    }
    if (req.method === 'PATCH' && id) {
      const patch = pick(table, await readBody(req));
      if (!store.get(table, id)) throw fail(404, 'Non trovato');
      if (table === 'services' && patch.price_max === 0 && !store.get(table, id).price_max) delete patch.price_max;
      if (table === 'staff' && role !== 'owner') delete patch.boss_id;
      if (table === 'appointments' && patch.date && patch.date !== store.get(table, id).date && (patch.status || store.get(table, id).status) !== 'cancelled') assertOpen(store, patch.date, patch.category || store.get(table, id).category);
      if (role === 'dipendente') {
        delete patch.price; delete patch.from_sub;
        if (patch.staff_id !== undefined) patch.staff_id = admin.staff_id;
        if (patch.service_id) patch.price = store.get('services', patch.service_id)?.price || 0;
      }
      authorize(store, admin, table, 'PATCH', id, patch);
      const old = table === 'appointments' ? { ...store.get(table, id) } : null;
      const row = await store.update(table, id, patch);
      // spostamenti e annullamenti fatti dal gestionale: avvisa i colleghi interessati
      if (old) {
        const cancelled = row.status === 'cancelled' && old.status !== 'cancelled';
        const moved = row.status === 'booked' && old.status === 'booked' && (row.date !== old.date || row.time !== old.time || row.staff_id !== old.staff_id);
        if (cancelled || moved) await sendNow(pushStaff(store, [old.staff_id, row.staff_id], cancelled ? 'Appuntamento annullato' : 'Appuntamento spostato',
          (row.client_name || 'Cliente') + ' · ' + row.service_name + ' · ' + (moved ? 'ora ' : '') + shortWhen(row.date, row.time), admin.username));
      }
      return json(res, 200, { row: role === 'dipendente' ? { ...row, price: undefined } : row });
    }
    if (req.method === 'DELETE' && id) {
      authorize(store, admin, table, 'DELETE', id, {});
      if (table === 'staff') {
        const s = store.get('staff', id);
        if (s?.is_owner) throw fail(400, 'I titolari non si possono eliminare');
        if (store.rows('appointments').some(a => a.staff_id === id)) throw fail(400, 'Ha appuntamenti: disattivalo invece di eliminarlo');
        for (const sv of store.rows('services').filter(x => x.staff_id === id)) await store.remove('services', sv.id);
        for (const ac of store.rows('admins').filter(x => x.staff_id === id && roleOf(x) === 'dipendente')) await store.remove('admins', ac.id);
      }
      if (!(await store.remove(table, id))) throw fail(404, 'Non trovato');
      return json(res, 200, { ok: true });
    }
  }
  throw fail(404, 'Non trovato');
}

/* ---------- file statici ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8' };
const GZ = new Map(); // risposte già compresse (per ETag)
const COMPRESSIBLE =/^(text\/|application\/(xml|json|javascript)|image\/svg)/;
function serve(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/admin' || p === '/owner') p += '/';
  if (p.endsWith('/')) p += 'index.html';
  else if (!path.extname(p)) p += '.html';
  const f = path.join(PUBLIC, path.normalize(p));
  if (!f.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (e, buf) => {
    if (e) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return fs.readFile(path.join(PUBLIC, '404.html'), (e2, page) => res.end(e2 ? '<meta charset=utf-8><h1>404</h1><p>Pagina non trovata.</p><a href="/">Torna alla home</a>' : page));
    }
    const ext = path.extname(f), type = MIME[ext] || 'application/octet-stream';
    const cache = p.startsWith('/uploads/') ? 'public, max-age=86400' : p.startsWith('/assets/img/') ? 'public, max-age=86400, stale-while-revalidate=604800' : 'no-cache';
    const etag = '"' + crypto.createHash('md5').update(buf).digest('hex') + '"';
    const hdr = {
      'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': cache, ETag: etag, Vary: 'Accept-Encoding',
      ...(p.startsWith('/admin') || p.startsWith('/owner') ? { 'X-Robots-Tag': 'noindex' } : {}),
    };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, hdr); return res.end(); }
    let body = buf;
    if (COMPRESSIBLE.test(type) && buf.length > 1024 && /gzip/.test(req.headers['accept-encoding'] || '')) {
      if (!GZ.has(etag)) { if (GZ.size > 200) GZ.clear(); GZ.set(etag, zlib.gzipSync(buf, { level: 9 })); }
      body = GZ.get(etag); hdr['Content-Encoding'] = 'gzip';
    }
    hdr['Content-Length'] = body.length;
    res.writeHead(200, hdr);
    res.end(body);
  });
}

/* ---------- avvio ---------- */
const ON_VERCEL = !!env.VERCEL;
async function openStore() {
  const store = await createStore(env, path.join(__dirname, 'data'));
  await seed(store);
  initSecret(store);
  return store;
}
async function handle(store, req, res) {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && !(req.headers['content-type'] || '').includes('application/json')) throw fail(415, 'Content-Type non valido');
      return await api(store, req, res, url);
    }
    serve(req, res, url);
  } catch (e) {
    if (!e.code) console.error(e);
    json(res, e.code || 500, { error: e.code ? e.message : 'Errore del server' });
  }
}

if (ON_VERCEL) {
  // Serverless: ogni richiesta rilegge i dati da Supabase (le istanze non condividono la memoria).
  module.exports = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith('/api/')) return serve(req, res, url);
    try {
      if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) throw fail(500, 'Database non configurato: imposta SUPABASE_URL e SUPABASE_SERVICE_KEY su Vercel');
      if (url.pathname === '/api/cron/reminders') {
        if (env.CRON_SECRET && req.headers.authorization !== 'Bearer ' + env.CRON_SECRET) throw fail(401, 'Non autorizzato');
        const store = await openStore();
        return json(res, 200, env.RESEND_API_KEY ? await sendReminders(store, env) : { configured: false });
      }
      const store = await openStore();
      return await handle(store, req, res);
    } catch (e) {
      if (!e.code) console.error(e);
      json(res, e.code || 500, { error: e.code ? e.message : 'Errore del server' });
    }
  };
} else {
  (async () => {
    const store = await openStore();
    http.createServer((req, res) => handle(store, req, res)).listen(PORT, HOST, () => {
      const h = HOST === '0.0.0.0' ? 'localhost' : HOST;
      console.log(`Database:   ${store.adapter}\nSito:       http://${h}:${PORT}\nGestionale: http://${h}:${PORT}/admin\nOwner:      http://${h}:${PORT}/owner`);
    });
    startScheduler(store, env);
    process.on('SIGINT', () => { store.flush(); process.exit(0); });
    process.on('SIGTERM', () => { store.flush(); process.exit(0); });
  })().catch(e => { console.error('Avvio fallito:', e.message); if (/column|boss_id|role|booking_code/i.test(e.message)) console.error('→ Esegui di nuovo supabase/schema.sql nello SQL Editor di Supabase (aggiunge le nuove colonne).'); process.exit(1); });
}
