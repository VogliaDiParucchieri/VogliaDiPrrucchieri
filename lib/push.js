// Notifiche push (arrivano anche ad app chiusa): standard Web Push, senza dipendenze.
// Cifratura RFC 8291 (aes128gcm) e firma VAPID RFC 8292. Chiavi e dispositivi stanno nella tabella "settings".
const crypto = require('crypto');

const b64 = buf => Buffer.from(buf).toString('base64url');
const unb64 = s => Buffer.from(String(s || ''), 'base64url');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
// solo i servizi push dei browser: il server non deve chiamare indirizzi a piacere
const HOSTS = /^(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/;
const rowId = endpoint => 'push-' + crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 32);

async function vapidKeys(store) {
  let row = store.get('settings', 'vapid');
  if (!row) {
    const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
    const value = { publicKey: b64(ecdh.getPublicKey()), privateKey: b64(ecdh.getPrivateKey()) };
    row = await store.lock(async () => store.get('settings', 'vapid') || store.insert('settings', { id: 'vapid', value }));
  }
  return row.value;
}

function encrypt(payload, p256dh, auth, salt = crypto.randomBytes(16), ecdh) {
  if (!ecdh) { ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys(); }
  const ua = unb64(p256dh), as = ecdh.getPublicKey();
  const ikm = hmac(hmac(unb64(auth), ecdh.computeSecret(ua)), Buffer.concat([Buffer.from('WebPush: info\0'), ua, as, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, 'Content-Encoding: aes128gcm\0\x01').subarray(0, 16);
  const nonce = hmac(prk, 'Content-Encoding: nonce\0\x01').subarray(0, 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(5); head.writeUInt32BE(4096, 0); head[4] = as.length;
  return Buffer.concat([salt, head, as, body]);
}

function vapidHeader(endpoint, keys, subject) {
  const pub = unb64(keys.publicKey);
  const key = crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: keys.privateKey, x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33, 65)) } });
  const part = o => b64(JSON.stringify(o));
  const data = part({ typ: 'JWT', alg: 'ES256' }) + '.' + part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject });
  const sig = crypto.sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${data}.${b64(sig)}, k=${keys.publicKey}`;
}

// salva il dispositivo di un account del gestionale
async function subscribe(store, user, sub) {
  const endpoint = String(sub?.endpoint || ''), p256dh = String(sub?.keys?.p256dh || ''), auth = String(sub?.keys?.auth || '');
  let u; try { u = new URL(endpoint); } catch { }
  if (!u || u.protocol !== 'https:' || !HOSTS.test(u.hostname) || endpoint.length > 1000 || unb64(p256dh).length !== 65 || unb64(auth).length !== 16)
    throw Object.assign(new Error('Dispositivo non valido'), { code: 400 });
  const id = rowId(endpoint), value = { endpoint, p256dh, auth, user }, cur = store.get('settings', id);
  if (!cur) await store.insert('settings', { id, value });
  else if (cur.value.user !== user || cur.value.p256dh !== p256dh || cur.value.auth !== auth) await store.update('settings', id, { value });
  return value;
}
const unsubscribe = (store, endpoint) => store.remove('settings', rowId(String(endpoint || '')));
const devices = store => store.rows('settings').filter(r => r.id.startsWith('push-')).map(r => r.value);

// invia a un dispositivo; se non esiste più (app disinstallata, permesso tolto) lo dimentica. Non lancia mai errori.
async function sendOne(store, env, dev, msg) {
  try {
    const keys = await vapidKeys(store);
    const subject = /^https:\/\//.test(env.SITE_URL || '') ? env.SITE_URL : 'https://www.vogliadiparrucchieri.shop';
    const r = await fetch(dev.endpoint, {
      method: 'POST', body: encrypt(JSON.stringify(msg), dev.p256dh, dev.auth), signal: AbortSignal.timeout(5000),
      headers: { Authorization: vapidHeader(dev.endpoint, keys, subject), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' },
    });
    if (r.status === 404 || r.status === 410) await unsubscribe(store, dev.endpoint);
    else if (!r.ok) console.error('Notifica push:', r.status, (await r.text()).slice(0, 200));
    return r.ok;
  } catch (e) { console.error('Notifica push:', e.message); return false; }
}

module.exports = { vapidKeys, subscribe, unsubscribe, devices, sendOne, encrypt };
