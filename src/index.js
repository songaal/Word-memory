import { FREQ_WORDS } from './freq.js';
// Cloudflare Worker entry point for Word Story.
// Static files in public/ are served first; anything else reaches this worker.
//
// POST   /api/auth/login   { idToken }  → verifies a Google ID token, returns { session, user }
// POST   /api/auth/logout               → ends the session
// GET    /api/me                        → current user
// GET    /api/words                     → { cards, seed, updatedAt } for the signed-in user
// PUT    /api/words        { v:2, items, meta } → saves the changed words / stories (see the Words section)
// GET    /api/lookup?word=              → dictionary entry (no sign-in needed)
// GET/PUT/DELETE /api/video/transcript?v=   GET/PUT /api/video/translations?v=   GET/PUT /api/video/history  (signed in)
// GET    /api/settings                  → { translateKey, aiProvider, openaiKey/Model, geminiKey/Model, claudeKey/Model } for the signed-in user
// PUT    /api/settings     { translateKey, aiProvider, openaiKey/Model, geminiKey/Model, claudeKey/Model } → saves the user's settings
//
// Auth: /api/me and /api/words send "Authorization: Bearer <session>".
// Storage (KV binding WORDS):
//   wm:sess:<session>  → { sub, email, name, picture }   (expires after 60 days)
//   wm:w:<sub>:<k>     → one word ('c:<word>') or story ('s:<id>') {u, v | deleted}; wm:wmeta:<sub> → {rev, seed, log, history}
//                        (the old single value wm:words:<sub> is only read: the base the per-item keys override)
//   wm:settings:<sub>  → { translateKey, aiProvider, openaiKey/Model, geminiKey/Model, claudeKey/Model }   (the user's own Google Translate / OpenAI keys)
//   wm:email:<email>   → the Google account behind that address (set at Google sign-in / app start)
//   wm:totp:<sub>      → authenticator-app secret {secret, lastStep, created}; wm:totpPending:<sub> during setup;
//   wm:totpTry:<email> → wrong sign-in tries (10 minutes)
//   wm:journal:<sub>:<id> → one journal entry (old single value wm:journal:<sub> is still read)
//   wm:inbox:<sub>     → journal entries other users shared with this user {items:[{id, at, from:{name,email}, entries:[{at,html}], status:new|accepted|declined, doneAt?}]}
//                        (newest first, max 100). POST /api/share {email, entries} adds one; GET /api/inbox lists them (no html);
//                        POST /api/inbox/accept {id} → {entries} once (then "used", 409); POST /api/inbox/decline {id}
//   wm:note:<word>     → shared notes on a word (anyone signed in can edit) {text, at, by, history:[{at, by, text}]}
//   wm:bible:<sub>:…   → the user's Bible translations: the uploaded zips as they are + an index (src/bible.js)
//   wm:extra:<sub>     → saved sentences + video test results + Repeat tab + Bible read marks {sentences:[…], vtests:[…], paused, rstories:[…], rtries:[…], bread:{}, updatedAt} (merged per item)
//   wm:dict3:<word>    → cached dictionary entry (90 days; "not found" for 1 day)
//   wm:vt:<videoId>    → video transcript {sentences:[{text,start,end}], source} (shared by video, 1 year)
//   wm:vtr:<videoId>   → Korean translations of that transcript {index: text} (1 year)
//   wm:vhist:<sub>     → the user's recent videos [{videoId, title, date, s}] (newest first, max 100)
//   Video data from the old video-repeat-player app (KV binding VIDEO_CACHE, read only, optional):
//   <videoId> → transcript, tr:<videoId> → translations, hist:<email> → history
//
// Dictionary: Merriam-Webster only (keys are Worker secrets, never in the repo).
//   Learner's  (MW_LEARNER_KEY)   — definitions, example sentences, pronunciation
//   Thesaurus  (MW_THESAURUS_KEY) — similar words
//   Similar words: at most 3, the most common ones from the thesaurus's main meaning (FREQ_WORDS); none if MW has none.

import { speakApi } from './speak.js';
import { bibleApi } from './bible.js';

const GOOGLE_CLIENT_ID = '719116381133-drmp1g433dj5qfnhp7u5ujbichl7d0j2.apps.googleusercontent.com';
const SESSION_TTL = 60 * 60 * 24 * 60;
const MAX_BODY = 5 * 1024 * 1024;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    try {
      if (pathname === '/api/auth/login' && method === 'POST') return await login(request, env);
      if (pathname === '/api/auth/logout' && method === 'POST') return await logout(request, env);
      if (pathname === '/api/auth/totp' && method === 'POST') return await totpLogin(request, env);
      if (pathname === '/api/totp' && method === 'GET') return await totpStatus(request, env);
      if (pathname === '/api/totp/setup' && method === 'POST') return await totpSetup(request, env);
      if (pathname === '/api/totp/confirm' && method === 'POST') return await totpConfirm(request, env);
      if (pathname === '/api/totp' && method === 'DELETE') return await totpOff(request, env);
      if (pathname === '/api/me' && method === 'GET') return await me(request, env);
      if (pathname === '/api/words' && method === 'GET') return await getWords(request, env);
      if (pathname === '/api/words' && method === 'PUT') return await putWords(request, env);
      if (pathname === '/api/lookup' && method === 'GET') return await lookup(url, env);
      if (pathname === '/api/journal' && method === 'GET') return await getJournal(request, env);
      if (pathname === '/api/journal' && method === 'PUT') return await putJournal(request, env);
      if (pathname === '/api/share' && method === 'POST') return await shareJournal(request, env);
      if (pathname === '/api/inbox' && method === 'GET') return await getInbox(request, env);
      if (pathname === '/api/inbox/accept' && method === 'POST') return await inboxAct(request, env, 'accepted');
      if (pathname === '/api/inbox/decline' && method === 'POST') return await inboxAct(request, env, 'declined');
      if (pathname === '/api/video/shared' && method === 'GET') return await videoShared(url, env);
      if (pathname.startsWith('/api/video/')) return await video(request, env, url);
      if (pathname === '/api/note' && method === 'GET') return await getNote(url, env);
      if (pathname === '/api/note' && method === 'PUT') return await putNote(request, env, url);
      if (pathname === '/api/extra' && method === 'GET') return await getExtra(request, env);
      if (pathname === '/api/extra' && method === 'PUT') return await putExtra(request, env);
      if (pathname === '/api/repeat' && method === 'GET') return await getRepeat(request, env);
      if (pathname === '/api/repeat/story' && method === 'PUT') return await putRepeatStory(request, env);
      if (pathname === '/api/repeat/story' && method === 'DELETE') return await deleteRepeatStory(request, env, url);
      if (pathname === '/api/repeat/claim' && method === 'POST') return await claimRepeatAdmin(request, env);
      if (pathname === '/api/settings' && method === 'GET') return await getSettings(request, env);
      if (pathname === '/api/settings' && method === 'PUT') return await putSettings(request, env);
      if (pathname.startsWith('/api/bgm/') && method === 'GET') return await bgm(request, env, url);
      if (pathname === '/api/pron' && method === 'GET') return await pron(url);
      if (pathname === '/api/bible' || pathname.startsWith('/api/bible/')) return await bibleApi(request, env, url, await currentUser(request, env));
      if (pathname.startsWith('/api/speak/')) return await speakApi(request, env, url, await currentUser(request, env));
      if (pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404);
    } catch (e) {
      return json({ error: 'Server error', detail: String(e && e.message || e).slice(0, 200) }, 500);
    }
    // App screens have their own paths (/story, /words/test, /me/voice …): serve the single page for them
    if (method === 'GET' && (APP_PATH.test(pathname) || SPEAK_PATH.test(pathname))) return env.ASSETS.fetch(new Request(new URL('/', url), { headers: request.headers }));
    return env.ASSETS.fetch(request);
  },
};
// Background music (public/bgm/<id>.mp3). iPhone Safari only plays audio from a server that answers Range requests.
async function bgm(request, env, url) {
  const id = url.pathname.slice('/api/bgm/'.length);
  if (!/^[a-z]{1,20}$/.test(id)) return json({ error: 'Not found' }, 404);
  const res = await env.ASSETS.fetch(new Request(new URL(`/bgm/${id}.mp3`, url)));
  if (!res.ok) return json({ error: 'Not found' }, 404);
  const body = await res.arrayBuffer(), size = body.byteLength;
  const headers = { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') || '');
  if (!m || (!m[1] && !m[2])) return new Response(body, { headers: { ...headers, 'Content-Length': String(size) } });
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  return new Response(body.slice(start, end + 1), {
    status: 206,
    headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) },
  });
}

