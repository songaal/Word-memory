// Reading → Bible: each user's own translations. A translation is the uploaded zip itself (66 USJ
// JSON files), stored as it is in KV; it is never unpacked on the server.
//   wm:bible:<sub>:index    → [{id, name, size, at, v, books:[{code, name, chapters, off, size, method, parts?}]}]
// A book is one file, or one file per chapter (1CH_001.json, 1CH_002.json …). The server finds the chapter
// files by their names and keeps where each sits in parts:[[off, size, method]]; entries saved before that
// (no v) are completed from the stored zip when the list is next read.
//   wm:bible:<sub>:zip:<id> → the zip bytes
// The browser reads the zip once before uploading and sends where each book sits in it (off = local
// file header), so reading a book only cuts that piece out; the browser inflates it.
//   GET    /api/bible                     → { list }
//   POST   /api/bible  (form: file, meta) → { list, id }   (same name = replaced)
//   GET    /api/bible/book?t=<id>&b=GEN   → the book's bytes as in the zip, X-Zip-Method: 0 | 8; for a book in
//                                           chapter files, all of them joined, X-Zip-Parts: size.method,…
//   DELETE /api/bible?t=<id>              → { list }
const MAX_ZIP = 24 * 1024 * 1024;   // one KV value holds at most 25 MB
const MAX_LIST = 10;
const out = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const isInt = n => Number.isInteger(n) && n >= 0;
const PARTS_V = 2;
const pub = list => list.map(({ v, books, ...t }) => ({ ...t, books: books.map(({ parts, ...b }) => b) }));

