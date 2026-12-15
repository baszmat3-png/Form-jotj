const express = require('express'), path = require('path'), crypto = require('crypto'), fs = require('fs'), zlib = require('zlib');
const ExcelJS = require('exceljs'), { Pool } = require('pg');
const notify = require('./notify');
const app = express();
app.use(/^\/api\/f\/[^/]+\/upload$/, express.json({ limit: '18mb' }));
app.use(express.json({ limit: '6mb' }));
app.set('trust proxy', 1);

const PASS = process.env.ADMIN_PASSWORD || 'admin123';
const SECRET = process.env.SECRET || PASS + '-secret';
const TOKEN = crypto.createHmac('sha256', SECRET).update('admin').digest('hex');
const TZ = process.env.APP_TZ || 'Asia/Baghdad';
const useDb = !!process.env.DATABASE_URL;
const pool = useDb ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false } }) : null;

const newSlug = (len = 3) => String(crypto.randomInt(10 ** (len - 1), 10 ** len)); // رابط رقمي: يبدأ من 3 خانات ويكبر عند الازدحام
const dayKey = t => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ });
const days14 = () => Array.from({ length: 14 }, (_, i) => dayKey(Date.now() - (13 - i) * 864e5));
const escLike = s => '%' + s.replace(/[\\%_]/g, '\\$&') + '%';
// ids of uploaded files referenced inside a submission (file fields store a JSON array)
const fileIds = d => { const o = []; for (const [k, v] of Object.entries(d || {})) if (/^f\d+$/.test(k) && typeof v === 'string' && v[0] === '[') try { for (const x of JSON.parse(v)) if (x && Number.isInteger(x.id) && x.n !== undefined) o.push(x.id); } catch (e) {} return o; };

