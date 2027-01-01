// Reading → Bible: each user's own translations. A translation is the uploaded zip itself (66 USJ
// JSON files), stored as it is in KV; it is never unpacked on the server.
//   wm:bible:<sub>:index    → [{id, name, size, at, books:[{code, name, chapters, off, size, method}]}]
//   wm:bible:<sub>:zip:<id> → the zip bytes
// The browser reads the zip once before uploading and sends where each book sits in it (off = local
// file header), so reading a book only cuts that piece out; the browser inflates it.
//   GET    /api/bible                     → { list }
//   POST   /api/bible  (form: file, meta) → { list, id }   (same name = replaced)
//   GET    /api/bible/book?t=<id>&b=GEN   → the book's bytes as in the zip, X-Zip-Method: 0 | 8
//   DELETE /api/bible?t=<id>              → { list }
const MAX_ZIP = 24 * 1024 * 1024;   // one KV value holds at most 25 MB
const MAX_LIST = 10;
const out = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const isInt = n => Number.isInteger(n) && n >= 0;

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
    const part = cut(buf, book);
    if (!part) return out({ error: 'Damaged zip' }, 422);
    return new Response(part, { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Zip-Method': String(book.method) } });
  }
  if (url.pathname !== '/api/bible') return out({ error: 'Not found' }, 404);

  if (method === 'GET') return out({ list: await index() });

  if (method === 'DELETE') {
    const id = url.searchParams.get('t') || '';
    const list = await index();
    const rest = list.filter(x => x.id !== id);
    if (rest.length !== list.length) {
      await env.WORDS.put(base + 'index', JSON.stringify(rest));
      await env.WORDS.delete(base + 'zip:' + id);
    }
    return out({ list: rest });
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
    rest.push({ id, name, size: buf.byteLength, at: Date.now(), books: clean });
    await env.WORDS.put(base + 'index', JSON.stringify(rest));
    for (const x of old) await env.WORDS.delete(base + 'zip:' + x.id);
    return out({ list: rest, id });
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
