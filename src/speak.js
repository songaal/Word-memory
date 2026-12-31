// Speak Up (the Speak tab) — /api/speak/*, ported from the Speak Up app (v3.26).
// Same D1 database (binding DB, "speakup") and schema as before, so every account's dialogues, trainings,
// progress and shared items carried over: users.id is the Google sub, which is Word Story's user.sub.
// Sign-in is Word Story's (Authorization: Bearer session); the old `sessions` table is no longer used.
// Per-user data = key/value blobs (the client's localStorage keys) + chapter JSON files.
// Shared content = any user's own dialogues / trainings flagged `shared: true` (only the creator can flag them),
// readable by every signed-in user; the `shared` table is rebuilt whenever the owner pushes lib / sx.

const SYNC_KEYS = new Set([
  "speakup.lib.v3", "speakup.best.v3", "speakup.pos.v3", "speakup.count.v3", "speakup.last.v3", "speakup.days.v3", "speakup.done.v3",
  "speakup.sx.v1", "speakup.sxbest.v1", "speakup.sxsess.v1", "speakup.sxdone.v1", "speakup.sxact.v1",
]);
const MAX_VALUE = 1_900_000;      // D1 string/blob limit is 2 MB per value

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT, picture TEXT, created INTEGER NOT NULL, last_login INTEGER)`,
  `CREATE INDEX IF NOT EXISTS users_email ON users(email)`,
  `CREATE TABLE IF NOT EXISTS kv (user_id TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (user_id, k))`,
  `CREATE TABLE IF NOT EXISTS files (user_id TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (user_id, id))`,
  // kind = "dlg" | "tr"; data = the dialogue / training object as JSON; chapter files stay in `files` under the owner
  `CREATE TABLE IF NOT EXISTS shared (owner_id TEXT NOT NULL, kind TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (owner_id, kind, item_id))`,
  `CREATE TABLE IF NOT EXISTS shared_files (chapter_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL)`,
];
let schemaReady = null;
const ensureSchema = env => schemaReady || (schemaReady = env.DB.batch(SCHEMA.map(s => env.DB.prepare(s))).catch(e => { schemaReady = null; throw e; }));

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
});
const err = (status, msg) => json({ error: msg }, status);

/* ---------------- shared content (each owner's flagged items) ---------------- */
// Rebuild this owner's rows from the lib / sx values just pushed (only the keys present in `vals`).
function sharedStmts(env, uid, vals, now) {
  const st = [];
  const lib = vals["speakup.lib.v3"], sx = vals["speakup.sx.v1"];
  if (lib !== undefined) {
    st.push(env.DB.prepare(`DELETE FROM shared WHERE owner_id = ? AND kind = 'dlg'`).bind(uid));
    for (const d of (Array.isArray(lib) ? lib : [])) if (d && d.shared && d.id)
      st.push(env.DB.prepare(`INSERT INTO shared (owner_id, kind, item_id, data, updated) VALUES (?, 'dlg', ?, ?, ?)`).bind(uid, String(d.id), JSON.stringify(d), now));
  }
  if (sx !== undefined) {
    st.push(env.DB.prepare(`DELETE FROM shared WHERE owner_id = ? AND kind = 'tr'`).bind(uid));
    st.push(env.DB.prepare(`DELETE FROM shared_files WHERE owner_id = ?`).bind(uid));
    for (const t of (sx && Array.isArray(sx.trainings) ? sx.trainings : [])) if (t && t.shared && t.id) {
      st.push(env.DB.prepare(`INSERT INTO shared (owner_id, kind, item_id, data, updated) VALUES (?, 'tr', ?, ?, ?)`).bind(uid, String(t.id), JSON.stringify(t), now));
      for (const p of (t.parts || [])) for (const c of (p.chapters || [])) if (c && c.id)
        st.push(env.DB.prepare(`INSERT OR REPLACE INTO shared_files (chapter_id, owner_id) VALUES (?, ?)`).bind(String(c.id), uid));
    }
  }
  return st;
}
async function sharedFor(env, uid) {
  const { results } = await env.DB.prepare(
    `SELECT s.kind, s.data, s.owner_id, u.name, u.email FROM shared s JOIN users u ON u.id = s.owner_id WHERE s.owner_id <> ? ORDER BY s.updated DESC`
  ).bind(uid).all();
  const out = { dialogs: [], trainings: [] };
  for (const r of results) {
    let o; try { o = JSON.parse(r.data); } catch (e) { continue; }
    o.owner = { id: r.owner_id, name: r.name || String(r.email || "").split("@")[0] };
    (r.kind === "dlg" ? out.dialogs : out.trainings).push(o);
  }
  return out;
}

/* ---------------- router ---------------- */
// u = the Word Story session user {sub, email, name, picture}, or null
export async function speakApi(req, env, url, u) {
  const path = url.pathname, method = req.method;
  if (!u) return err(401, "login required");
  if (!env.DB) return err(500, "D1 binding DB is missing");
  await ensureSchema(env);
  const user = { id: u.sub };

  // all synced keys of this user (also records the name shown next to the items this user shares)
  if (path === "/api/speak/data" && method === "GET") {
    await env.DB.prepare(
      `INSERT INTO users (id, email, name, picture, created, last_login) VALUES (?1, ?2, ?3, ?4, ?5, ?5)
       ON CONFLICT(id) DO UPDATE SET email = ?2, name = ?3, picture = ?4, last_login = ?5`
    ).bind(u.sub, u.email || "", u.name || "", u.picture || "", Date.now()).run();
    const { results } = await env.DB.prepare(`SELECT k, v, updated FROM kv WHERE user_id = ?`).bind(user.id).all();
    const files = await env.DB.prepare(`SELECT COUNT(*) AS n FROM files WHERE user_id = ?`).bind(user.id).first();
    const keys = {}; for (const r of results) keys[r.k] = { v: r.v, updated: r.updated };
    return json({ keys, files: files ? files.n : 0 });
  }
  // delete everything of this user (data, files, shared items)
  if (path === "/api/speak/data" && method === "DELETE") {
    await env.DB.batch(["kv", "files"].map(tb => env.DB.prepare(`DELETE FROM ${tb} WHERE user_id = ?`).bind(user.id))
      .concat(["shared", "shared_files"].map(tb => env.DB.prepare(`DELETE FROM ${tb} WHERE owner_id = ?`).bind(user.id))));
    return json({ ok: true });
  }
  // upsert some keys: {keys: {k: "<json string>"}}
  if (path === "/api/speak/data" && method === "POST") {
    const body = await req.json().catch(() => null);
    if (!body || typeof body.keys !== "object") return err(400, "keys required");
    const now = Date.now(), stmts = [], vals = {};
    for (const [k, v] of Object.entries(body.keys)) {
      if (!SYNC_KEYS.has(k)) return err(400, "unknown key " + k);
      if (typeof v !== "string" || v.length > MAX_VALUE) return err(413, "value too large: " + k);
      try { vals[k] = JSON.parse(v); } catch (e) { return err(400, "not json: " + k); }
      stmts.push(env.DB.prepare(`INSERT INTO kv (user_id, k, v, updated) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id, k) DO UPDATE SET v = ?3, updated = ?4`).bind(user.id, k, v, now));
    }
    stmts.push(...sharedStmts(env, user.id, vals, now));
    if (stmts.length) await env.DB.batch(stmts);
    return json({ ok: true, updated: now });
  }

  // own chapter files
  const fm = path.match(/^\/api\/speak\/file\/([A-Za-z0-9_-]{1,64})$/);
  if (fm) {
    const id = fm[1];
    if (method === "GET") {
      const r = await env.DB.prepare(`SELECT text FROM files WHERE user_id = ? AND id = ?`).bind(user.id, id).first();
      return r ? new Response(r.text, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }) : err(404, "no file");
    }
    if (method === "PUT") {
      const text = await req.text();
      if (text.length > MAX_VALUE) return err(413, "file too large");
      await env.DB.prepare(`INSERT INTO files (user_id, id, text, updated) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id, id) DO UPDATE SET text = ?3, updated = ?4`).bind(user.id, id, text, Date.now()).run();
      return json({ ok: true });
    }
    if (method === "DELETE") {
      await env.DB.prepare(`DELETE FROM files WHERE user_id = ? AND id = ?`).bind(user.id, id).run();
      return json({ ok: true });
    }
  }

  // shared content of everyone else (read-only)
  if (path === "/api/speak/shared" && method === "GET") return json(await sharedFor(env, user.id));
  const sm = path.match(/^\/api\/speak\/shared\/file\/([A-Za-z0-9_-]{1,64})$/);
  if (sm && method === "GET") {
    const own = await env.DB.prepare(`SELECT owner_id FROM shared_files WHERE chapter_id = ?`).bind(sm[1]).first();
    if (!own) return err(404, "not shared");
    const r = await env.DB.prepare(`SELECT text FROM files WHERE user_id = ? AND id = ?`).bind(own.owner_id, sm[1]).first();
    return r ? new Response(r.text, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } }) : err(404, "no file");
  }

  return err(404, "not found");
}

