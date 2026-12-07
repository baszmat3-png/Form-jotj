const express = require('express'), path = require('path'), crypto = require('crypto'), fs = require('fs');
const ExcelJS = require('exceljs'), { Pool } = require('pg');
const app = express();
app.use('/api/upload', express.json({ limit: '18mb' }));
app.use(express.json({ limit: '6mb' }));
app.set('trust proxy', 1);

const PASS = process.env.ADMIN_PASSWORD || 'admin123';
const SECRET = process.env.SECRET || PASS + '-secret';
const TOKEN = crypto.createHmac('sha256', SECRET).update('admin').digest('hex');
const useDb = !!process.env.DATABASE_URL;
const pool = useDb ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false } }) : null;

// تخزين احتياطي في ملف عند عدم وجود قاعدة بيانات (للتجربة المحلية فقط)
const FILE = path.join(__dirname, 'data.json');
let mem = { form: null, subs: [] };
try { mem = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) {}
const flush = () => fs.writeFileSync(FILE, JSON.stringify(mem));

async function init() {
  if (!useDb) return;
  await pool.query('create table if not exists form_kv(k text primary key, v jsonb)');
  await pool.query('create table if not exists form_files(id serial primary key, name text, mime text, data bytea, thumb bytea, created timestamptz default now())');
  await pool.query('create table if not exists form_subs(id serial primary key, data jsonb, created timestamptz default now())');
}
const getForm = async () => useDb ? ((await pool.query("select v from form_kv where k='form'")).rows[0] || {}).v || {} : mem.form || {};
const setForm = async f => { if (useDb) await pool.query("insert into form_kv(k,v) values('form',$1) on conflict(k) do update set v=$1", [f]); else { mem.form = f; flush(); } };
const addSub = async d => { if (useDb) await pool.query('insert into form_subs(data) values($1)', [d]); else { mem.subs.push(d); flush(); } };
const getSubs = async () => useDb ? (await pool.query('select data from form_subs order by id')).rows.map(r => r.data) : mem.subs;
const memFiles = new Map(); let memSeq = 1;
const addFile = async (name, mime, data, thumb) => {
  if (useDb) return (await pool.query('insert into form_files(name,mime,data,thumb) values($1,$2,$3,$4) returning id', [name, mime, data, thumb])).rows[0].id;
  const id = memSeq++; memFiles.set(id, { id, name, mime, data, thumb }); return id;
};
const getFile = async id => useDb ? (await pool.query('select id,name,mime,data,thumb from form_files where id=$1', [id])).rows[0] : memFiles.get(id);
const getFilesMeta = async ids => useDb ? (await pool.query('select id,name,mime from form_files where id = any($1::int[]) order by id', [ids])).rows : ids.map(i => memFiles.get(i)).filter(Boolean).map(({ id, name, mime }) => ({ id, name, mime }));
const clearSubs = async () => { if (useDb) { await pool.query('delete from form_subs'); await pool.query('delete from form_files'); } else { mem.subs = []; memFiles.clear(); flush(); } };

