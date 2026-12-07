// notify.js — إشعارات الردود الجديدة: تيليجرام + بريد (Resend) + واتساب (CallMeBot) + Webhook
// الإعدادات تُحفظ مع كل استمارة (form.config.notify) وتُدخل من: الإعدادات ← إشعارات.
// يتطلب Node 18+ (fetch مدمج). لا يحتاج أي مكتبة إضافية.

const TIMEOUT = 8000;
const KEYS = ['tgToken', 'tgChat', 'mailKey', 'mailTo', 'mailFrom', 'waPhone', 'waKey', 'hook'];

// يُنظّف الإعدادات القادمة من المتصفح: مفاتيح معروفة فقط، نصوص قصيرة
function clean(n) {
  const o = {};
  if (n && typeof n === 'object') for (const k of KEYS) o[k] = String(n[k] == null ? '' : n[k]).trim().slice(0, 500);
  return o;
}

const withTimeout = (url, opts = {}) => {
  const c = new AbortController(), t = setTimeout(() => c.abort(), TIMEOUT);
  return fetch(url, { ...opts, signal: c.signal }).finally(() => clearTimeout(t));
};

function buildMessage(form, sub, n) {
  const title = (form && form.title) || 'الاستمارة';
  const skip = ['head', 'para', 'divider'];
  const lines = ((form && form.fields) || []).filter(f => !skip.includes(f.t)).map(f => {
    let v = sub['f' + f.id];
    if (!v) return null;
    if (f.t === 'file' || f.t === 'photo') { try { v = '📎 ' + JSON.parse(v).length + ' ملف'; } catch (e) {} }
    return `• ${f.l}: ${v}`;
  }).filter(Boolean);
  const head = `📥 رد جديد على «${title}»` + (n ? ` (#${n})` : '');
  return [head, ...lines, sub._t ? `🕒 ${sub._t}` : ''].filter(Boolean).join('\n').slice(0, 3500);
}

const ch = {
  async telegram(c, text) {
    if (!c.tgToken || !c.tgChat) return 'skip';
    const r = await withTimeout(`https://api.telegram.org/bot${encodeURIComponent(c.tgToken).replace('%3A', ':')}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: c.tgChat, text })
    });
    if (!r.ok) throw new Error('تيليجرام رفض الطلب (' + r.status + ') — تأكد من التوكن ورقم المحادثة، وأن البوت بدأت معه محادثة');
    return 'ok';
  },
  async email(c, text, ctx) {
    const to = c.mailTo || ctx.mail || '';
    if (!c.mailKey || !to) return 'skip';
    const r = await withTimeout('https://api.resend.com/emails', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.mailKey },
      body: JSON.stringify({
        from: c.mailFrom || 'Registration <onboarding@resend.dev>',
        to: to.split(',').map(s => s.trim()).filter(Boolean), subject: text.split('\n')[0], text
      })
    });
    if (!r.ok) throw new Error('البريد رفض الطلب (' + r.status + ') — تأكد من المفتاح؛ وبدون دومين موثّق يرسل Resend لبريد حسابك فقط');
    return 'ok';
  },
  async whatsapp(c, text) {
    const phone = (c.waPhone || '').replace(/\D/g, '');
    if (!phone || !c.waKey) return 'skip';
    const r = await withTimeout(`https://api.callmebot.com/whatsapp.php?phone=${phone}&apikey=${encodeURIComponent(c.waKey)}&text=${encodeURIComponent(text)}`);
    if (!r.ok) throw new Error('واتساب رفض الطلب (' + r.status + ') — تأكد من الرقم والمفتاح');
    return 'ok';
  },
  async webhook(c, text, ctx) {
    if (!/^https?:\/\//i.test(c.hook || '')) return 'skip';
    const r = await withTimeout(c.hook, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, form: ctx.title || '', data: ctx.data || {} })
    });
    if (!r.ok) throw new Error('الرابط رفض الطلب (' + r.status + ')');
    return 'ok';
  }
};

async function sendAll(cfg, text, ctx) {
  const c = clean(cfg), names = Object.keys(ch), out = {};
  const res = await Promise.allSettled(names.map(n => ch[n](c, text, ctx)));
  res.forEach((x, i) => { out[names[i]] = x.status === 'fulfilled' ? x.value : 'error: ' + (x.reason && x.reason.name === 'AbortError' ? 'انتهت المهلة' : x.reason && x.reason.message); });
  return out;
}

// بعد حفظ كل رد: لا يُنتظر ولا يرمي أخطاء، فلا يؤثر على تسجيل الرد.
function notify(form, sub, n) {
  if (!form || !form.notify) return;
  sendAll(form.notify, buildMessage(form, sub, n), { mail: form.mail, title: form.title, data: sub })
    .then(o => { for (const k in o) if (o[k].startsWith('error')) console.error('notify', k, o[k]); })
    .catch(e => console.error('notify failed', e.message));
}

module.exports = notify;
module.exports.sendAll = sendAll;
module.exports.clean = clean;
module.exports.buildMessage = buildMessage;