// Merriam-Webster word recordings from our own origin, so the app can read the bytes and add a lead-in.
async function pron(url) {
  const f = url.searchParams.get('f') || '';
  if (!/^en\/us\/mp3\/[a-z]{1,8}\/[A-Za-z0-9_-]{1,80}\.mp3$/.test(f)) return json({ error: 'Not found' }, 404);
  const res = await fetch('https://media.merriam-webster.com/audio/prons/' + f, { cf: { cacheEverything: true, cacheTtl: 86400 } });
  if (!res.ok) return json({ error: 'Not found' }, 404);
  return new Response(res.body, { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=604800' } });
}

const APP_PATH = /^\/(story|words|video|repeat|writing|me)(\/[A-Za-z0-9_-]{1,32})?\/?$/;
// Speak Up's screens go deeper: /speak/sx/<training>/<chapter>/<item>/test
const SPEAK_PATH = /^\/speak(\/[A-Za-z0-9_-]{1,64}){0,6}\/?$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function bearer(request) {
  const h = request.headers.get('Authorization') || '';
  const m = h.match(/^Bearer\s+([A-Za-z0-9-]{20,64})$/);
  return m ? m[1] : null;
}

async function currentUser(request, env) {
  const sid = bearer(request);
  if (!sid) return null;
  return env.WORDS.get(`wm:sess:${sid}`, 'json').catch(() => null);
}

// ── Auth ─────────────────────────────────────────
async function login(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
  const idToken = body && body.idToken;
  if (!idToken || typeof idToken !== 'string') return json({ error: 'idToken required' }, 400);

  const res = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken));
  if (!res.ok) return json({ error: 'Invalid token' }, 401);
  const t = await res.json();
  if (t.aud !== GOOGLE_CLIENT_ID) return json({ error: 'Invalid audience' }, 401);
  if (t.iss !== 'accounts.google.com' && t.iss !== 'https://accounts.google.com') return json({ error: 'Invalid issuer' }, 401);
  if (Number(t.exp) * 1000 < Date.now()) return json({ error: 'Token expired' }, 401);

  const user = { sub: t.sub, email: t.email || '', name: t.name || t.email || '', picture: t.picture || '' };
  await linkEmail(env, user);
  return json({ session: await newSession(env, user), user });
}
async function newSession(env, user) {
  const session = crypto.randomUUID();
  await env.WORDS.put(`wm:sess:${session}`, JSON.stringify(user), { expirationTtl: SESSION_TTL });
  return session;
}
// Authenticator sign-in works only for addresses that signed in with Google before: email → that Google account
async function linkEmail(env, user) {
  if (!user || !user.email) return;
  const k = `wm:email:${user.email.toLowerCase()}`;
  const cur = await env.WORDS.get(k, 'json').catch(() => null);
  if (!cur || cur.sub !== user.sub || cur.name !== user.name || cur.picture !== user.picture)
    await env.WORDS.put(k, JSON.stringify(user));
}