// names and places of the zip's files, from its central directory (nothing is unpacked)
function zipEntries(buf) {
  const v = new DataView(buf), n = buf.byteLength, dec = new TextDecoder(), list = [];
  let e = n - 22;
  while (e >= 0 && e >= n - 22 - 65535 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0 || v.getUint32(e, true) !== 0x06054b50) return list;
  for (let i = 0, p = v.getUint32(e + 16, true); i < v.getUint16(e + 10, true); i++) {
    if (p + 46 > n || v.getUint32(p, true) !== 0x02014b50) break;
    const nl = v.getUint16(p + 28, true);
    list.push({ name: dec.decode(new Uint8Array(buf, p + 46, nl)), method: v.getUint16(p + 10, true), size: v.getUint32(p + 20, true), off: v.getUint32(p + 42, true) });
    p += 46 + nl + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  return list.filter(x => !/(^|\/)(__MACOSX\/|\._)/.test(x.name));
}
// when the book's file is named <code><number>.json, its other chapters are the files named the same way
function addParts(buf, books) {
  const entries = zipEntries(buf), byOff = new Map(entries.map(x => [x.off, x]));
  for (const b of books) {
    const own = byOff.get(b.off);
    const m = own && new RegExp(`^(.*${b.code}[ _.-]*)(\\d{1,3})\\.(json|usj)$`, 'i').exec(own.name);
    if (!m) continue;
    const parts = [];
    for (const x of entries) {
      if (!x.name.startsWith(m[1]) || (x.method !== 0 && x.method !== 8)) continue;
      const rest = /^(\d{1,3})\.(json|usj)$/i.exec(x.name.slice(m[1].length));
      if (rest && cut(buf, x)) parts.push({ n: +rest[1], x });
    }
    if (parts.length < 2) continue;
    parts.sort((a, c) => a.n - c.n);
    b.parts = parts.map(({ x }) => [x.off, x.size, x.method]);
    b.chapters = Math.min(Math.max(b.chapters, parts[parts.length - 1].n), 200);
  }
}

export async function bibleApi(request, env, url, user) {
  if (!user) return out({ error: 'Sign in required' }, 401);
  const base = `wm:bible:${user.sub}:`, method = request.method;
  const index = async () => (await env.WORDS.get(base + 'index', 'json')) || [];

  if (url.pathname === '/api/bible/book' && method === 'GET') {
    const id = url.searchParams.get('t') || '', code = url.searchParams.get('b') || '';
    const tr = (await index()).find(x => x.id === id);
    const book = tr && tr.books.find(x => x.code === code);
    if (!book) return out({ error: 'Not found' }, 404);
    const buf = await env.WORDS.get(base + 'zip:' + id, 'arrayBuffer');
    if (!buf) return out({ error: 'Not found' }, 404);
    if (tr.v !== PARTS_V) addParts(buf, [book]);
    if (book.parts) {
      const chunks = book.parts.map(([off, size]) => cut(buf, { off, size }));
      if (chunks.some(c => !c)) return out({ error: 'Damaged zip' }, 422);
      return new Response(await new Blob(chunks).arrayBuffer(), { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Zip-Parts': book.parts.map(([, size, method]) => size + '.' + method).join(',') } });
    }
    const part = cut(buf, book);
    if (!part) return out({ error: 'Damaged zip' }, 422);
    return new Response(part, { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Zip-Method': String(book.method) } });
  }
  if (url.pathname !== '/api/bible') return out({ error: 'Not found' }, 404);

  if (method === 'GET') {
    const list = await index();
    let changed = false;
    for (const tr of list) {
      if (tr.v === PARTS_V) continue;
      const buf = await env.WORDS.get(base + 'zip:' + tr.id, 'arrayBuffer');
      if (!buf) continue;
      addParts(buf, tr.books);
      tr.v = PARTS_V;
      changed = true;
    }
    if (changed) await env.WORDS.put(base + 'index', JSON.stringify(list));
    return out({ list: pub(list) });
  }

  if (method === 'DELETE') {
    const id = url.searchParams.get('t') || '';
    const list = await index();
    const rest = list.filter(x => x.id !== id);
    if (rest.length !== list.length) {
      await env.WORDS.put(base + 'index', JSON.stringify(rest));
      await env.WORDS.delete(base + 'zip:' + id);
    }
    return out({ list: pub(rest) });
  }

  if (method === 'POST') {
    if (Number(request.headers.get('Content-Length') || 0) > MAX_ZIP + 200000) return out({ error: 'too large' }, 413);
    let form, meta;
    try { form = await request.formData(); meta = JSON.parse(form.get('meta')); } catch { return out({ error: 'Invalid upload' }, 400); }
    const file = form.get('file');
    if (!file || typeof file === 'string') return out({ error: 'Invalid upload' }, 400);
    if (file.size > MAX_ZIP) return out({ error: 'too large' }, 413);
    const buf = await file.arrayBuffer();
    const name = String(meta && meta.name || '').trim().slice(0, 60);
    const books = Array.isArray(meta && meta.books) ? meta.books.slice(0, 100) : [];
    const clean = [];
    for (const b of books) {
      if (!b || !/^[A-Z0-9]{3}$/.test(b.code) || !isInt(b.off) || !isInt(b.size) || (b.method !== 0 && b.method !== 8)
        || !isInt(b.chapters) || clean.some(x => x.code === b.code)) return out({ error: 'Invalid upload' }, 400);
      const item = { code: b.code, name: String(b.name || b.code).slice(0, 60), chapters: Math.min(b.chapters, 200), off: b.off, size: b.size, method: b.method };
      if (!cut(buf, item)) return out({ error: 'Invalid upload' }, 400);
      clean.push(item);
    }
    if (!name || !clean.length) return out({ error: 'Invalid upload' }, 400);
    const list = await index();
    const old = list.filter(x => x.name === name);
    const rest = list.filter(x => x.name !== name);
    if (rest.length >= MAX_LIST) return out({ error: 'too many' }, 409);
    // a new key each time: KV can keep serving an old value of a rewritten key for a while
    const id = crypto.randomUUID().slice(0, 12);
    await env.WORDS.put(base + 'zip:' + id, buf);
    addParts(buf, clean);
    rest.push({ id, name, size: buf.byteLength, at: Date.now(), v: PARTS_V, books: clean });
    await env.WORDS.put(base + 'index', JSON.stringify(rest));
    for (const x of old) await env.WORDS.delete(base + 'zip:' + x.id);
    return out({ list: pub(rest), id });
  }
  return out({ error: 'Not found' }, 404);
}

// the compressed bytes of one zip entry, found through its local file header
function cut(buf, { off, size }) {
  if (off + 30 > buf.byteLength) return null;
  const v = new DataView(buf);
  if (v.getUint32(off, true) !== 0x04034b50) return null;
  const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
  return start + size <= buf.byteLength ? buf.slice(start, start + size) : null;
}