// ---------- طبقة البيانات: PostgreSQL، أو ملف data.json محلياً للتجربة فقط ----------
const pg = (t, p) => pool.query(t, p);
const SQL_MATCH = "($2::text is null or exists (select 1 from jsonb_each_text(data) e where left(e.key,1)<>'_' and e.value ilike $2))";
const DB = {
  async init() {
    await pg('create table if not exists form_kv(k text primary key, v jsonb)');
    await pg('create table if not exists form_files(id serial primary key, name text, mime text, data bytea, thumb bytea, created timestamptz default now())');
    await pg('create table if not exists form_subs(id serial primary key, data jsonb, created timestamptz default now())');
    await pg('create table if not exists form_forms(id serial primary key, slug text unique not null, title text not null default \'\', config jsonb not null default \'{}\', created timestamptz default now(), updated timestamptz default now())');
    await pg('alter table form_subs add column if not exists form_id int');
    await pg('alter table form_files add column if not exists form_id int');
    await pg('alter table form_files add column if not exists gz boolean not null default false');
    await pg('create index if not exists form_subs_form_idx on form_subs(form_id, id)');
    await pg('create index if not exists form_files_form_idx on form_files(form_id)');
    // ترحيل الاستمارة الوحيدة القديمة (إن وُجدت) مع ردودها وملفاتها
    if (!(await pg('select 1 from form_forms limit 1')).rowCount) {
      const old = (await pg("select v from form_kv where k='form'")).rows[0];
      if (old && old.v && old.v.fields) {
        const c = old.v; delete c.subs;
        const id = (await pg('insert into form_forms(slug,title,config) values($1,$2,$3) returning id', [newSlug(), String(c.title || ''), c])).rows[0].id;
        await pg('update form_subs set form_id=$1 where form_id is null', [id]);
        await pg('update form_files set form_id=$1 where form_id is null', [id]);
      }
    }
  },
  async forms(s, lim, off) {
    const p = s ? escLike(s) : null, w = 'where ($1::text is null or f.title ilike $1)';
    const items = (await pg(`select f.id, f.slug, f.title, f.config->'on' as "on", f.created, (select count(*)::int from form_subs s where s.form_id=f.id) as subs from form_forms f ${w} order by f.id desc limit $2 offset $3`, [p, lim, off])).rows;
    const total = (await pg(`select count(*)::int c from form_forms f ${w}`, [p])).rows[0].c;
    return { items, total };
  },
  async totalSubs() { return (await pg('select count(*)::int c from form_subs')).rows[0].c; },
  async getForm(id) { return (await pg('select id, slug, config from form_forms where id=$1', [id])).rows[0]; },
  async formBySlug(s) { return (await pg('select id, slug, config from form_forms where slug=$1', [s])).rows[0]; },
  async firstSlug() { return ((await pg('select slug from form_forms order by id limit 1')).rows[0] || {}).slug; },
  async createForm(c) {
    for (let len = 3; len <= 8; len++) for (let i = 0; i < 5; i++) try { return (await pg('insert into form_forms(slug,title,config) values($1,$2,$3) returning id, slug', [newSlug(len), c.title, c])).rows[0]; } catch (e) { if (e.code !== '23505') throw e; }
    throw new Error('slug');
  },
  async saveForm(id, c) { return (await pg('update form_forms set title=$2, config=$3, updated=now() where id=$1', [id, c.title, c])).rowCount; },
  async setSlug(id, sl) { try { return (await pg('update form_forms set slug=$2 where id=$1', [id, sl])).rowCount ? 1 : 0; } catch (e) { if (e.code === '23505') return -1; throw e; } },
  async delForm(id) { await pg('delete from form_files where form_id=$1', [id]); await pg('delete from form_subs where form_id=$1', [id]); await pg('delete from form_forms where id=$1', [id]); },
  async addSub(fid, d) { await pg('insert into form_subs(form_id,data) values($1,$2)', [fid, d]); },
  async subs(fid, s, lim, off) {
    const p = s ? escLike(s) : null;
    const items = (await pg(`select id, data, created, n from (select id, data, created, row_number() over (order by id)::int n from form_subs where form_id=$1) t where ${SQL_MATCH} order by id desc limit $3 offset $4`, [fid, p, lim, off])).rows;
    const total = (await pg(`select count(*)::int c from form_subs where form_id=$1 and ${SQL_MATCH}`, [fid, p])).rows[0].c;
    return { items, total };
  },
  async delSub(fid, sid) { return (await pg('delete from form_subs where form_id=$1 and id=$2 returning data', [fid, sid])).rows[0]; },
  async clearSubs(fid) { await pg('delete from form_subs where form_id=$1', [fid]); await pg('delete from form_files where form_id=$1', [fid]); },
  async has(fid, key, v) { return (await pg('select 1 from form_subs where form_id=$1 and data->>$2=$3 limit 1', [fid, key, v])).rowCount > 0; },
  async stats(fid) {
    const a = (await pg("select count(*)::int total, (count(*) filter (where created >= date_trunc('day', now() at time zone $2) at time zone $2))::int today, (count(*) filter (where created >= now() - interval '7 days'))::int week from form_subs where form_id=$1", [fid, TZ])).rows[0];
    const d = (await pg("select to_char(created at time zone $2,'YYYY-MM-DD') d, count(*)::int c from form_subs where form_id=$1 and created >= now() - interval '15 days' group by 1", [fid, TZ])).rows;
    const m = Object.fromEntries(d.map(r => [r.d, r.c]));
    return { ...a, days: days14().map(k => m[k] || 0) };
  },
  async each(fid, cb) {
    for (let last = 0; ;) {
      const rows = (await pg('select id, data from form_subs where form_id=$1 and id>$2 order by id limit 1000', [fid, last])).rows;
      if (!rows.length) return;
      for (const r of rows) await cb(r.data); last = rows[rows.length - 1].id;
    }
  },
  async addFile(fid, name, mime, data, thumb, gz) { return (await pg('insert into form_files(form_id,name,mime,data,thumb,gz) values($1,$2,$3,$4,$5,$6) returning id', [fid, name, mime, data, thumb, !!gz])).rows[0].id; },
  async getFile(id) { return (await pg('select id,name,mime,data,thumb,gz from form_files where id=$1', [id])).rows[0]; },
  async filesMeta(fid, ids) { return (await pg('select id,name,mime from form_files where form_id=$2 and id = any($1::int[]) order by id', [ids, fid])).rows; },
  async delFiles(fid, ids) { if (ids.length) await pg('delete from form_files where form_id=$2 and id = any($1::int[])', [ids, fid]); },
};