// ── Authenticator-app sign-in (TOTP, RFC 6238: 6 digits, 30 s, SHA-1 — Authy, Google Authenticator…) ──
// Set up while signed in with Google: wm:totpPending:<sub> (15 min) → confirmed with a code → wm:totp:<sub> {secret, lastStep, created}.
// Sign-in: email (must have signed in with Google: wm:email:<email>) + current code; ±1 step for clock drift;
// a used step can't be reused; 5 wrong tries per email per 10 minutes (wm:totpTry:<email>).
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const normEmail = e => String(e || '').trim().toLowerCase();
function b32encode(bytes) {
  let bits = 0, val = 0, out = '';
  for (const b of bytes) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32decode(str) {
  let bits = 0, val = 0; const out = [];
  for (const c of str.replace(/=+$/, '').toUpperCase()) { const i = B32.indexOf(c); if (i < 0) continue; val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return new Uint8Array(out);
}
async function totpAt(secret, step) {
  const key = await crypto.subtle.importKey('raw', b32decode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const msg = new ArrayBuffer(8); const dv = new DataView(msg);
  dv.setUint32(0, Math.floor(step / 2 ** 32)); dv.setUint32(4, step >>> 0);
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const o = h[19] & 15;
  const n = ((h[o] & 127) << 24 | h[o + 1] << 16 | h[o + 2] << 8 | h[o + 3]) % 1000000;
  return String(n).padStart(6, '0');
}
// returns the matching step (or 0) within ±1 step of now
async function totpCheck(secret, code, now = Date.now()) {
  code = String(code || '').replace(/\D/g, '');
  if (code.length !== 6) return 0;
  const cur = Math.floor(now / 30000);
  for (const st of [cur, cur - 1, cur + 1]) if (await totpAt(secret, st) === code) return st;
  return 0;
}
async function totpStatus(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  const t = await env.WORDS.get(`wm:totp:${user.sub}`, 'json').catch(() => null);
  return json({ enabled: !!t, created: t ? t.created : null, email: user.email || '' });
}
async function totpSetup(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  if (!user.email) return json({ error: 'noemail' }, 400);
  const secret = b32encode(crypto.getRandomValues(new Uint8Array(20)));
  await env.WORDS.put(`wm:totpPending:${user.sub}`, JSON.stringify({ secret }), { expirationTtl: 900 });
  const label = encodeURIComponent('Word Story:' + user.email);
  return json({ secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=Word%20Story&algorithm=SHA1&digits=6&period=30` });
}
async function totpConfirm(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  let body; try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
  const pend = await env.WORDS.get(`wm:totpPending:${user.sub}`, 'json').catch(() => null);
  if (!pend) return json({ error: 'expired' }, 400);
  const st = await totpCheck(pend.secret, body && body.code);
  if (!st) return json({ error: 'wrong' }, 400);
  await env.WORDS.put(`wm:totp:${user.sub}`, JSON.stringify({ secret: pend.secret, lastStep: st, created: new Date().toISOString() }));
  await env.WORDS.delete(`wm:totpPending:${user.sub}`);
  await linkEmail(env, user);
  return json({ ok: true });
}
async function totpOff(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  await env.WORDS.delete(`wm:totp:${user.sub}`);
  return json({ ok: true });
}
async function totpLogin(request, env) {
  let body; try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
  const email = normEmail(body && body.email);
  if (!email || email.length > 120) return json({ error: 'invalid' }, 400);
  const tk = `wm:totpTry:${email}`;
  const tries = await env.WORDS.get(tk, 'json').catch(() => null);
  if (tries && tries.n >= 5) return json({ error: 'locked' }, 429);
  const user = await env.WORDS.get(`wm:email:${email}`, 'json').catch(() => null);
  const t = user ? await env.WORDS.get(`wm:totp:${user.sub}`, 'json').catch(() => null) : null;
  const st = t ? await totpCheck(t.secret, body && body.code) : 0;
  if (!t || !st || st <= (t.lastStep || 0)) {
    const n = (tries ? tries.n : 0) + 1;
    await env.WORDS.put(tk, JSON.stringify({ n }), { expirationTtl: 600 });
    return json({ error: !t ? 'notset' : st && st <= (t.lastStep || 0) ? 'used' : 'wrong', left: Math.max(0, 5 - n) }, 400);
  }
  t.lastStep = st;
  await env.WORDS.put(`wm:totp:${user.sub}`, JSON.stringify(t));
  if (tries) await env.WORDS.delete(tk);
  return json({ session: await newSession(env, user), user });
}

async function logout(request, env) {
  const sid = bearer(request);
  if (sid) await env.WORDS.delete(`wm:sess:${sid}`).catch(() => {});
  return json({ ok: true });
}

async function me(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  await linkEmail(env, user).catch(() => {});   // users who signed in with Google before this existed get linked too
  return json({ user });
}

// ── Words ────────────────────────────────────────
// One KV key per word / story: wm:w:<sub>:<k> → { u, v } or { u, deleted:true }, k = 'c:<word>' | 's:<story id>'
// (metadata { u } = when it was written). wm:wmeta:<sub> → { rev, seed, log, history }; rev changes on every write.
// The old single value wm:words:<sub> is never written any more: it is the base that the per-item keys override.
const wPrefix = sub => `wm:w:${sub}:`;
const itemK = (type, id) => `${type}:${id.length > 120 ? id.slice(0, 100) + '~' + fnv(id) : id}`;
function fnv(t) { let h = 2166136261; for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36) + t.length.toString(36); }
const cardK = c => itemK('c', String((c && c.word) || '').toLowerCase());
const storyK = x => itemK('s', String((x && x.id) || ''));
const cleanLog = src => {   // answers per day { 'YYYY-MM-DD': { ok, no } }; the latest 400 days
  const log = {};
  if (src && typeof src === 'object' && !Array.isArray(src)) {
    for (const k of Object.keys(src).filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort().slice(-400)) {
      const v = src[k] || {};
      log[k] = { ok: Math.max(0, Number(v.ok) || 0), no: Math.max(0, Number(v.no) || 0) };
    }
  }
  return log;
};
const cleanHist = h => Array.isArray(h) ? h.filter(x => x && typeof x === 'object').slice(0, 60) : [];
// two devices: daily counts take the larger number, finished tests are combined
const mergeMeta = (a, b) => {
  const log = cleanLog(a.log);
  for (const [d, v] of Object.entries(cleanLog(b.log))) {
    const r = log[d] || { ok: 0, no: 0 };
    log[d] = { ok: Math.max(r.ok, v.ok), no: Math.max(r.no, v.no) };
  }
  const hist = new Map();
  for (const h of [...cleanHist(a.history), ...cleanHist(b.history)]) { const k = h.at + '|' + h.total + '|' + h.ok; if (!hist.has(k)) hist.set(k, h); }
  return { seed: Math.max(Number(a.seed) || 0, Number(b.seed) || 0), log: cleanLog(log),
    history: cleanHist([...hist.values()].sort((x, y) => (x.at < y.at ? 1 : -1))) };
};
// no .catch on these reads: treating a failed read as "nothing stored" would overwrite newer data
const legacyWords = (env, sub) => env.WORDS.get(`wm:words:${sub}`, 'json');
const wordsMeta = (env, sub) => env.WORDS.get(`wm:wmeta:${sub}`, 'json');
async function listItems(env, sub) {
  const keys = [];
  let cursor;
  do {
    const page = await env.WORDS.list({ prefix: wPrefix(sub), cursor });
    keys.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}
const asItem = (k, r) => r.deleted ? { k, u: r.u, deleted: true } : { k, u: r.u, v: r.v };

// GET /api/words            → everything
// GET /api/words?since=<rev> → { same } when nothing was written after rev, else { delta, items } (only what changed)
async function getWords(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  const since = new URL(request.url).searchParams.get('since') || '';
  const meta = await wordsMeta(env, user.sub);
  const pre = wPrefix(user.sub);
  if (since && meta) {
    if (meta.rev <= since) return json({ same: true });
    // a margin, because KV can show a key a while after it was written
    const from = new Date((Date.parse(since) || 0) - 10 * 60000).toISOString();
    const keys = (await listItems(env, user.sub)).filter(x => !x.metadata || x.metadata.u > from).map(x => x.name);
    const items = [...(await kvMany(env, keys))].map(([name, r]) => asItem(name.slice(pre.length), r));
    return json({ delta: true, rev: meta.rev, items, seed: meta.seed, log: meta.log, history: meta.history });
  }
  const old = await legacyWords(env, user.sub);
  if (since && old && old.updatedAt && old.updatedAt <= since) return json({ same: true });
  if (!old && !meta) return json({ cards: null, seed: 0, log: {}, history: [], stories: [], updatedAt: null, stamps: {} });
  const over = new Map();
  if (meta) for (const [name, r] of await kvMany(env, (await listItems(env, user.sub)).map(x => x.name))) over.set(name.slice(pre.length), r);
  const stamps = {};
  const compose = (base, keyOf, type, order) => {
    const out = [], seen = new Set();
    for (const x of base || []) {
      const k = keyOf(x), r = over.get(k);
      seen.add(k);
      if (!r) out.push(x);
      else if (!r.deleted) { out.push(r.v); stamps[k] = r.u; }
    }
    const added = [];
    for (const [k, r] of over) if (k.startsWith(type) && !seen.has(k) && !r.deleted) { added.push(r.v); stamps[k] = r.u; }
    return [...added.sort((x, y) => (order(x) < order(y) ? 1 : -1)), ...out];
  };
  const cards = compose(old && old.cards, cardK, 'c:', c => `${c.added || ''}|${c.addedAt || 0}`);
  const stories = compose(old && old.stories, storyK, 's:', x => String(x.created || ''));
  const m = meta || { seed: old.seed || 0, log: old.log || {}, history: old.history || [] };
  return json({ cards, seed: m.seed, log: m.log, history: m.history, stories, stamps, updatedAt: meta ? meta.rev : old.updatedAt || null });
}

// PUT { v:2, items:[{k, base, v | deleted}], meta:{seed, log, history} } — only the changed words and stories.
// `base` is the stamp the client's copy came from: a key written since then comes back in `conflicts`, and the
// client merges and sends it again.
async function putWords(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  const text = await request.text();
  if (text.length > MAX_BODY) return json({ error: 'Word list too large' }, 413);
  let body;
  try { body = JSON.parse(text); } catch { return json({ error: 'Invalid JSON' }, 400); }
  // an app page loaded before v2.67.0 sends the whole list: refuse it (its changes stay on the device until a reload)
  if (!body || body.v !== 2 || !Array.isArray(body.items)) return json({ error: 'Reload the app' }, 400);
  if (body.items.length > 200) return json({ error: 'Too many items' }, 413);
  const items = body.items.filter(x => x && typeof x.k === 'string' && /^[cs]:/.test(x.k) && x.k.length <= 140 && (x.deleted || (x.v && typeof x.v === 'object')));
  const pre = wPrefix(user.sub);
  const stored = await kvMany(env, [...new Set(items.map(x => pre + x.k))]);
  const meta = await wordsMeta(env, user.sub);
  const old = meta ? null : await legacyWords(env, user.sub);
  const before = meta || (old ? { rev: old.updatedAt, seed: old.seed, log: old.log, history: old.history } : { rev: null });
  let now = new Date().toISOString();
  if (before.rev && now <= before.rev) now = new Date(Date.parse(before.rev) + 1).toISOString();
  const stamps = {}, conflicts = [];
  let wrote = 0;
  for (const x of items) {
    const cur = stored.get(pre + x.k);
    const same = cur && (x.deleted ? !!cur.deleted : !cur.deleted && JSON.stringify(cur.v) === JSON.stringify(x.v));
    if (same) { stamps[x.k] = cur.u; continue; }
    if (cur && cur.u > String(x.base || '')) { conflicts.push(asItem(x.k, cur)); continue; }
    // deletions stay as markers: they hide the item in the old single value and tell other devices
    await env.WORDS.put(pre + x.k, JSON.stringify(x.deleted ? { u: now, deleted: true } : { u: now, v: x.v }), { metadata: { u: now } });
    stamps[x.k] = now;
    wrote++;
  }
  const next = mergeMeta(before, body.meta || {});
  let rev = before.rev;
  if (wrote || JSON.stringify(next) !== JSON.stringify(mergeMeta(before, {}))) {
    rev = now;
    await env.WORDS.put(`wm:wmeta:${user.sub}`, JSON.stringify({ rev, ...next }));
  }
  return json({ ok: true, rev, prev: before.rev || null, stamps, conflicts, ...next });
}

// ── Journal ──────────────────────────────────────
// One KV key per entry: wm:journal:<sub>:<id> → { id, at, html, updated, deleted?, tr? }
// The old single value wm:journal:<sub> ({ entries, updatedAt }) is never written any more; it is still read, and a
// per-entry key wins over it. A PUT carries only the changed entries and writes only the keys that differ.
// The later `updated` wins, so two devices don't overwrite each other's entries; deletions are tombstones.
// tr = the user's Forward (ko) / Backward (en) translations, keyed by sentence; merged by its own time
const strMap = m => Object.fromEntries(Object.entries(m && typeof m === 'object' ? m : {}).slice(0, 600)
  .filter(([, v]) => typeof v === 'string').map(([k, v]) => [k.slice(0, 2000), v.slice(0, 2000)]));
const cleanTr = t => t && typeof t === 'object' ? { at: Number(t.at) || 0, done: !!t.done, sub: !!t.sub, ko: strMap(t.ko), en: strMap(t.en) } : null;
const clean = e => e && typeof e === 'object' && typeof e.id === 'string' && e.id.length <= 40
  ? { id: e.id, at: String(e.at || ''), html: e.deleted ? '' : String(e.html || '').slice(0, 200000), updated: Number(e.updated) || 0, ...(e.deleted ? { deleted: true } : {}),
    ...(!e.deleted && cleanTr(e.tr) ? { tr: cleanTr(e.tr) } : {}) } : null;
const mergeEntry = (old, c) => {
  if (!old) return c;
  const tr = !c.tr || (old.tr && old.tr.at > c.tr.at) ? old.tr : c.tr;
  const win = { ...(c.updated >= old.updated ? c : old) };
  if (tr && !win.deleted) win.tr = tr;
  return win;
};
// KV reads up to 100 keys in one operation (a Worker request may make at most 1,000)
async function kvMany(env, keys) {
  const out = new Map();
  for (let i = 0; i < keys.length; i += 100)
    for (const [k, v] of await env.WORDS.get(keys.slice(i, i + 100), 'json')) if (v) out.set(k, v);
  return out;
}
// a failed read must fail the request: treating it as "nothing stored" would overwrite newer data
async function legacyJournal(env, sub) {
  const data = await env.WORDS.get(`wm:journal:${sub}`, 'json');
  return new Map(((data && data.entries) || []).map(clean).filter(Boolean).map(e => [e.id, e]));
}
const liveEntries = list => list.filter(e => !e.deleted || e.updated > Date.now() - 60 * 86400000);

async function getJournal(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  const byId = await legacyJournal(env, user.sub);
  const keys = [];
  let cursor;
  do {
    const page = await env.WORDS.list({ prefix: `wm:journal:${user.sub}:`, cursor });
    keys.push(...page.keys.map(k => k.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  for (const v of (await kvMany(env, keys)).values()) {
    const c = clean(v); if (c) byId.set(c.id, mergeEntry(byId.get(c.id), c));
  }
  return json({ entries: liveEntries([...byId.values()]) });
}
// body.entries = the changed entries; the reply holds the stored form of just those
async function putJournal(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  const text = await request.text();
  if (text.length > MAX_BODY) return json({ error: 'Journal too large' }, 413);
  let body;
  try { body = JSON.parse(text); } catch { return json({ error: 'Invalid JSON' }, 400); }
  if (!body || !Array.isArray(body.entries)) return json({ error: 'entries array required' }, 400);
  const sent = body.entries.map(clean).filter(Boolean);
  const keyOf = id => `wm:journal:${user.sub}:${id}`;
  const legacy = await legacyJournal(env, user.sub);
  const stored = await kvMany(env, [...new Set(sent.map(e => keyOf(e.id)))]);
  const out = new Map();
  for (const c of sent) {
    const kept = out.get(c.id) || clean(stored.get(keyOf(c.id))) || legacy.get(c.id);
    out.set(c.id, mergeEntry(kept, c));
  }
  for (const e of out.values()) {
    const had = clean(stored.get(keyOf(e.id))) || legacy.get(e.id);
    if (JSON.stringify(had) === JSON.stringify(e)) continue;   // unchanged: no write
    // a tombstone can expire, unless the old single value still holds the entry (it would come back)
    await env.WORDS.put(keyOf(e.id), JSON.stringify(e),
      e.deleted && !legacy.has(e.id) ? { expirationTtl: 60 * 86400 } : undefined);
  }
  return json({ entries: [...out.values()] });
}


// ── Sharing journal entries with another user (by the email they signed in with) ──
const normMail = e => String(e || '').trim().toLowerCase();
const plainTitle = html => String(html || '').replace(/<(div|p|li|br)[^>]*>/gi, '\n').replace(/<[^>]*>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .split('\n').map(l => l.replace(/(^|[^\w&#])#[A-Za-z][\w-]*/g, '$1').replace(/\s+/g, ' ').trim()).filter(Boolean)[0] || '';
async function shareJournal(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  const text = await request.text();
  if (text.length > 2 * 1024 * 1024) return json({ error: 'toolarge' }, 413);
  let body; try { body = JSON.parse(text); } catch { return json({ error: 'Invalid JSON' }, 400); }
  const email = normMail(body && body.email);
  if (!email || email.length > 120 || !email.includes('@')) return json({ error: 'invalid' }, 400);
  if (email === normMail(user.email)) return json({ error: 'self' }, 400);
  const to = await env.WORDS.get(`wm:email:${email}`, 'json').catch(() => null);
  if (!to || !to.sub) return json({ ok: true });   // privacy: same answer whether or not that address has an account
  if (to.sub === user.sub) return json({ error: 'self' }, 400);
  const entries = (Array.isArray(body.entries) ? body.entries : []).slice(0, 100)
    .map(e => ({ at: String((e && e.at) || '').slice(0, 40), html: String((e && e.html) || '').slice(0, 200000) })).filter(e => e.html);
  if (!entries.length) return json({ error: 'empty' }, 400);
  const key = `wm:inbox:${to.sub}`;
  const cur = await env.WORDS.get(key, 'json').catch(() => null) || { items: [] };
  const item = { id: crypto.randomUUID(), at: new Date().toISOString(), from: { name: String(user.name || user.email || '').slice(0, 80), email: user.email || '' }, entries, status: 'new' };
  cur.items = [item, ...(cur.items || [])].slice(0, 100);
  await env.WORDS.put(key, JSON.stringify(cur));
  return json({ ok: true });
}
async function getInbox(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  const cur = await env.WORDS.get(`wm:inbox:${user.sub}`, 'json').catch(() => null) || { items: [] };
  return json({ items: (cur.items || []).map(i => ({ id: i.id, at: i.at, from: i.from, status: i.status, doneAt: i.doneAt || null,
    n: i.list ? i.n : (i.entries || []).length, list: i.list || inboxList(i.entries) })) });
}
const inboxList = es => (es || []).slice(0, 30).map(e => ({ at: e.at, t: plainTitle(e.html).slice(0, 120) }));
// Accept (returns the entries) or decline — each share can be used once
async function inboxAct(request, env, status) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  let body; try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
  const key = `wm:inbox:${user.sub}`;
  const cur = await env.WORDS.get(key, 'json').catch(() => null) || { items: [] };
  const it = (cur.items || []).find(i => i.id === (body && body.id));
  if (!it) return json({ error: 'notfound' }, 404);
  if (it.status !== 'new') return json({ error: 'used', status: it.status }, 409);
  const entries = it.entries;
  it.n = entries.length; it.list = inboxList(entries);
  it.status = status; it.doneAt = new Date().toISOString(); it.entries = [];   // the entries now live in the user's journal
  await env.WORDS.put(key, JSON.stringify(cur));
  return json(status === 'accepted' ? { ok: true, entries } : { ok: true });
}

// ── Word notes (shared by everyone) ─────────────
// GET /api/note?word= (no sign-in) → {text, at, by, history}; PUT {text} (signed in) saves and adds a history line.
const noteWord = url => (url.searchParams.get('word') || '').trim().toLowerCase();
const NOTE_OK = /^[a-z][a-z' -]{0,48}$/;
async function getNote(url, env) {
  const w = noteWord(url);
  if (!NOTE_OK.test(w)) return json({ error: 'invalid' }, 400);
  const n = await env.WORDS.get(`wm:note:${w}`, 'json').catch(() => null);
  return json(n || { text: '', at: null, by: '', history: [] });
}
async function putNote(request, env, url) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  const w = noteWord(url);
  if (!NOTE_OK.test(w)) return json({ error: 'invalid' }, 400);
  let body; try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
  const text = String((body && body.text) || '').replace(/\r/g, '').trim();
  if (text.length > 4000) return json({ error: 'too long' }, 413);
  const key = `wm:note:${w}`;
  const cur = await env.WORDS.get(key, 'json').catch(() => null) || { text: '', history: [] };
  if (cur.text === text) return json(cur);
  const at = new Date().toISOString(), by = String(user.name || user.email || 'Someone').slice(0, 80);
  const history = [{ at, by, text: text.slice(0, 4000), kind: !cur.text ? 'add' : !text ? 'clear' : 'edit' }, ...(cur.history || [])].slice(0, 50);
  const rec = { text, at, by, history };
  await env.WORDS.put(key, JSON.stringify(rec));
  return json(rec);
}

// ── Extra: saved sentences and video test results ──
// Merged per item like the journal: sentences by `updated` (deletions kept as tombstones for 60 days), tests by id.
async function getExtra(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  const d = await env.WORDS.get(`wm:extra:${user.sub}`, 'json').catch(() => null);
  return json(d || { sentences: [], vtests: [], paused: { at: 0, data: null }, rstories: [], rtries: [], bread: {}, updatedAt: null });
}
async function putExtra(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  const text = await request.text();
  if (text.length > MAX_BODY) return json({ error: 'too large' }, 413);
  let body; try { body = JSON.parse(text); } catch { return json({ error: 'Invalid JSON' }, 400); }
  const key = `wm:extra:${user.sub}`;
  const cur = await env.WORDS.get(key, 'json').catch(() => null) || {};
  const idOk = x => x && typeof x === 'object' && typeof x.id === 'string' && x.id.length <= 40;
  const cleanItems = a => (Array.isArray(a) ? a : []).slice(0, 20).map(i => ({ t: String(i && i.t || '').slice(0, 1000), ok: !!(i && i.ok), a: String(i && i.a || '').slice(0, 1000) }));
  const sm = new Map();
  for (const x of [...(cur.sentences || []), ...((body && body.sentences) || [])]) {
    if (!idOk(x)) continue;
    const c = x.deleted ? { id: x.id, updated: Number(x.updated) || 0, deleted: true } : {
      id: x.id, text: String(x.text || '').slice(0, 1000), ko: String(x.ko || '').slice(0, 2000), at: String(x.at || '').slice(0, 40),
      updated: Number(x.updated) || 0, vid: /^[A-Za-z0-9_-]{11}$/.test(x.vid || '') ? x.vid : '', title: String(x.title || '').slice(0, 300) };
    const o = sm.get(c.id);
    if (!o || c.updated >= o.updated) sm.set(c.id, c);
  }
  const cutoff = Date.now() - 60 * 86400000;
  const sentences = [...sm.values()].filter(x => !x.deleted || x.updated > cutoff).slice(-2000);
  const tm = new Map();
  for (const x of [...(cur.vtests || []), ...((body && body.vtests) || [])]) {
    const jn = x && x.kind === 'jn';
    if (!idOk(x) || (jn ? !(typeof x.jid === 'string' && x.jid && x.jid.length <= 40) : !/^[A-Za-z0-9_-]{11}$/.test(x.vid || ''))) continue;
    tm.set(x.id, { id: x.id, at: String(x.at || ''), kind: jn ? 'jn' : 'video', vid: jn ? '' : x.vid, jid: jn ? x.jid : '', mode: String(x.mode || '').slice(0, 4),
      title: String(x.title || '').slice(0, 300), total: +x.total || 0, ok: +x.ok || 0,
      secs: +x.secs || 0, quit: !!x.quit, items: cleanItems(x.items),
      ...(x.retry && typeof x.retry === 'object' ? { retry: { ok: +x.retry.ok || 0, total: +x.retry.total || 0, items: cleanItems(x.retry.items) } } : {}) });
  }
  const vtests = [...tm.values()].sort((a, b) => a.at < b.at ? 1 : -1).slice(0, 300);
  // one paused test {at, data|null}: the newer `at` wins; data is kept as sent (size-limited)
  const okP = p => p && typeof p === 'object' && typeof p.at === 'number' && (p.data === null || (typeof p.data === 'object' && JSON.stringify(p.data).length < 200000));
  let paused = okP(cur.paused) ? cur.paused : { at: 0, data: null };
  if (body && okP(body.paused) && body.paused.at > paused.at) paused = body.paused;
  // Repeat tab: your own stories (by `updated`, tombstones 60 days, max 300) and tries (by id, newest 500)
  const rsm = new Map();
  for (const x of [...(cur.rstories || []), ...((body && body.rstories) || [])]) {
    if (!idOk(x)) continue;
    const c = x.deleted ? { id: x.id, updated: Number(x.updated) || 0, deleted: true } : {
      id: x.id, title: String(x.title || '').slice(0, 120), level: Math.min(5, Math.max(1, Math.round(+x.level) || 3)),
      text: String(x.text || '').slice(0, 3000), tags: rpTags(x.tags), created: Number(x.created) || 0, updated: Number(x.updated) || 0 };
    const o = rsm.get(c.id);
    if (!o || c.updated >= o.updated) rsm.set(c.id, c);
  }
  const rstories = [...rsm.values()].filter(x => !x.deleted || x.updated > cutoff).slice(-300);
  const rtm = new Map();
  for (const x of [...(cur.rtries || []), ...((body && body.rtries) || [])]) {
    if (!idOk(x) || typeof x.sid !== 'string' || !x.sid || x.sid.length > 40) continue;
    if (rtm.has(x.id)) continue;
    rtm.set(x.id, { id: x.id, at: String(x.at || '').slice(0, 40), sid: x.sid, title: String(x.title || '').slice(0, 120),
      level: Math.min(5, Math.max(1, Math.round(+x.level) || 3)), ok: +x.ok || 0, total: +x.total || 0,
      score: Math.min(100, Math.max(0, Math.round(+x.score) || 0)), said: String(x.said || '').slice(0, 3000) });
  }
  const rtries = [...rtm.values()].sort((a, b) => a.at < b.at ? 1 : -1).slice(0, 500);
  // Bible read marks {'GEN.1': [changed at, 1|0, day read?]}: per chapter, the later change wins
  const bread = {};
  for (const src of [cur.bread, body && body.bread]) {
    if (!src || typeof src !== 'object') continue;
    for (const [k, m] of Object.entries(src).slice(0, 2000)) {
      if (!/^[0-9A-Z]{3}\.\d{1,3}$/.test(k) || !Array.isArray(m) || !(m[0] > 0)) continue;
      if (!bread[k] || m[0] >= bread[k][0]) bread[k] = [Number(m[0]), m[1] ? 1 : 0, ...(/^\d{4}-\d{2}-\d{2}$/.test(m[2]) ? [m[2]] : [])];
    }
  }
  const rec = { sentences, vtests, paused, rstories, rtries, bread, updatedAt: new Date().toISOString() };
  await env.WORDS.put(key, JSON.stringify(rec));
  return json(rec);
}

// ── Video (YouTube repeat listening) ───────────
const VIDEO_TTL = 60 * 60 * 24 * 365;
const oldVideo = (env, key) => env.VIDEO_CACHE ? env.VIDEO_CACHE.get(key, 'json').catch(() => null) : null;
// The transcript of a video (shared by every user), or null when there is none
async function readTranscript(env, vid) {
  const t = await env.WORDS.get(`wm:vt:${vid}`, 'json').catch(() => null);
  if (t && t.deleted) return null;
  const d = t || await oldVideo(env, vid);
  const sentences = Array.isArray(d) ? d : d && d.sentences;
  return Array.isArray(sentences) && sentences.length ? sentences : null;
}
// GET /api/video/shared?v=  — no sign-in: the transcript and its saved translations, for reading mode on a shared link
async function videoShared(url, env) {
  const vid = url.searchParams.get('v') || '';
  if (!/^[A-Za-z0-9_-]{11}$/.test(vid)) return json({ error: 'v required' }, 400);
  const sentences = await readTranscript(env, vid);
  if (!sentences) return json({ error: 'not cached' }, 404);
  const t = await env.WORDS.get(`wm:vt:${vid}`, 'json').catch(() => null);
  let tr = await env.WORDS.get(`wm:vtr:${vid}`, 'json').catch(() => null);
  if (!tr && !t) tr = await oldVideo(env, `tr:${vid}`);   // old translations only go with the old transcript
  return json({ sentences, translations: tr && typeof tr === 'object' ? tr : {} });
}
async function video(request, env, url) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  const kind = url.pathname.slice('/api/video/'.length), method = request.method;
  const readBody = async () => {
    const text = await request.text();
    if (text.length > MAX_BODY) throw new Error('too large');
    return JSON.parse(text);
  };
  if (kind === 'history') {
    const key = `wm:vhist:${user.sub}`;
    if (method === 'GET') {
      let h = await env.WORDS.get(key, 'json').catch(() => null);
      if (!h && user.email) h = await oldVideo(env, `hist:${user.email}`);
      return json({ history: Array.isArray(h) ? h : [] });
    }
    if (method === 'PUT') {
      let body; try { body = await readBody(); } catch { return json({ error: 'Invalid JSON' }, 400); }
      if (!Array.isArray(body && body.history)) return json({ error: 'history array required' }, 400);
      const h = body.history.filter(x => x && /^[A-Za-z0-9_-]{11}$/.test(x.videoId)).slice(0, 100)
        .map(x => ({ videoId: x.videoId, title: String(x.title || '').slice(0, 300), date: String(x.date || '').slice(0, 40), s: Math.max(0, parseInt(x.s) || 0) }));
      await env.WORDS.put(key, JSON.stringify(h));
      return json({ ok: true });
    }
    return json({ error: 'Method not allowed' }, 405);
  }
  if (kind === 'has' && method === 'GET') {   // which of these videos have a transcript (the list's Reading button)
    const ids = (url.searchParams.get('ids') || '').split(',').filter(x => /^[A-Za-z0-9_-]{11}$/.test(x)).slice(0, 100);
    const found = await Promise.all(ids.map(id => readTranscript(env, id).then(s => (s ? id : null))));
    return json({ ids: found.filter(Boolean) });
  }
  const vid = url.searchParams.get('v') || '';
  if (!/^[A-Za-z0-9_-]{11}$/.test(vid)) return json({ error: 'v required' }, 400);
  if (kind === 'transcript') {
    const key = `wm:vt:${vid}`;
    if (method === 'GET') {
      const t = await env.WORDS.get(key, 'json').catch(() => null);
      if (t && t.deleted) return json({ error: 'not cached' }, 404);
      const d = t || await oldVideo(env, vid);
      if (!d) return json({ error: 'not cached' }, 404);
      const sentences = Array.isArray(d) ? d : d.sentences;
      if (!Array.isArray(sentences) || !sentences.length) return json({ error: 'not cached' }, 404);
      return json({ sentences, source: (!Array.isArray(d) && d.source) || 'paste' });
    }
    if (method === 'PUT') {
      let body; try { body = await readBody(); } catch { return json({ error: 'Invalid JSON' }, 400); }
      const ss = body && body.sentences;
      if (!Array.isArray(ss) || !ss.length) return json({ error: 'sentences required' }, 400);
      const sentences = ss.slice(0, 5000).map(x => ({ text: String(x.text || ''), start: +x.start || 0, end: +x.end || 0 }));
      await env.WORDS.put(key, JSON.stringify({ sentences, source: String(body.source || 'paste').slice(0, 20) }), { expirationTtl: VIDEO_TTL });
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      // a marker, so the copy from the old app doesn't come back
      await env.WORDS.put(key, JSON.stringify({ deleted: true }), { expirationTtl: VIDEO_TTL });
      await env.WORDS.delete(`wm:vtr:${vid}`).catch(() => {});
      return json({ ok: true });
    }
  }
  if (kind === 'translations') {
    const key = `wm:vtr:${vid}`;
    if (method === 'GET') {
      const t = await env.WORDS.get(`wm:vt:${vid}`, 'json').catch(() => null);
      let tr = await env.WORDS.get(key, 'json').catch(() => null);
      if (!tr && !t) tr = await oldVideo(env, `tr:${vid}`);   // old translations only go with the old transcript
      return json({ translations: tr && typeof tr === 'object' ? tr : {} });
    }
    if (method === 'PUT') {
      let body; try { body = await readBody(); } catch { return json({ error: 'Invalid JSON' }, 400); }
      if (!body || typeof body.translations !== 'object') return json({ error: 'translations required' }, 400);
      await env.WORDS.put(key, JSON.stringify(body.translations), { expirationTtl: VIDEO_TTL });
      return json({ ok: true });
    }
  }
  return json({ error: 'Not found' }, 404);
}

// ── Settings ─────────────────────────────────────
// [field, max length] — the user's own API keys and AI choice
const SETTING_FIELDS = [['translateKey', 200], ['msKey', 200], ['msRegion', 40], ['aiProvider', 20], ['openaiKey', 400], ['openaiModel', 80],
  ['geminiKey', 200], ['geminiModel', 80], ['claudeKey', 400], ['claudeModel', 80],
  ['slashLevel', 8], ['slashTr', 4], ['slashRate', 6], ['slashPause', 6],
  ['videoRewind', 4], ['videoForward', 4], ['videoSlow', 4], ['dayCap', 4]];
async function getSettings(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  await linkEmail(env, user).catch(() => {});   // links users who signed in with Google before email sign-in existed
  const s = await env.WORDS.get(`wm:settings:${user.sub}`, 'json').catch(() => null);
  const out = {};
  for (const [k] of SETTING_FIELDS) out[k] = (s && s[k]) || '';
  return json(out);
}

async function putSettings(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
  const out = {};
  for (const [k, max] of SETTING_FIELDS) {
    const v = String((body && body[k]) || '').trim();
    if (v.length > max || /\s/.test(v)) return json({ error: 'Invalid ' + k }, 400);
    out[k] = v;
  }
  await env.WORDS.put(`wm:settings:${user.sub}`, JSON.stringify(out));
  return json({ ok: true });
}

// ── Dictionary lookup ────────────────────────────
const DICT_TTL = 60 * 60 * 24 * 90;
const MISS_TTL = 60 * 60 * 24;
const UA = 'WordStory/1.0 (https://word-memory.songaal.workers.dev)';

async function lookup(url, env) {
  const word = (url.searchParams.get('word') || '').trim().toLowerCase();
  if (!/^[a-z][a-z' -]{0,48}$/.test(word)) return json({ error: 'invalid' }, 400);
  const key = `wm:dict3:${word}`;
  const fresh = url.searchParams.get('fresh') === '1';
  const debug = url.searchParams.get('debug') === '1';

  if (!fresh) {
    const cached = await env.WORDS.get(key, 'json').catch(() => null);
    if (cached) return cached.notfound ? json({ error: 'notfound' }, 404) : json(cached);
  }

  // Learner's for the definition; Thesaurus for similar words. Asked together.
  const [learners, thes] = await Promise.all([
    safe(() => fromMerriamWebster(word, 'learners', env.MW_LEARNER_KEY)),
    safe(() => fromThesaurus(word, env.MW_THESAURUS_KEY)),
  ]);
  const status = r => r.skipped ? 'skipped (no key)' : r.error ? 'failed: ' + (r.why || 'unknown') : null;
  const sources = {
    learners: status(learners) || (learners.entry ? `found (${countExamples(learners.entry)} examples)` : 'not found'),
    thesaurus: status(thes) || `${thes.list.length} similar words`,
  };

  if (!learners.entry) {
    if (learners.error || learners.skipped) return json({ error: 'unavailable', sources }, 503);
    await env.WORDS.put(key, JSON.stringify({ notfound: true }), { expirationTtl: MISS_TTL });
    return json(debug ? { error: 'notfound', sources } : { error: 'notfound' }, 404);
  }

  const base = learners.entry;
  const synonyms = [];
  for (const sy of thes.list || []) {
    const t = String(sy).toLowerCase();
    if (t !== word && t !== base.word && !synonyms.includes(t)) synonyms.push(t);
  }
  const entry = {
    word: base.word || word,
    phonetic: base.phonetic || '',
    audio: base.audio || '',
    meanings: base.meanings,
    synonyms: synonyms.slice(0, 3),    // the 3 most common (fromThesaurus ranks them); empty if MW has none
    source: 'learners',
  };
  // Cache only once the Thesaurus has answered, so similar words get filled in later otherwise.
  if (!thes.error && !thes.skipped) await env.WORDS.put(key, JSON.stringify(entry), { expirationTtl: DICT_TTL });
  return json(debug ? { ...entry, sources } : entry);
}

// Runs one source; a crash inside it counts as that source failing, not the whole lookup.
async function safe(fn) {
  try { return await fn(); } catch (e) { return { error: true, why: 'crash: ' + (e && e.message || e) }; }
}

async function getJSON(u, timeoutMs = 6000, tries = 2) {
  let why = '';
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(u, {
        headers: { 'User-Agent': UA, 'Accept': 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 404) return { status: 404 };
      if (res.ok) {
        const text = await res.text();
        try { return { status: 200, data: JSON.parse(text) }; }
        catch { why = 'not JSON: ' + text.slice(0, 80).replace(/\s+/g, ' '); }
      } else why = 'HTTP ' + res.status;
    } catch (e) { why = (e && e.name === 'TimeoutError') ? 'timeout' : 'network: ' + (e && e.message || e); }
  }
  return { status: 0, why };
}

function countExamples(entry) {
  return entry ? entry.meanings.reduce((n, g) => n + g.defs.filter(d => d.ex).length, 0) : 0;
}

// Merriam-Webster (Learner's or Collegiate). Keys come from Worker secrets, never the repo.
function mwClean(s) {
  return String(s || '')
    .replace(/^\s*\{bc\}/, '').replace(/\s*\{bc\}/g, '; ')
    .replace(/\{dx\}.*?\{\/dx\}/g, '').replace(/\{dx_def\}.*?\{\/dx_def\}/g, '').replace(/\{gloss\}.*?\{\/gloss\}/g, '')
    .replace(/\{(?:a_link|d_link|i_link|et_link|sx|mat|dxt)\|([^|}]*)[^}]*\}/g, '$1')
    .replace(/\{ldquo\}|\{rdquo\}/g, '"')
    .replace(/\{[^}]*\}/g, '')
    .replace(/\s*\[=[^\]]*\]/g, '').replace(/\[\s*\]/g, '').replace(/\s+([,.;:!?])/g, '$1').replace(/\s+/g, ' ').trim();
}
function mwAudioURL(a) {
  if (!a) return '';
  const sub = a.startsWith('bix') ? 'bix' : a.startsWith('gg') ? 'gg' : /^[^a-z]/i.test(a) ? 'number' : a[0].toLowerCase();
  return `https://media.merriam-webster.com/audio/prons/en/us/mp3/${sub}/${a}.mp3`;
}
// Walks a sense's "dt" (defining text) for the definition and example sentences.
function mwSense(sense) {
  let def = '';
  const exs = [];
  const walk = dt => {
    for (const [kind, val] of dt || []) {
      if (kind === 'text' && !def) def = mwClean(val);
      else if (kind === 'vis') for (const v of val || []) exs.push(mwClean(v.t));
      else if (kind === 'uns') for (const u of val || []) walk(u);
      else if (kind === 'snote') for (const [k2, v2] of val || []) if (k2 === 'vis') for (const v of v2 || []) exs.push(mwClean(v.t));
    }
  };
  walk(sense && sense.dt);
  return { def, exs };
}
async function fromMerriamWebster(word, ref, apiKey) {
  if (!apiKey) return { skipped: true };
  const r = await getJSON(`https://www.dictionaryapi.com/api/v3/references/${ref}/json/${encodeURIComponent(word)}?key=${encodeURIComponent(apiKey)}`);
  if (r.status !== 200 || !Array.isArray(r.data)) return { error: true, why: r.why || (r.status === 404 ? 'HTTP 404' : 'unexpected response') };
  const entries = r.data.filter(e => e && typeof e === 'object' && e.meta && e.fl);
  if (!entries.length) return { entry: null }; // MW returns spelling suggestions (strings) when not found
  const base = e => String(e.meta.id || '').split(':')[0].toLowerCase();
  let use = entries.filter(e => base(e) === word);
  if (!use.length) use = entries.filter(e => (e.meta.stems || []).map(x => String(x).toLowerCase()).includes(word));
  if (!use.length) return { entry: null };
  const re = stemRe(base(use[0]));
  let phonetic = '', audio = '';
  const meanings = [];
  for (const e of use) {
    for (const pr of (e.hwi && e.hwi.prs) || []) {
      if (!phonetic && (pr.ipa || pr.mw)) phonetic = '/' + (pr.ipa || pr.mw) + '/';
      if (!audio && pr.sound && pr.sound.audio) audio = mwAudioURL(pr.sound.audio);
    }
    let g = meanings.find(x => x.pos === e.fl);
    if (!g) { g = { pos: e.fl, defs: [] }; meanings.push(g); }
    for (const block of e.def || []) {
      for (const seq of block.sseq || []) {
        const senses = [];
        for (const [type, obj] of seq) {
          if (type === 'sense') senses.push(obj);
          else if (type === 'bs' && obj && obj.sense) senses.push(obj.sense);
          else if (type === 'pseq') for (const [t2, o2] of obj || []) { if (t2 === 'sense') senses.push(o2); else if (t2 === 'bs' && o2 && o2.sense) senses.push(o2.sense); }
        }
        for (const sn of senses) {
          if (g.defs.length >= 3) break;
          const { def, exs } = mwSense(sn);
          if (!def) continue;
          g.defs.push({ d: def, ex: exs.find(x => re.test(x) && x.length <= 220) || '' });
        }
      }
    }
    if (!g.defs.length && Array.isArray(e.shortdef)) e.shortdef.slice(0, 3).forEach(d => g.defs.push({ d: mwClean(d), ex: '' }));
  }
  const kept = meanings.filter(g => g.defs.length).slice(0, 3);
  if (!kept.length) return { entry: null };
  return { entry: { word: base(use[0]), phonetic, audio, meanings: kept, synonyms: [] } };
}

function stemRe(word) {
  const stem = word.length > 4 ? word.slice(0, Math.max(4, word.length - 2)) : word;
  return new RegExp('\\b' + stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

// Merriam-Webster Thesaurus: similar words, most relevant sense first.
let FREQ = null;   // word → rank (0 = most common), built on first use
function freqRank(w) {
  if (!FREQ) { FREQ = new Map(); FREQ_WORDS.split(' ').forEach((x, i) => FREQ.set(x, i)); }
  // multi-word or unknown words count as rare; a phrase ranks by its rarest word
  const parts = w.split(/[\s-]+/);
  let r = 0;
  for (const p of parts) r = Math.max(r, FREQ.has(p) ? FREQ.get(p) : 1e6);
  return r + (parts.length - 1) * 1000;
}
async function fromThesaurus(word, apiKey) {
  if (!apiKey) return { skipped: true, list: [] };
  const r = await getJSON(`https://www.dictionaryapi.com/api/v3/references/thesaurus/json/${encodeURIComponent(word)}?key=${encodeURIComponent(apiKey)}`);
  if (r.status !== 200 || !Array.isArray(r.data)) return { error: true, why: r.why || 'unexpected response', list: [] };
  const entries = r.data.filter(e => e && typeof e === 'object' && e.meta);
  const base = e => String(e.meta.id || '').split(':')[0].toLowerCase();
  let use = entries.filter(e => base(e) === word);
  if (!use.length) use = entries.filter(e => (e.meta.stems || []).map(x => String(x).toLowerCase()).includes(word));
  // Candidates: the main sense's closest words (up to 8; MW lists the closest first), topped up from the
  // other senses only when the main sense has fewer than 3. Then keep the 3 most common (by FREQ_WORDS rank,
  // ties keep MW's order) so learners get familiar words.
  const groups = use.flatMap(e => Array.isArray(e.meta.syns) ? e.meta.syns : []);
  const cand = [];
  const add = w => { w = String(w || '').toLowerCase().trim(); if (w && w !== word && !cand.includes(w)) cand.push(w); };
  (groups[0] || []).slice(0, 8).forEach(add);
  for (let i = 0; i < 4 && cand.length < 3; i++) for (const g of groups.slice(1)) if (cand.length < 3) add(g[i]);
  const list = cand.map((w, i) => ({ w, i, r: freqRank(w) })).sort((a, b) => a.r - b.r || a.i - b.i).slice(0, 3).map(x => x.w);
  return { list };
}

// ── Repeat tab: shared stories ─────────────────
// wm:rp:stories → {stories:[{id, title, level 1-5, text, tags:[…], created, updated}], updatedAt}, the same for every user.
// Only admins may change them: the Google accounts in wm:rp:admins ({subs:[…]}) or in the ADMIN_EMAILS variable
// (comma-separated, optional). While nobody is admin, the first signed-in user may claim it once (POST /api/repeat/claim).
// The first read seeds the list with the stories that used to be built into the app (same ids, so old scores still match).
const RP_SEED = [
  {id:'b1-cat',level:1,title:'My Cat',text:'I have a small cat. Her name is Coco. She is white and soft. Every morning, she sits by the window and watches the birds. Then she sleeps all day.'},
  {id:'b1-morning',level:1,title:'My Morning',text:'I wake up at seven. I wash my face and brush my teeth. Then I eat bread and drink milk. My mom makes eggs for me. I say thank you and go to school.'},
  {id:'b1-park',level:1,title:'At the Park',text:'It is a sunny day. I go to the park with my dad. We play with a red ball. My dog runs very fast. After that, we eat ice cream under a big tree.'},
  {id:'b2-rain',level:2,title:'A Rainy Day',text:'This morning it was raining hard. I forgot my umbrella at home, so I got wet on the way to school. My teacher gave me a towel. At lunch, the rain stopped and the sun came out. I was happy again.'},
  {id:'b2-dinner',level:2,title:'Shopping for Dinner',text:'After work, I went to the supermarket. I bought some chicken, potatoes, and a bag of carrots. The line was very long, so I waited for ten minutes. When I got home, I cooked dinner for my family. Everyone said it was delicious.'},
  {id:'b2-bike',level:2,title:'My New Bike',text:'Last weekend, my parents bought me a new blue bike. At first, I was scared to ride it. My brother held the back of the seat and ran with me. After an hour, I could ride by myself. Now I ride it every day.'},
  {id:'b3-keys',level:3,title:'The Spare Key',text:'I locked my front door and walked to my car. Suddenly, I realized my car keys were still on the kitchen table. To make matters worse, I had also left my house keys inside. I panicked for a second, then remembered my neighbor had a spare key. I knocked on her door, and she kindly let me borrow it. Thanks to her, I finally got my keys and made it to work on time.'},
  {id:'b3-bus',level:3,title:'The Wrong Bus',text:'On Monday morning, I was in a hurry and jumped on the first bus I saw. After about ten minutes, I noticed that the streets looked unfamiliar. I asked the driver, and he told me I was on the wrong bus. I got off at the next stop and took a taxi. I was a little late, but my boss just laughed when I told her the story.'},
  {id:'b3-party',level:3,title:'Birthday Surprise',text:'My sister\'s birthday was on Saturday, so I planned a surprise party. I invited her best friends and asked them to come at six. I decorated the living room with balloons and baked a chocolate cake. When she opened the door, everyone shouted, "Surprise!" She was so shocked that she almost dropped her bag. Then she started laughing and hugged all of us.'},
  {id:'b4-shirt',level:4,title:'The Job Interview',text:'Last month, I had an important job interview at a large company downtown. I prepared for days, practicing my answers in front of the mirror. On the morning of the interview, I spilled coffee all over my white shirt. There was no time to go home, so I bought a cheap shirt at a store nearby. Surprisingly, the interviewer noticed it was brand new and asked about it. I told her the whole story, and she smiled. A week later, she called to offer me the job.'},
  {id:'b4-map',level:4,title:'Lost in the City',text:'During my first trip to Tokyo, my phone battery died while I was exploring a quiet neighborhood. Without a map, I had no idea how to get back to my hotel. I tried asking a few people for directions, but most of them didn\'t understand English. Finally, an elderly man drew a simple map on a piece of paper and even walked with me to the nearest station. I still keep that map in my wallet to remind me of his kindness.'},
  {id:'b4-cook',level:4,title:'Learning to Cook',text:'When I moved into my own apartment, I realized I couldn\'t cook anything except instant noodles. I decided to learn one new recipe every week. The first few attempts were terrible. I burned the rice and put too much salt in the soup. However, I kept practicing and watched videos to learn from my mistakes. After a few months, I invited my friends over for dinner. They were amazed, and one of them even asked me for the recipe.'},
  {id:'b5-power',level:5,title:'The Power Outage',text:'Late one evening, while I was finishing an important report, the power suddenly went out across the entire neighborhood. My laptop battery was almost empty, and I hadn\'t saved my work for nearly an hour. Instead of panicking, I lit a few candles and called a colleague, who suggested that I check the automatic backup folder. Fortunately, most of the document had been recovered. Since the deadline was the next morning, I went to an all-night cafe, rewrote the missing sections, and submitted the report just before sunrise. Ever since that night, I have saved my files every few minutes.'},
  {id:'b5-sailor',level:5,title:'An Unexpected Friendship',text:'When I started volunteering at the local library, I was asked to help an elderly man who wanted to learn how to use a computer. At first, he was impatient and easily frustrated, and I wondered whether I had made a mistake by signing up. Gradually, however, he began to open up and told me stories about traveling around the world as a sailor. In return for my help, he taught me how to read old maps and tie complicated knots. What began as a simple volunteer job turned into one of the most meaningful friendships of my life.'},
  {id:'b5-flight',level:5,title:'The Missed Flight',text:'Because of a traffic jam on the highway, I arrived at the airport only twenty minutes before my flight was scheduled to leave. Although I ran through the terminal as fast as I could, the gate had already closed by the time I got there. Feeling exhausted and disappointed, I went to the airline counter, expecting to pay a huge fee. To my surprise, the agent explained that the flight had been overbooked and offered me a free seat on the next plane, along with a meal voucher. In the end, missing my flight turned out to be a small piece of luck.'},
];
async function rpAdmins(env) {
  const a = await env.WORDS.get('wm:rp:admins', 'json').catch(() => null);
  return a && Array.isArray(a.subs) ? a.subs : [];
}
async function rpIsAdmin(user, env) {
  if (!user) return false;
  const mails = String(env.ADMIN_EMAILS || '').toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
  if (user.email && mails.includes(String(user.email).toLowerCase())) return true;
  return (await rpAdmins(env)).includes(user.sub);
}
async function rpStories(env) {
  let d = await env.WORDS.get('wm:rp:stories', 'json').catch(() => null);
  if (!d || !Array.isArray(d.stories)) {
    const now = Date.now();
    d = { stories: RP_SEED.map((x, i) => ({ ...x, created: now + i, updated: now })), updatedAt: new Date().toISOString() };
    await env.WORDS.put('wm:rp:stories', JSON.stringify(d));
  }
  return d;
}
async function getRepeat(request, env) {
  const user = await currentUser(request, env);
  const d = await rpStories(env);
  const open = !String(env.ADMIN_EMAILS || '').trim() && !(await rpAdmins(env)).length;
  return json({ stories: d.stories, admin: await rpIsAdmin(user, env), adminOpen: !!user && open });
}
// tags on a Repeat story (v2.60.0): up to 10 short labels, no '#', spaces → '-', duplicates (any case) dropped
function rpTags(a) {
  const out = [];
  for (const t of Array.isArray(a) ? a : []) {
    const v = String(t || '').replace(/^#+/, '').trim().replace(/\s+/g, '-').slice(0, 24);
    if (v && !out.some(o => o.toLowerCase() === v.toLowerCase())) out.push(v);
    if (out.length >= 10) break;
  }
  return out;
}
async function putRepeatStory(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  if (!(await rpIsAdmin(user, env))) return json({ error: 'Admins only' }, 403);
  let b; try { b = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
  const text = String(b && b.text || '').replace(/\s+/g, ' ').trim().slice(0, 3000);
  if (!text) return json({ error: 'text required' }, 400);
  const d = await rpStories(env), now = Date.now();
  const id = typeof b.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(b.id) ? b.id : 's' + crypto.randomUUID().slice(0, 12);
  const story = { id, title: String(b.title || 'Untitled').slice(0, 120), level: Math.min(5, Math.max(1, Math.round(+b.level) || 3)), text, tags: rpTags(b.tags), created: now, updated: now };
  const i = d.stories.findIndex(x => x.id === id);
  if (i >= 0) d.stories[i] = { ...story, created: d.stories[i].created || now }; else d.stories.push(story);
  d.stories = d.stories.slice(-500); d.updatedAt = new Date().toISOString();
  await env.WORDS.put('wm:rp:stories', JSON.stringify(d));
  return json({ story: i >= 0 ? d.stories[i] : story, stories: d.stories });
}
async function deleteRepeatStory(request, env, url) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  if (!(await rpIsAdmin(user, env))) return json({ error: 'Admins only' }, 403);
  const id = url.searchParams.get('id') || '';
  const d = await rpStories(env);
  d.stories = d.stories.filter(x => x.id !== id); d.updatedAt = new Date().toISOString();
  await env.WORDS.put('wm:rp:stories', JSON.stringify(d));
  return json({ stories: d.stories });
}
async function claimRepeatAdmin(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: 'Not signed in' }, 401);
  if (String(env.ADMIN_EMAILS || '').trim() || (await rpAdmins(env)).length) return json({ error: 'taken' }, 409);
  await env.WORDS.put('wm:rp:admins', JSON.stringify({ subs: [user.sub], at: new Date().toISOString(), by: user.email || '' }));
  return json({ admin: true });
}