const cookie = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(a => a[0]));
const isAdmin = req => { const t = cookie(req).adm || ''; return t.length === TOKEN.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN)); };
const auth = (req, res, next) => isAdmin(req) ? next() : res.status(401).json({ error: 'unauthorized' });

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
app.get('/healthz', (q, r) => r.send('ok'));
app.get('/api/form', async (q, r) => { const f = await getForm(); delete f.mail; r.json(f); });
app.post('/api/form', auth, async (q, r) => { const f = q.body || {}; f.subs = []; await setForm(f); r.json({ ok: true }); });
app.get('/api/me', (q, r) => isAdmin(q) ? r.json({ ok: true }) : r.status(401).json({}));
app.post('/api/login', limit, (q, r) => {
  const a = Buffer.from(String((q.body || {}).password || '')), b = Buffer.from(PASS);
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
    r.setHeader('Set-Cookie', `adm=${TOKEN}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`);
    return r.json({ ok: true });
  }
  r.status(401).json({ error: 'bad password' });
});
app.post('/api/upload', ulimit, async (q, r) => {
  const form = await getForm();
  if (form.on === false || !(form.fields || []).some(f => f.t === 'file')) return r.status(403).json({ error: 'closed' });
  const { name, type, data, thumb } = q.body || {};
  const kind = MIME_OK[type];
  if (!kind || typeof data !== 'string') return r.status(400).json({ error: 'type' });
  const buf = Buffer.from(data, 'base64');
  if (!buf.length || buf.length > 12 * 1024 * 1024) return r.status(413).json({ error: 'size' });
  if (!sniff(kind, buf)) return r.status(400).json({ error: 'content' });
  let tb = null;
  if (typeof thumb === 'string' && thumb.length < 200000) { const t = Buffer.from(thumb, 'base64'); if (t[0] === 0xFF && t[1] === 0xD8) tb = t; }
  const nm = String(name || 'file').replace(/[\r\n"\\\/]/g, '_').slice(0, 120);
  const id = await addFile(nm, type, buf, tb);
  r.json({ id, name: nm });
});
app.get('/api/file/:id', auth, async (q, r) => {
  const id = parseInt(q.params.id, 10);
  if (!Number.isInteger(id)) return r.sendStatus(404);
  const f = await getFile(id);
  if (!f) return r.sendStatus(404);
  const th = q.query.t === '1' && f.thumb;
  const kind = MIME_OK[f.mime], inline = (kind === 'img' || kind === 'pdf') && q.query.dl !== '1';
  r.setHeader('X-Content-Type-Options', 'nosniff');
  r.setHeader('Content-Type', th ? 'image/jpeg' : f.mime);
  r.setHeader('Cache-Control', 'private, max-age=86400');
  r.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  r.send(th ? f.thumb : f.data);
});
app.post('/api/submit', limit, async (q, r) => {
  const form = await getForm();
  if (form.on === false) return r.status(403).json({ error: 'closed' });
  const clean = { _t: String((q.body || {})._t || new Date().toLocaleString('ar')).slice(0, 60), _ts: Date.now() };
  for (const [k, v] of Object.entries(q.body || {})) if (/^f\d+$/.test(k)) clean[k] = String(v).slice(0, 2000);
  for (const f of (form.fields || []).filter(f => f.t === 'file')) {
    let arr = []; try { arr = JSON.parse(String((q.body || {})['f' + f.id] || '[]').slice(0, 6000)); } catch (e) {}
    const ids = (Array.isArray(arr) ? arr : []).map(x => parseInt(x && x.id, 10)).filter(Number.isInteger).slice(0, 8);
    const metas = ids.length ? await getFilesMeta(ids) : [];
    if (f.r && !metas.length) return r.status(400).json({ error: 'required', label: f.l });
    clean['f' + f.id] = metas.length ? JSON.stringify(metas.map(m => ({ id: m.id, n: String(m.name).slice(0, 60), t: m.mime }))) : '';
  }
  const uq = (form.fields || []).filter(f => f.uniq);
  if (uq.length) { const all = await getSubs(); for (const f of uq) { const v = clean['f' + f.id]; if (v && all.some(x => x['f' + f.id] === v)) return r.status(409).json({ error: 'dup', label: f.l }); } }
  await addSub(clean); r.json({ ok: true });
});
app.get('/api/subs', auth, async (q, r) => r.json(await getSubs()));
app.delete('/api/subs', auth, async (q, r) => { await clearSubs(); r.json({ ok: true }); });
app.get('/api/export.xlsx', auth, async (q, r) => {
  const form = await getForm(), subs = await getSubs();
  const keys = (form.fields || []).filter(f => !['head', 'para', 'divider'].includes(f.t));
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('المسجلين', { views: [{ rightToLeft: true }] });
  ws.columns = [{ header: '#', width: 6 }, { header: 'الوقت', width: 24 }, ...keys.map(f => ({ header: f.l, width: 26 }))];
  ws.getRow(1).font = { bold: true };
  const base = `${q.protocol}://${q.get('host')}`;
  const cellv = (f, v) => { if (f.t !== 'file') return v || ''; try { return JSON.parse(v || '[]').map(x => `${x.n}\n${base}/api/file/${x.id}`).join('\n'); } catch (e) { return v || ''; } };
  subs.forEach((s, i) => ws.addRow([i + 1, s._t, ...keys.map(f => cellv(f, s['f' + f.id]))]));
  ws.eachRow(row => row.eachCell(c => { c.alignment = { wrapText: true, vertical: 'top' }; }));
  r.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  r.setHeader('Content-Disposition', 'attachment; filename="registrants.xlsx"');
  await wb.xlsx.write(r); r.end();
});

const page = (q, r) => r.sendFile(path.join(__dirname, 'public', 'index.html'));
app.get(['/', '/admin'], page);
app.use(express.static(path.join(__dirname, 'public')));

init().then(() => app.listen(process.env.PORT || 3000, () => console.log('running on', process.env.PORT || 3000)))
  .catch(e => { console.error(e); process.exit(1); });