const FILE = path.join(__dirname, 'data.json');
let mem = { forms: [], subs: [], fseq: 1, sseq: 1 };
try {
  const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  if (j.forms) mem = j;
  else if (j.form && j.form.fields) { // ملف بالصيغة القديمة: استمارة واحدة
    const c = j.form; delete c.subs;
    mem.forms = [{ id: 1, slug: newSlug(), title: String(c.title || ''), config: c, created: new Date().toISOString() }]; mem.fseq = 2;
    (j.subs || []).forEach(d => mem.subs.push({ id: mem.sseq++, form_id: 1, data: d, created: new Date(d._ts || Date.now()).toISOString() }));
  }
} catch (e) {}
const flush = () => fs.writeFileSync(FILE, JSON.stringify(mem));
const memFiles = new Map(); let memSeq = 1;
const hit = (d, s) => !s || Object.entries(d).some(([k, v]) => k[0] !== '_' && String(v).toLowerCase().includes(s.toLowerCase()));
const MEM = {
  async init() {},
  async forms(s, lim, off) {
    const all = mem.forms.filter(f => !s || f.title.toLowerCase().includes(s.toLowerCase())).sort((a, b) => b.id - a.id);
    return { items: all.slice(off, off + lim).map(f => ({ id: f.id, slug: f.slug, title: f.title, on: f.config.on === undefined ? null : f.config.on, created: f.created, subs: mem.subs.filter(x => x.form_id === f.id).length })), total: all.length };
  },
  async totalSubs() { return mem.subs.length; },
  async getForm(id) { return mem.forms.find(f => f.id === id); },
  async formBySlug(s) { return mem.forms.find(f => f.slug === s); },
  async firstSlug() { return (mem.forms[0] || {}).slug; },
  async createForm(c) { let sl; for (let len = 3; !sl && len <= 8; len++) for (let i = 0; i < 5 && !sl; i++) { const x = newSlug(len); if (!mem.forms.some(f => f.slug === x)) sl = x; } if (!sl) throw new Error('slug'); const f = { id: mem.fseq++, slug: sl, title: c.title, config: c, created: new Date().toISOString() }; mem.forms.push(f); flush(); return { id: f.id, slug: f.slug }; },
  async saveForm(id, c) { const f = mem.forms.find(x => x.id === id); if (!f) return 0; f.title = c.title; f.config = c; flush(); return 1; },
  async setSlug(id, sl) { const f = mem.forms.find(x => x.id === id); if (!f) return 0; if (mem.forms.some(x => x.slug === sl && x.id !== id)) return -1; f.slug = sl; flush(); return 1; },
  async delForm(id) { mem.forms = mem.forms.filter(f => f.id !== id); mem.subs = mem.subs.filter(x => x.form_id !== id); for (const [k, v] of memFiles) if (v.form_id === id) memFiles.delete(k); flush(); },
  async addSub(fid, d) { mem.subs.push({ id: mem.sseq++, form_id: fid, data: d, created: new Date().toISOString() }); flush(); },
  async subs(fid, s, lim, off) {
    const all = mem.subs.filter(x => x.form_id === fid).map((x, i) => ({ id: x.id, data: x.data, created: x.created, n: i + 1 })).filter(x => hit(x.data, s)).reverse();
    return { items: all.slice(off, off + lim), total: all.length };
  },
  async delSub(fid, sid) { const i = mem.subs.findIndex(x => x.form_id === fid && x.id === sid); if (i < 0) return undefined; const [x] = mem.subs.splice(i, 1); flush(); return { data: x.data }; },
  async clearSubs(fid) { mem.subs = mem.subs.filter(x => x.form_id !== fid); for (const [k, v] of memFiles) if (v.form_id === fid) memFiles.delete(k); flush(); },
  async has(fid, key, v) { return mem.subs.some(x => x.form_id === fid && x.data[key] === v); },
  async stats(fid) {
    const t = mem.subs.filter(x => x.form_id === fid).map(x => Date.parse(x.created)), tk = dayKey(Date.now()), ds = days14(), c = Object.fromEntries(ds.map(k => [k, 0]));
    let today = 0, week = 0;
    for (const x of t) { const k = dayKey(x); if (k in c) c[k]++; if (k === tk) today++; if (Date.now() - x < 7 * 864e5) week++; }
    return { total: t.length, today, week, days: ds.map(k => c[k]) };
  },
  async each(fid, cb) { for (const x of mem.subs.filter(x => x.form_id === fid)) await cb(x.data); },
  async addFile(fid, name, mime, data, thumb, gz) { const id = memSeq++; memFiles.set(id, { id, form_id: fid, name, mime, data, thumb, gz: !!gz }); return id; },
  async getFile(id) { return memFiles.get(id); },
  async filesMeta(fid, ids) { return ids.map(i => memFiles.get(i)).filter(f => f && f.form_id === fid).map(({ id, name, mime }) => ({ id, name, mime })); },
  async delFiles(fid, ids) { for (const i of ids) { const f = memFiles.get(i); if (f && f.form_id === fid) memFiles.delete(i); } },
};
const D = useDb ? DB : MEM;

