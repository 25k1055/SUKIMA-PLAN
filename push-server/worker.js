/* Agenda & Acta 通知サーバー（Cloudflare Workers）
 *   アプリが送ってきた「通知する時刻の一覧」を預かり、毎分の定期実行で時刻が来たものを Web Push で送ります。
 *   保存先は Workers KV（無料枠で足ります）。外部ライブラリは使っていません。
 *
 *   POST   /sub    {cid, sub}     プッシュ購読を登録
 *   DELETE /sub?cid=              登録を削除
 *   POST   /sync   {cid, items}   通知予定の一覧を丸ごと置き換え
 *   POST   /test   {cid}          その場でテスト通知
 *   GET    /vapid                 公開鍵
 */
const enc = new TextEncoder();

/* ---------- 小さな道具 ---------- */
const b64u = (u8) => {
  let s = '';
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const unb64u = (t) => {
  t = t.replace(/-/g, '+').replace(/_/g, '/');
  while (t.length % 4) t += '=';
  const r = atob(t), u = new Uint8Array(r.length);
  for (let i = 0; i < r.length; i++) u[i] = r.charCodeAt(i);
  return u;
};
const concat = (...a) => {
  const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
  let p = 0;
  for (const x of a) { o.set(x, p); p += x.length; }
  return o;
};
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}

/* ---------- Web Push 暗号化（RFC 8291, aes128gcm） ---------- */
export async function encryptPayload(p256dhB64, authB64, plaintext) {
  const ua = unb64u(p256dhB64), auth = unb64u(authB64);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));            // 65 bytes
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(auth, secret, concat(enc.encode('WebPush: info\0'), ua, asPub), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(plaintext, new Uint8Array([2]))));
  // 先頭: salt(16) + レコードサイズ 4096(4) + 鍵ID長(1) + 送信側公開鍵(65)
  return concat(salt, new Uint8Array([0, 0, 0x10, 0, 65]), asPub, body);
}

/* ---------- VAPID（RFC 8292） ---------- */
export async function vapidJWT(env, aud) {
  const key = await crypto.subtle.importKey('jwk', JSON.parse(env.VAPID_PRIVATE_JWK), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT || 'mailto:admin@example.com' })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + claims)));
  return head + '.' + claims + '.' + b64u(sig);
}

export async function sendPush(env, sub, payload) {
  const body = await encryptPayload(sub.keys.p256dh, sub.keys.auth, enc.encode(JSON.stringify(payload)));
  const jwt = await vapidJWT(env, new URL(sub.endpoint).origin);
  return fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '3600',
      Urgency: 'high',
    },
    body,
  });
}

/* ---------- 入力チェック ---------- */
// 登録できる送信先は、主要ブラウザのプッシュサービスだけ
const PUSH_HOST = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+(\.[a-z0-9-]+)*\.push\.apple\.com|[a-z0-9-]+(\.[a-z0-9-]+)*\.notify\.windows\.com)$/i;
const CID = /^[A-Za-z0-9]{16,128}$/;
const str = (v, n) => String(v == null ? '' : v).slice(0, n);

