const express = require('express'), path = require('path'), crypto = require('crypto'), fs = require('fs');
const ExcelJS = require('exceljs'), { Pool } = require('pg');
const app = express();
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
  await pool.query('create table if not exists form_subs(id serial primary key, data jsonb, created timestamptz default now())');
}
const getForm = async () => useDb ? ((await pool.query("select v from form_kv where k='form'")).rows[0] || {}).v || {} : mem.form || {};
const setForm = async f => { if (useDb) await pool.query("insert into form_kv(k,v) values('form',$1) on conflict(k) do update set v=$1", [f]); else { mem.form = f; flush(); } };
const addSub = async d => { if (useDb) await pool.query('insert into form_subs(data) values($1)', [d]); else { mem.subs.push(d); flush(); } };
const getSubs = async () => useDb ? (await pool.query('select data from form_subs order by id')).rows.map(r => r.data) : mem.subs;
const clearSubs = async () => { if (useDb) await pool.query('delete from form_subs'); else { mem.subs = []; flush(); } };

const cookie = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(a => a[0]));
const isAdmin = req => { const t = cookie(req).adm || ''; return t.length === TOKEN.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN)); };
const auth = (req, res, next) => isAdmin(req) ? next() : res.status(401).json({ error: 'unauthorized' });

const hits = new Map();
const limit = (req, res, next) => {
  const k = req.ip, now = Date.now(), a = (hits.get(k) || []).filter(t => now - t < 60000);
  if (a.length >= 30) return res.status(429).json({ error: 'too many requests' });
  a.push(now); hits.set(k, a); next();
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
app.post('/api/submit', limit, async (q, r) => {
  const form = await getForm();
  if (form.on === false) return r.status(403).json({ error: 'closed' });
  const clean = { _t: String((q.body || {})._t || new Date().toLocaleString('ar')).slice(0, 60), _ts: Date.now() };
  for (const [k, v] of Object.entries(q.body || {})) if (/^f\d+$/.test(k)) clean[k] = String(v).slice(0, 2000);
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
  subs.forEach((s, i) => ws.addRow([i + 1, s._t, ...keys.map(f => s['f' + f.id] || '')]));
  r.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  r.setHeader('Content-Disposition', 'attachment; filename="registrants.xlsx"');
  await wb.xlsx.write(r); r.end();
});

const page = (q, r) => r.sendFile(path.join(__dirname, 'public', 'index.html'));
app.get(['/', '/admin'], page);
app.use(express.static(path.join(__dirname, 'public')));

init().then(() => app.listen(process.env.PORT || 3000, () => console.log('running on', process.env.PORT || 3000)))
  .catch(e => { console.error(e); process.exit(1); });