// ---------- مساعدات ----------
const h = fn => (q, r, n) => fn(q, r, n).catch(n);
const cookie = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(a => a[0]));
const isAdmin = req => { const t = cookie(req).adm || ''; return t.length === TOKEN.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN)); };
const auth = (req, res, next) => isAdmin(req) ? next() : res.status(401).json({ error: 'unauthorized' });
const fid = (q, r, next) => { q.fid = parseInt(q.params.id, 10); Number.isInteger(q.fid) ? next() : r.sendStatus(404); };
const cleanCfg = b => { const c = b && typeof b === 'object' && !Array.isArray(b) ? b : {}; delete c.subs; c.title = String(c.title || '').slice(0, 200); if (c.notify) c.notify = notify.clean(c.notify); if (c.xl) c.xl = /^[a-f0-9]{32}$/.test(String(c.xl.k)) ? { on: !!c.xl.on, k: c.xl.k } : undefined; return c; };
const paging = q => { const lim = Math.min(100, Math.max(1, parseInt(q.query.limit, 10) || 25)), page = Math.max(1, parseInt(q.query.page, 10) || 1); return { lim, page, off: (page - 1) * lim, s: String(q.query.q || '').trim().slice(0, 100) }; };

const hits = new Map();
const limit = (req, res, next) => {
  const k = req.ip, now = Date.now(), a = (hits.get(k) || []).filter(t => now - t < 60000);
  if (a.length >= 30) return res.status(429).json({ error: 'too many requests' });
  a.push(now); hits.set(k, a); next();
};
const ulimit = (() => { const h = new Map(); return (req, res, next) => { const k = req.ip, now = Date.now(), a = (h.get(k) || []).filter(t => now - t < 60000); if (a.length >= 60) return res.status(429).json({ error: 'too many requests' }); a.push(now); h.set(k, a); next(); }; })();
const MIME_OK = { 'image/jpeg': 'img', 'image/png': 'img', 'image/webp': 'img', 'image/gif': 'img', 'image/heic': 'img', 'image/heif': 'img', 'application/pdf': 'pdf', 'application/msword': 'ole', 'application/vnd.ms-excel': 'ole', 'application/vnd.ms-powerpoint': 'ole', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'zip', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'zip', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'zip' };
const sniff = (kind, b) => {
  const h = b.subarray(0, 12);
  if (kind === 'img') return (h[0] === 0xFF && h[1] === 0xD8) || (h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4E && h[3] === 0x47) || h.subarray(0, 4).toString() === 'GIF8' || (h.subarray(0, 4).toString() === 'RIFF' && h.subarray(8, 12).toString() === 'WEBP') || h.subarray(4, 8).toString() === 'ftyp';
  if (kind === 'pdf') return b.subarray(0, 5).toString() === '%PDF-';
  if (kind === 'zip') return h[0] === 0x50 && h[1] === 0x4B;
  if (kind === 'ole') return h[0] === 0xD0 && h[1] === 0xCF && h[2] === 0x11 && h[3] === 0xE0;
  return false;
};