function checkSub(sub) {
  if (!sub || typeof sub.endpoint !== 'string' || !sub.keys) throw new Error('bad subscription');
  const u = new URL(sub.endpoint);
  if (u.protocol !== 'https:' || !PUSH_HOST.test(u.hostname)) throw new Error('unsupported push service');
  if (typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string') throw new Error('bad keys');
  return { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
}
function cleanItems(items, now) {
  if (!Array.isArray(items)) throw new Error('bad items');
  return items
    .filter((i) => i && Number.isFinite(i.t) && i.t > now && i.t < now + 15 * 864e5)
    .slice(0, 300)
    .map((i) => ({
      t: Math.floor(i.t),
      title: str(i.title, 80),
      body: str(i.body, 160),
      tag: str(i.tag, 64),
      url: String(i.url || '').startsWith('./') ? str(i.url, 200) : './ai_project.html',
    }));
}

/* ---------- HTTP ---------- */
export async function handle(req, env) {
  const url = new URL(req.url);
  const cors = {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  try {
    const read = async () => {
      const text = await req.text();
      if (text.length > 300000) throw new Error('too large');
      return JSON.parse(text || '{}');
    };
    if (url.pathname === '/' ) return json({ ok: true, name: 'sukima-push' });
    if (url.pathname === '/vapid') return json({ key: env.VAPID_PUBLIC });

    if (url.pathname === '/sub' && req.method === 'POST') {
      const b = await read();
      if (!CID.test(b.cid || '')) throw new Error('bad cid');
      const sub = checkSub(b.sub);
      const old = await env.KV.get('c:' + b.cid, 'json');
      await env.KV.put('c:' + b.cid, JSON.stringify({ sub, q: old ? old.q : [], at: Date.now() }));
      const idx = (await env.KV.get('idx', 'json')) || [];
      if (!idx.includes(b.cid)) { idx.push(b.cid); await env.KV.put('idx', JSON.stringify(idx)); }
      return json({ ok: true });
    }
    if (url.pathname === '/sub' && req.method === 'DELETE') {
      const cid = url.searchParams.get('cid') || '';
      if (!CID.test(cid)) throw new Error('bad cid');
      await env.KV.delete('c:' + cid);
      const idx = ((await env.KV.get('idx', 'json')) || []).filter((x) => x !== cid);
      await env.KV.put('idx', JSON.stringify(idx));
      return json({ ok: true });
    }
    if (url.pathname === '/sync' && req.method === 'POST') {
      const b = await read();
      if (!CID.test(b.cid || '')) throw new Error('bad cid');
      const rec = await env.KV.get('c:' + b.cid, 'json');
      if (!rec) return json({ error: 'not subscribed' }, 404);
      rec.q = cleanItems(b.items, Date.now());
      await env.KV.put('c:' + b.cid, JSON.stringify(rec));
      return json({ ok: true, n: rec.q.length });
    }
    if (url.pathname === '/test' && req.method === 'POST') {
      const b = await read();
      if (!CID.test(b.cid || '')) throw new Error('bad cid');
      const rec = await env.KV.get('c:' + b.cid, 'json');
      if (!rec) return json({ error: 'not subscribed' }, 404);
      const r = await sendPush(env, rec.sub, { title: 'Agenda & Acta', body: 'サーバーからの通知テストです', tag: 'test', url: './ai_project.html' });
      return json({ ok: r.ok, status: r.status }, r.ok ? 200 : 502);
    }
    return json({ error: 'not found' }, 404);
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 400);
  }
}

/* ---------- 毎分: 時刻が来た通知を送る ---------- */
export async function runDue(env, now = Date.now()) {
  const idx = (await env.KV.get('idx', 'json')) || [];
  const keep = [];
  let changed = false;
  for (const cid of idx) {
    const rec = await env.KV.get('c:' + cid, 'json');
    if (!rec) { changed = true; continue; }
    const due = rec.q.filter((i) => i.t <= now && i.t > now - 15 * 60e3);   // 15分以上前のものは送らない
    const rest = rec.q.filter((i) => i.t > now);
    if (rest.length !== rec.q.length) { rec.q = rest; await env.KV.put('c:' + cid, JSON.stringify(rec)); }   // 先に消してから送る（二重送信を避ける）
    let alive = true;
    for (const it of due) {
      try {
        const r = await sendPush(env, rec.sub, { title: it.title, body: it.body, tag: it.tag, url: it.url });
        if (r.status === 404 || r.status === 410) { alive = false; break; }   // 端末側で購読が失効
      } catch (_) { /* 次の分で他の通知は続行 */ }
    }
    if (alive) keep.push(cid);
    else { await env.KV.delete('c:' + cid); changed = true; }
  }
  if (changed) await env.KV.put('idx', JSON.stringify(keep));
}

export default {
  fetch: (req, env) => handle(req, env),
  scheduled: (event, env, ctx) => { ctx.waitUntil(runDue(env)); },
};
