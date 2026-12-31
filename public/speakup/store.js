// Speak Up — storage + account + server sync (v3.22).
// Inside Word Story: the signed-in Word Story account is the user (window.wmSpeak). The synced keys The synced keys live under "speakup.u.<userId>." + key (a local cache), every set() is pushed to the
// server (debounced; pending keys survive reloads/offline), and boot() pulls the server copy before the app starts.
// Device settings (language, mic keep, input mode, tab…) are never synced and are not namespaced.
export const SYNC_KEYS = [
  "speakup.lib.v3", "speakup.best.v3", "speakup.pos.v3", "speakup.count.v3", "speakup.last.v3", "speakup.days.v3", "speakup.done.v3",
  "speakup.sx.v1", "speakup.sxbest.v1", "speakup.sxsess.v1", "speakup.sxdone.v1", "speakup.sxact.v1",
];
const SYNCED = new Set(SYNC_KEYS);

let acct = null;
export const account = () => acct;
const pfx = () => acct ? `speakup.u.${acct.id}.` : "";
const nsKey = k => SYNCED.has(k) ? pfx() + k : k;
const rawGet = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const rawSet = (k, v) => { localStorage.setItem(k, v); };

/* ---------------- pending pushes ---------------- */
const pendKey = () => pfx() + "pending";
const pendGet = () => { try { return JSON.parse(rawGet(pendKey()) || "[]"); } catch (e) { return []; } };
const pendSet = a => { try { rawSet(pendKey(), JSON.stringify(a)); } catch (e) {} };
let pushT = null, pushing = null, syncListeners = new Set(), syncState = "ok";
export const onSync = fn => { syncListeners.add(fn); fn(syncState); };
const setState = s => { syncState = s; syncListeners.forEach(f => { try { f(s); } catch (e) {} }); };
export const syncStatus = () => syncState;

function queue(k) {
  const p = pendGet(); if (!p.includes(k)) { p.push(k); pendSet(p); }
  clearTimeout(pushT); pushT = setTimeout(flush, 800); setState("pending");
}
export async function flush() {
  if (!acct) return;
  if (pushing) { await pushing; }
  const keys = pendGet(); if (!keys.length) { setState("ok"); return; }
  const body = {}; keys.forEach(k => { const v = rawGet(pfx() + k); if (v != null) body[k] = v; });
  pushing = window.wmSpeak.api("/api/speak/data", { method: "POST", body: JSON.stringify({ keys: body }) })
    .then(r => {
      if (r.status === 401) { setState("auth"); return; }
      if (!r.ok) throw new Error(r.status);
      const left = pendGet().filter(k => !keys.includes(k) || rawGet(pfx() + k) !== body[k]);   // changed again meanwhile → keep
      pendSet(left); setState(left.length ? "pending" : "ok");
      if (left.length) { clearTimeout(pushT); pushT = setTimeout(flush, 800); }
    })
    .catch(() => { setState("offline"); clearTimeout(pushT); pushT = setTimeout(flush, 15000); })
    .finally(() => { pushing = null; });
  return pushing;
}
addEventListener("online", () => flush());
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });

/* ---------------- key/value API used by app.js and sx.js ---------------- */
export const ls = {
  get(k, d) { try { const v = localStorage.getItem(nsKey(k)); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  // throws on quota errors so callers can warn
  set(k, v) { localStorage.setItem(nsKey(k), JSON.stringify(v)); if (acct && SYNCED.has(k)) queue(k); },
};

/* ---------------- chapter files on the server ---------------- */
const pendFKey = () => pfx() + "pendingFiles";
const pendF = () => { try { return JSON.parse(rawGet(pendFKey()) || "{}"); } catch (e) { return {}; } };   // id → "put" | "del"
const pendFSet = o => { try { rawSet(pendFKey(), JSON.stringify(o)); } catch (e) {} };
export async function remotePutFile(id, text) {
  if (!acct) return;
  try { const r = await window.wmSpeak.api("/api/speak/file/" + id, { method: "PUT", body: text }); if (!r.ok) throw 0; const p = pendF(); delete p[id]; pendFSet(p); }
  catch (e) { const p = pendF(); p[id] = "put"; pendFSet(p); }
}
export async function remoteDelFile(id) {
  if (!acct) return;
  try { const r = await window.wmSpeak.api("/api/speak/file/" + id, { method: "DELETE" }); if (!r.ok) throw 0; const p = pendF(); delete p[id]; pendFSet(p); }
  catch (e) { const p = pendF(); p[id] = "del"; pendFSet(p); }
}
// own file first, then a shared one
export async function remoteGetFile(id) {
  if (!acct) return null;
  for (const u of ["/api/speak/file/" + id, "/api/speak/shared/file/" + id]) {
    try { const r = await window.wmSpeak.api(u); if (r.ok) return await r.text(); } catch (e) { return null; }
  }
  return null;
}
async function flushFiles(getLocal) {
  const p = pendF();
  for (const [id, op] of Object.entries(p)) {
    if (op === "del") await remoteDelFile(id);
    else { const text = await getLocal(id); if (text != null) await remotePutFile(id, text); else { delete p[id]; pendFSet(p); } }
  }
}

/* ---------------- shared content (others' items, read-only) ---------------- */
let shared = { dialogs: [], trainings: [] };
export const sharedContent = () => shared;
const sharedKey = () => pfx() + "sharedCache";
async function loadShared() {
  try { shared = JSON.parse(rawGet(sharedKey()) || "null") || shared; } catch (e) {}
  try {
    const r = await window.wmSpeak.api("/api/speak/shared");
    if (r.ok) { shared = await r.json(); try { rawSet(sharedKey(), JSON.stringify(shared)); } catch (e) {} }
  } catch (e) {}
}
export async function refreshShared() { if (acct) await loadShared(); return shared; }

// Delete everything this account has in Speak Up (data, files, shared items) and its copy on this device.
export async function wipeAccount(clearFiles) {
  const r = await window.wmSpeak.api("/api/speak/data", { method: "DELETE" });
  if (!r.ok) throw new Error(r.status);
  try { Object.keys(localStorage).filter(k => k.startsWith(pfx())).forEach(k => localStorage.removeItem(k)); } catch (e) {}
  try { await clearFiles(); } catch (e) {}
}

// Pull this account's copy before app.js reads any storage. Returns false when there is nothing to show
// (the server can't be reached and this device has no copy) — never start empty then, or the sample
// dialogue would be saved over the real data.
const PULLED = () => pfx() + "pulled";
export async function boot(getLocal) {
  const u = window.wmSpeak.user;
  acct = { id: u.sub, email: u.email, name: u.name, picture: u.picture };
  let ok = false;
  try {
    await flush();                                     // local edits made offline go up first
    await flushFiles(getLocal);
    const r = await window.wmSpeak.api("/api/speak/data");
    if (r.ok) {
      const d = await r.json(), pend = new Set(pendGet());
      for (const k of Object.keys(d.keys || {})) if (!pend.has(k)) rawSet(pfx() + k, d.keys[k].v);
      rawSet(PULLED(), "1"); ok = true;
      await loadShared();
    }
  } catch (e) {}
  if (!ok) {
    if (!rawGet(PULLED())) { acct = null; return false; }
    try { shared = JSON.parse(rawGet(sharedKey()) || "null") || shared; } catch (e) {}
    setState("offline");
  }
  return true;
}