// ---------- عام ----------
app.get('/healthz', (q, r) => r.send('ok'));
app.get('/api/me', (q, r) => isAdmin(q) ? r.json({ ok: true }) : r.status(401).json({}));
app.post('/api/login', limit, (q, r) => {
  const a = Buffer.from(String((q.body || {}).password || '')), b = Buffer.from(PASS);
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
    r.setHeader('Set-Cookie', `adm=${TOKEN}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
    return r.json({ ok: true });
  }
  r.status(401).json({ error: 'bad password' });
});

// ---------- الزائر: استمارة بحسب الرابط المختصر ----------
app.get('/api/f/:slug', h(async (q, r) => {
  const f = await D.formBySlug(q.params.slug);
  if (!f) return r.status(404).json({ error: 'not found' });
  const c = { ...f.config }; delete c.mail; delete c.notify; delete c.xl; r.setHeader('Cache-Control', 'public, max-age=30'); r.json(c);
}));
app.post('/api/f/:slug/upload', ulimit, h(async (q, r) => {
  const f = await D.formBySlug(q.params.slug);
  if (!f || f.config.on === false || !(f.config.fields || []).some(x => x.t === 'file')) return r.status(403).json({ error: 'closed' });
  const { name, type, data, thumb } = q.body || {};
  const kind = MIME_OK[type];
  if (!kind || typeof data !== 'string') return r.status(400).json({ error: 'type' });
  const buf = Buffer.from(data, 'base64');
  if (!buf.length || buf.length > 12 * 1024 * 1024) return r.status(413).json({ error: 'size' });
  if (!sniff(kind, buf)) return r.status(400).json({ error: 'content' });
  let tb = null;
  if (typeof thumb === 'string' && thumb.length < 200000) { const t = Buffer.from(thumb, 'base64'); if (t[0] === 0xFF && t[1] === 0xD8) tb = t; }
  const nm = String(name || 'file').replace(/[\r\n"\\\/]/g, '_').slice(0, 120);
  // المستندات تُضغط بـ gzip عند التخزين (وتُفك عند التنزيل فتعود مطابقة للأصل)؛ الصور مضغوطة أصلاً فلا تُعاد
  const gz = kind === 'img' ? null : zlib.gzipSync(buf, { level: 9 }), zip = gz && gz.length < buf.length * 0.95;
  r.json({ id: await D.addFile(f.id, nm, type, zip ? gz : buf, tb, zip), name: nm });
}));
app.post('/api/f/:slug/submit', limit, h(async (q, r) => {
  const f = await D.formBySlug(q.params.slug);
  if (!f) return r.status(404).json({ error: 'not found' });
  const form = f.config, b = q.body || {};
  if (form.on === false) return r.status(403).json({ error: 'closed' });
  const clean = { _t: String(b._t || new Date().toLocaleString('ar')).slice(0, 60), _ts: Date.now() };
  for (const [k, v] of Object.entries(b)) if (/^f\d+$/.test(k)) clean[k] = String(v).slice(0, 2000);
  for (const x of (form.fields || []).filter(x => x.t === 'file')) {
    let arr = []; try { arr = JSON.parse(String(b['f' + x.id] || '[]').slice(0, 6000)); } catch (e) {}
    const ids = (Array.isArray(arr) ? arr : []).map(y => parseInt(y && y.id, 10)).filter(Number.isInteger).slice(0, 8);
    const metas = ids.length ? await D.filesMeta(f.id, ids) : [];
    if (x.r && !metas.length && !(form.rules || []).some(r => (r.t || []).includes(x.id))) return r.status(400).json({ error: 'required', label: x.l });
    clean['f' + x.id] = metas.length ? JSON.stringify(metas.map(m => ({ id: m.id, n: String(m.name).slice(0, 60), t: m.mime }))) : '';
  }
  for (const x of (form.fields || []).filter(x => x.uniq)) { const v = clean['f' + x.id]; if (v && await D.has(f.id, 'f' + x.id, v)) return r.status(409).json({ error: 'dup', label: x.l }); }
  await D.addSub(f.id, clean); r.json({ ok: true }); notify(form, clean);
}));

// ---------- المدير: إدارة الاستمارات ----------
app.get('/api/forms', auth, h(async (q, r) => {
  const p = paging(q), { items, total } = await D.forms(p.s, p.lim, p.off);
  r.json({ items, total, page: p.page, pages: Math.max(1, Math.ceil(total / p.lim)), subsTotal: await D.totalSubs() });
}));
app.post('/api/forms', auth, h(async (q, r) => r.json(await D.createForm(cleanCfg(q.body)))));
app.get('/api/forms/:id', auth, fid, h(async (q, r) => { const f = await D.getForm(q.fid); f ? r.json(f) : r.sendStatus(404); }));
app.put('/api/forms/:id', auth, fid, h(async (q, r) => (await D.saveForm(q.fid, cleanCfg(q.body))) ? r.json({ ok: true }) : r.sendStatus(404)));
app.put('/api/forms/:id/slug', auth, fid, h(async (q, r) => {
  const sl = String((q.body || {}).slug || '').trim().toLowerCase();
  if (!/^\d{2,10}$/.test(sl)) return r.status(400).json({ error: 'slug' });
  const x = await D.setSlug(q.fid, sl);
  x === 1 ? r.json({ ok: true, slug: sl }) : x === -1 ? r.status(409).json({ error: 'taken' }) : r.sendStatus(404);
}));
app.post('/api/forms/:id/notify/test', auth, fid, h(async (q, r) => {
  const f = await D.getForm(q.fid);
  if (!f) return r.sendStatus(404);
  const cfg = (q.body && q.body.cfg) || f.config.notify || {};
  r.json(await notify.sendAll(cfg, '✅ اختبار الإشعارات: «' + (f.config.title || 'الاستمارة') + '» — الربط يعمل', { mail: f.config.mail, title: f.config.title, data: {} }));
}));
app.delete('/api/forms/:id', auth, fid, h(async (q, r) => { await D.delForm(q.fid); r.json({ ok: true }); }));
app.get('/api/forms/:id/stats', auth, fid, h(async (q, r) => r.json(await D.stats(q.fid))));
app.get('/api/forms/:id/subs', auth, fid, h(async (q, r) => {
  const p = paging(q), { items, total } = await D.subs(q.fid, p.s, p.lim, p.off);
  r.json({ items, total, page: p.page, pages: Math.max(1, Math.ceil(total / p.lim)) });
}));
app.delete('/api/forms/:id/subs', auth, fid, h(async (q, r) => { await D.clearSubs(q.fid); r.json({ ok: true }); }));
app.delete('/api/forms/:id/subs/:sid', auth, fid, h(async (q, r) => {
  const x = await D.delSub(q.fid, parseInt(q.params.sid, 10));
  if (!x) return r.sendStatus(404);
  await D.delFiles(q.fid, fileIds(x.data)); r.json({ ok: true });
}));
app.get('/api/file/:id', auth, h(async (q, r) => {
  const id = parseInt(q.params.id, 10);
  if (!Number.isInteger(id)) return r.sendStatus(404);
  const f = await D.getFile(id);
  if (!f) return r.sendStatus(404);
  const th = q.query.t === '1' && f.thumb;
  const kind = MIME_OK[f.mime], inline = (kind === 'img' || kind === 'pdf') && q.query.dl !== '1';
  r.setHeader('X-Content-Type-Options', 'nosniff');
  r.setHeader('Content-Type', th ? 'image/jpeg' : f.mime);
  r.setHeader('Cache-Control', 'private, max-age=86400');
  r.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  r.send(th ? f.thumb : f.gz ? zlib.gunzipSync(f.data) : f.data);
}));
// تصدير بالدفعات (streaming) ليتحمل آلاف الردود دون استهلاك ذاكرة كبير
const exportXlsx = async (q, r, f) => {
  const keys = (f.config.fields || []).filter(x => !['head', 'para', 'divider'].includes(x.t));
  const base = `${q.protocol}://${q.get('host')}`;
  const cellv = (x, v) => { if (x.t !== 'file') return v || ''; try { return JSON.parse(v || '[]').map(y => `${y.n}\n${base}/api/file/${y.id}`).join('\n'); } catch (e) { return v || ''; } };
  const nm = (f.config.title || 'responses').replace(/[\\/:*?"<>|\r\n]/g, ' ').trim().slice(0, 80) || 'responses';
  r.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  r.setHeader('Content-Disposition', `attachment; filename="responses-${f.slug}.xlsx"; filename*=UTF-8''${encodeURIComponent(nm)}.xlsx`);
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: r, useStyles: true }), ws = wb.addWorksheet('الردود', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
  const al = { wrapText: true, vertical: 'top' };
  ws.columns = [{ header: '#', width: 6, style: { alignment: al } }, { header: 'الوقت', width: 24, style: { alignment: al } }, ...keys.map(x => ({ header: x.l, width: 26, style: { alignment: al } }))];
  ws.getRow(1).font = { bold: true }; ws.getRow(1).commit();
  let n = 0;
  await D.each(q.fid, async d => { ws.addRow([++n, d._t, ...keys.map(x => cellv(x, d['f' + x.id]))]).commit(); });
  ws.commit(); await wb.commit();
};
app.get('/api/forms/:id/export.xlsx', auth, fid, h(async (q, r) => { const f = await D.getForm(q.fid); f ? await exportXlsx(q, r, f) : r.sendStatus(404); }));
// ربط Excel الحي: رابط سري يستعمله Excel (بيانات ← من الويب) ويُحدَّث بزر Refresh
app.post('/api/forms/:id/excel', auth, fid, h(async (q, r) => {
  const f = await D.getForm(q.fid);
  if (!f) return r.sendStatus(404);
  const b = q.body || {}, old = f.config.xl || {};
  f.config.xl = { on: b.on !== false, k: b.renew || !old.k ? crypto.randomBytes(16).toString('hex') : old.k };
  await D.saveForm(q.fid, cleanCfg(f.config)); r.json(f.config.xl);
}));
const liveForm = async q => {
  const id = parseInt(q.params.id, 10), f = Number.isInteger(id) ? await D.getForm(id) : null, xl = (f && f.config.xl) || {}, k = String(q.params.key);
  if (!xl.on || !xl.k || k.length !== xl.k.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(xl.k))) return null;
  q.fid = id; return f;
};
app.get('/api/x/:id/:key/responses.xlsx', limit, h(async (q, r) => { const f = await liveForm(q); f ? await exportXlsx(q, r, f) : r.sendStatus(404); }));
// نفس الرابط بصيغة CSV لـ Google Sheets (IMPORTDATA)
app.get('/api/x/:id/:key/responses.csv', limit, h(async (q, r) => {
  const f = await liveForm(q);
  if (!f) return r.sendStatus(404);
  const keys = (f.config.fields || []).filter(x => !['head', 'para', 'divider'].includes(x.t)), base = `${q.protocol}://${q.get('host')}`;
  const cv = (x, v) => { if (x.t !== 'file') return v || ''; try { return JSON.parse(v || '[]').map(y => `${base}/api/file/${y.id}`).join(' '); } catch (e) { return v || ''; } };
  const esc = v => { v = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  r.setHeader('Content-Type', 'text/csv; charset=utf-8');
  r.write('\uFEFF' + ['#', 'الوقت', ...keys.map(x => x.l)].map(esc).join(',') + '\n');
  let n = 0;
  await D.each(q.fid, async d => { r.write([++n, d._t, ...keys.map(x => cv(x, d['f' + x.id]))].map(esc).join(',') + '\n'); });
  r.end();
}));

// ---------- الصفحات ----------
const page = (q, r) => r.sendFile(path.join(__dirname, 'public', 'index.html'));
app.get('/', h(async (q, r) => { const s = await D.firstSlug(); s ? r.redirect(/^\d{2,10}$/.test(s) ? '/' + s : '/f/' + s) : page(q, r); }));
app.get(['/admin', '/f/:slug'], page); // الروابط القديمة بحروف تبقى تعمل
app.get(/^\/\d{2,10}$/, page);
app.use(express.static(path.join(__dirname, 'public')));
app.use((e, q, r, n) => { console.error(e); r.status(500).json({ error: 'server' }); });

D.init().then(() => app.listen(process.env.PORT || 3000, () => console.log('running on', process.env.PORT || 3000)))
  .catch(e => { console.error(e); process.exit(1); });
