'use strict';
/*
 * 株式会社アローズ「アローズ ワーカー窓口」
 * ワーカー登録フォーム / 給与振込予約フォーム / 募集中の仕事 / 予約集計・管理画面
 * Zero-dependency Node.js app. Data is stored in a JSON file (DATA_FILE env, default ./data.json).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || '';

/* ---------------- JST date helpers ---------------- */
const HOLIDAYS = new Set([
  // 2026
  '2026-01-01','2026-01-12','2026-02-11','2026-02-23','2026-03-20','2026-04-29',
  '2026-05-03','2026-05-04','2026-05-05','2026-05-06','2026-07-20','2026-08-11',
  '2026-09-21','2026-09-22','2026-09-23','2026-10-12','2026-11-03','2026-11-23',
  // 2027
  '2027-01-01','2027-01-11','2027-02-11','2027-02-23','2027-03-21','2027-03-22',
  '2027-04-29','2027-05-03','2027-05-04','2027-05-05','2027-07-19','2027-08-11',
  '2027-09-20','2027-09-23','2027-10-11','2027-11-03','2027-11-23',
]);
const WD = ['日', '月', '火', '水', '木', '金', '土'];

function nowJST() {
  // Current time in Asia/Tokyo as a Date whose UTC fields mirror JST wall time.
  const s = new Date().toLocaleString('en-US', { timeZone: 'Asia/Tokyo' });
  return new Date(s);
}
function fmt(d) {
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}
function fmtJP(d) {
  return `${d.getMonth() + 1}月${d.getDate()}日（${WD[d.getDay()]}）`;
}
function parseDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function addDays(d, n) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() + n);
  return x;
}
function isBusinessDay(d) {
  const w = d.getDay();
  return w !== 0 && w !== 6 && !HOLIDAYS.has(fmt(d));
}
function nextBusinessDay(d) {
  let x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  while (!isBusinessDay(x)) x = addDays(x, 1);
  return x;
}
// Raw payday candidates are Mon(1)/Wed(3)/Fri(5); if that day is a holiday, payday moves to the next business day.
function paydayOnOrAfter(from) {
  let d = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  for (let i = 0; i < 40; i++) {
    const w = d.getDay();
    if (w === 1 || w === 3 || w === 5) {
      const shifted = nextBusinessDay(d);
      if (shifted >= new Date(from.getFullYear(), from.getMonth(), from.getDate())) return shifted;
    }
    d = addDays(d, 1);
  }
  return d;
}
// Reservation day for a payday, based on the payday's weekday after any holiday shift:
// Wed pay -> Mon (same week), Fri pay -> Wed (same week), Mon pay -> previous Thu. Tue/Thu (shifted) -> 2 business days before.
function reservationDayFor(payday) {
  const w = payday.getDay();
  if (w === 3) return addDays(payday, -2); // Wed -> Mon
  if (w === 5) return addDays(payday, -2); // Fri -> Wed
  if (w === 1) return addDays(payday, -4); // Mon -> previous Thu
  // Shifted payday (Tue/Thu): reserve 2 business days before
  let d = new Date(payday.getFullYear(), payday.getMonth(), payday.getDate());
  let count = 0;
  while (count < 2) {
    d = addDays(d, -1);
    if (isBusinessDay(d)) count++;
  }
  return d;
}
function upcomingPaydays(n, from) {
  const out = [];
  let cursor = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  const seen = new Set();
  while (out.length < n) {
    const p = paydayOnOrAfter(cursor);
    const key = fmt(p);
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ payday: p, paydayStr: key, reserveDay: reservationDayFor(p), reserveStr: fmt(reservationDayFor(p)) });
    }
    cursor = addDays(p, 1);
  }
  return out;
}

/* ---------------- storage ---------------- */
function loadData() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const d = JSON.parse(raw);
    return { workers: d.workers || [], reservations: d.reservations || [], jobs: d.jobs || [], applications: d.applications || [] };
  } catch (e) {
    return { workers: [], reservations: [], jobs: [], applications: [] };
  }
}
function saveData(d) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(d, null, 2), 'utf8');
}
function uid() {
  return crypto.randomBytes(6).toString('hex');
}

/* ---------------- http helpers ---------------- */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => resolve(new URLSearchParams(b)));
  });
}
function send(res, code, html, type) {
  res.writeHead(code, { 'Content-Type': type || 'text/html; charset=utf-8' });
  res.end(html);
}
function redirect(res, to) {
  res.writeHead(303, { Location: to });
  res.end();
}
function checkAdmin(req) {
  if (!ADMIN_PASS) return false;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const decoded = Buffer.from(h.slice(6), 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  const u = decoded.slice(0, idx), p = decoded.slice(idx + 1);
  const okU = crypto.timingSafeEqual(Buffer.from(u.padEnd(64)), Buffer.from(ADMIN_USER.padEnd(64)));
  const okP = crypto.timingSafeEqual(Buffer.from(p.padEnd(128)), Buffer.from(ADMIN_PASS.padEnd(128)));
  return okU && okP && u === ADMIN_USER;
}
function requireAdmin(req, res) {
  if (!ADMIN_PASS) {
    send(res, 503, '<h1>管理画面は未設定です</h1><p>サーバーの環境変数 ADMIN_PASS を設定してください。</p>');
    return false;
  }
  if (!checkAdmin(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="arrows-admin"', 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h1>ログインが必要です</h1>');
    return false;
  }
  return true;
}

/* ---------------- page templates ---------------- */
const CSS = `
:root{--green:#06c755;--navy:#1f3a5f;--bg:#eef7f0;--card:#fff;--line:#d9dee3;--muted:#667;--red:#d33;--amber:#fff7d6}
*{box-sizing:border-box}
body{margin:0;font-family:"Hiragino Kaku Gothic ProN","Noto Sans CJK JP",sans-serif;background:var(--bg);color:#222}
.wrap{max-width:480px;margin:0 auto;padding:16px 12px 40px}
.wrap-wide{max-width:1080px;margin:0 auto;padding:20px 14px 48px}
.head{text-align:center;padding:18px 0 6px}
.head .badge{display:inline-block;background:var(--green);color:#fff;border-radius:999px;padding:3px 12px;font-size:12px;font-weight:700}
.head h1{font-size:22px;margin:10px 0 4px;color:var(--navy)}
.head p{margin:0;color:var(--muted);font-size:13px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px 16px;margin-top:14px}
label.fl{display:block;font-weight:700;font-size:14px;margin:16px 0 6px}
label.fl:first-child{margin-top:0}
.req{display:inline-block;background:var(--red);color:#fff;font-size:11px;border-radius:4px;padding:1px 7px;margin-left:6px;vertical-align:2px}
.opt{display:inline-block;background:#999;color:#fff;font-size:11px;border-radius:4px;padding:1px 7px;margin-left:6px;vertical-align:2px}
input[type=text],input[type=tel],input[type=date],textarea,select{width:100%;border:1px solid var(--line);border-radius:10px;padding:11px 12px;font-size:16px;background:#fff}
textarea{min-height:84px;resize:vertical}
.hint{font-size:12px;color:var(--muted);margin-top:5px}
.chips{display:flex;flex-wrap:wrap;gap:8px}
.chips label{border:1px solid var(--line);border-radius:999px;padding:8px 14px;font-size:14px;cursor:pointer;background:#fff}
.chips input{display:none}
.chips label:has(input:checked){background:var(--green);color:#fff;border-color:var(--green);font-weight:700}
.radio-list{display:grid;gap:10px}
.radio-list label{border:1px solid var(--line);border-radius:12px;padding:12px 14px;display:block;cursor:pointer;font-size:14px}
.radio-list label:has(input:checked){border-color:var(--green);background:#f2fbf5;font-weight:700}
.radio-list input{margin-right:8px}
.btn{display:block;width:100%;background:var(--navy);color:#fff;border:0;border-radius:12px;padding:15px;font-size:17px;font-weight:700;cursor:pointer;margin-top:22px}
.btn-green{background:var(--green)}
.note{background:var(--amber);border:1px solid #ecd97e;border-radius:12px;padding:12px 14px;font-size:13px;margin-top:14px}
.info{background:#f4f6f8;border:1px solid var(--line);border-radius:12px;padding:12px 14px;font-size:13px;margin-top:14px}
.alert-ok{background:#e9fbeF;border:1px solid var(--green);border-radius:12px;padding:14px;font-size:14px;margin-top:14px}
.alert-ng{background:#fdeeee;border:1px solid var(--red);border-radius:12px;padding:14px;font-size:14px;margin-top:14px}
.job{border:1px solid var(--line);border-radius:14px;padding:16px;margin-top:12px;background:#fff}
.job .date{display:inline-block;background:#222;color:#fff;border-radius:8px;padding:3px 10px;font-weight:700;font-size:14px}
.job .left{float:right;font-weight:700;color:var(--green)}
.job .left.few{color:var(--red)}
.job h3{margin:10px 0 6px;font-size:16px}
.tag{display:inline-block;background:#eef1f4;border-radius:6px;padding:2px 9px;font-size:12px;margin-right:6px}
.menu{display:grid;gap:12px;margin-top:16px}
.menu a{display:block;background:#fff;border:1px solid var(--line);border-radius:14px;padding:18px 16px;text-decoration:none;color:var(--navy);font-weight:700;font-size:16px}
table{width:100%;border-collapse:collapse;font-size:13px;background:#fff}
th,td{border:1px solid var(--line);padding:8px 9px;text-align:left;vertical-align:top}
th{background:#f4f6f8}
tr.flag{background:#fdeeee}
.pill{display:inline-block;border-radius:999px;padding:2px 10px;font-size:12px;font-weight:700}
.pill-blue{background:#e3ecff}.pill-yellow{background:#fff3bf}.pill-green{background:#d3f9d8}.pill-gray{background:#e9ecef}.pill-red{background:#ffe3e3}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0}
.tabs a{border:1px solid var(--line);background:#fff;border-radius:10px;padding:9px 13px;text-decoration:none;color:#222;font-size:13px}
.tabs a.on{background:var(--navy);color:#fff;font-weight:700}
.summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-top:14px}
.summary .box{background:#fff;border:1px solid var(--line);border-radius:12px;padding:14px}
.summary .num{font-size:24px;font-weight:800;color:var(--navy)}
form.inline{display:inline}
.small{font-size:12px;color:var(--muted)}
`;

function page(title, inner, wide) {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} | アローズ ワーカー窓口</title><style>${CSS}</style></head>
<body><div class="${wide ? 'wrap-wide' : 'wrap'}">${inner}</div></body></html>`;
}
function head(title, sub) {
  return `<div class="head"><span class="badge">アローズ ワーカー窓口</span><h1>${esc(title)}</h1><p>${esc(sub || '株式会社アローズ')}</p></div>`;
}

/* --- top --- */
function topPage() {
  return page('アローズ ワーカー窓口', `
    ${head('アローズ ワーカー窓口', '株式会社アローズ（軽作業請負業）')}
    <div class="menu">
      <a href="/register">ワーカー登録</a>
      <a href="/jobs">募集中の仕事</a>
      <a href="/reserve">給与振込予約</a>
      <a href="/admin">管理画面（会社用）</a>
    </div>`);
}

/* --- worker registration --- */
function registerPage(msg) {
  const days = ['月', '火', '水', '木', '金', '土', '日'].map((d) =>
    `<label><input type="checkbox" name="days" value="${d}">${d}</label>`).join('');
  const works = ['ピッキング', '仕分け', '梱包', '検品', 'ラベル貼り', 'その他'].map((w) =>
    `<label><input type="checkbox" name="works" value="${w}">${w}</label>`).join('');
  return page('ワーカー登録', `
    ${head('ワーカー登録')}
    ${msg || ''}
    <div class="card">
      <p style="margin-top:0;font-size:14px">お仕事のご紹介に必要な情報を入力してください。<strong>銀行口座番号やマイナンバーは、このフォームではお聞きしません。</strong></p>
      <form method="post" action="/register">
        <label class="fl">氏名<span class="req">必須</span></label>
        <input type="text" name="name" placeholder="漢字フルネームで入力してください" required>
        <label class="fl">フリガナ<span class="req">必須</span></label>
        <input type="text" name="kana" placeholder="カタカナで入力してください" required>
        <label class="fl">携帯電話番号<span class="req">必須</span></label>
        <input type="tel" name="phone" placeholder="090-XXXX-XXXX" required>
        <div class="hint">登録の照合と、会社からの連絡に使います。</div>
        <label class="fl">生年月日<span class="req">必須</span></label>
        <input type="date" name="birth" required>
        <label class="fl">希望の勤務エリア<span class="req">必須</span></label>
        <input type="text" name="area" placeholder="市区町村で入力してください" required>
        <label class="fl">勤務できる曜日<span class="req">必須</span></label>
        <div class="chips">${days}</div>
        <div class="hint">複数選択できます。当てはまる曜日をすべて選んでください。</div>
        <label class="fl">希望の作業<span class="opt">任意</span></label>
        <div class="chips">${works}</div>
        <label class="fl">軽作業の経験<span class="opt">任意</span></label>
        <div class="chips">
          <label><input type="radio" name="exp" value="あり">あり</label>
          <label><input type="radio" name="exp" value="なし">なし</label>
        </div>
        <label class="fl">会社への連絡事項<span class="opt">任意</span></label>
        <textarea name="note"></textarea>
        <label class="fl">個人情報の取り扱いへの同意<span class="req">必須</span></label>
        <label style="font-size:14px"><input type="checkbox" name="agree" value="1" required> 個人情報の取り扱いに同意します</label>
        <div class="hint">入力いただいた情報は、ワーカー登録とお仕事のご案内にのみ使用します。</div>
        <button class="btn" type="submit">登録する</button>
        <div class="hint" style="text-align:center">送信すると、受け付けの自動返信がLINEに届きます</div>
      </form>
    </div>`);
}

/* --- jobs --- */
function jobsPage(data, msg) {
  const open = data.jobs.filter((j) => j.open);
  const cards = open.map((j) => `
    <div class="job">
      <span class="date">${esc(j.dateLabel)}</span>
      <span class="left ${j.remaining <= 1 ? 'few' : ''}">あと${esc(j.remaining)}名</span>
      <h3>${esc(j.site)}</h3>
      <div><span class="tag">${esc(j.work)}</span></div>
      <div class="hint">勤務時間：${esc(j.hours || '—')}</div>
      <form method="post" action="/jobs/apply" style="margin-top:10px">
        <input type="hidden" name="jobId" value="${esc(j.id)}">
        <input type="text" name="name" placeholder="お名前" required style="margin-bottom:8px">
        <input type="tel" name="phone" placeholder="携帯電話番号" required>
        <button class="btn btn-green" type="submit">応募する</button>
      </form>
    </div>`).join('');
  return page('募集中の仕事', `
    ${head('募集中の仕事')}
    ${msg || ''}
    <div class="card" style="padding-top:6px">
      <p style="font-size:14px">募集中の仕事は <strong>${open.length}件</strong> です。入りたい仕事の「応募する」を押してください。割り当て（引当）は会社側で行い、確定したらLINEでお知らせします。</p>
      ${cards || '<p class="small">現在、募集中の仕事はありません。</p>'}
    </div>`);
}

/* --- salary transfer reservation --- */
function reservePage(msg) {
  const now = nowJST();
  const options = upcomingPaydays(3, now);
  const radios = options.map((o, i) => `
    <label><input type="radio" name="payday" value="${o.paydayStr}" ${i === 0 ? 'checked' : ''}>
    ${fmtJP(o.payday)} 振込（予約日は ${fmtJP(o.reserveDay)} 0〜17時）</label>`).join('');
  const next = options.find((o) => o.reserveStr >= fmt(now)) || options[0];
  return page('給与振込予約', `
    ${head('給与振込予約')}
    ${msg || ''}
    <div class="note"><strong>次の予約日・受付時間 0〜17時</strong><br>
    ${fmtJP(next.payday)} 振込分の予約日は ${fmtJP(next.reserveDay)} 0〜17時です。<br>
    予約日の0時〜17時までに、このフォームから予約してください。17時を過ぎると受け付けできません。</div>
    <div class="info">振込先は<strong>登録済みの口座</strong>です。口座番号の入力は不要です。金額は会社がIBCで確定し、予約後に<strong>振込予定の明細</strong>をお送りします。</div>
    <div class="card">
      <form method="post" action="/reserve">
        <label class="fl">氏名<span class="req">必須</span></label>
        <input type="text" name="name" placeholder="ワーカー登録と同じ氏名を入力してください" required>
        <label class="fl">対象の勤務期間<span class="req">必須</span></label>
        <div style="display:flex;gap:8px;align-items:center">
          <input type="date" name="periodFrom" required>〜<input type="date" name="periodTo" required>
        </div>
        <div class="hint">今回の振込で精算したい勤務の期間を選んでください。</div>
        <label class="fl">振込日<span class="req">必須</span></label>
        <div class="radio-list">${radios}</div>
        <div class="hint">振込日は月・水・金です（祭日の場合は翌日）。予約は予約日の0時〜17時までです。月曜予約→水曜振込、水曜予約→金曜振込、木曜予約→翌月曜振込です。</div>
        <label class="fl">会社への連絡事項<span class="opt">任意</span></label>
        <textarea name="note"></textarea>
        <button class="btn" type="submit">予約する</button>
        <div class="hint" style="text-align:center">送信すると、受け付けの自動返信がLINEに届きます</div>
      </form>
    </div>`);
}

/* ---------------- admin ---------------- */
const STATUSES = ['受付済み', '金額確定', '金額確認済み', 'フェローズ依頼済み', '振込完了'];
const PILL = { '受付済み': 'pill-blue', '金額確定': 'pill-yellow', '金額確認済み': 'pill-green', 'フェローズ依頼済み': 'pill-gray', '振込完了': 'pill-green', '要確認': 'pill-red' };

function adminPage(data, paydayParam) {
  const now = nowJST();
  const upcoming = upcomingPaydays(3, addDays(now, -14));
  const tabDates = [...new Set([...upcoming.map((o) => o.paydayStr), ...data.reservations.map((r) => r.payday)])].sort();
  const active = paydayParam && tabDates.includes(paydayParam) ? paydayParam : (tabDates.find((d) => d >= fmt(now)) || tabDates[tabDates.length - 1] || fmt(now));
  const rows = data.reservations.filter((r) => r.payday === active);
  const tabs = tabDates.map((d) => {
    const n = data.reservations.filter((r) => r.payday === d).length;
    return `<a href="/admin?payday=${d}" class="${d === active ? 'on' : ''}">${fmtJP(parseDate(d))} 振込 ${n}件</a>`;
  }).join('');
  const summary = `
    <div class="summary">
      <div class="box"><div class="small">予約件数</div><div class="num">${rows.length}件</div></div>
      <div class="box"><div class="small">金額確定済み（IBC）</div><div class="num">${rows.filter((r) => r.amount).length}件</div></div>
      <div class="box"><div class="small">金額確認済み（双方）</div><div class="num">${rows.filter((r) => ['金額確認済み', 'フェローズ依頼済み', '振込完了'].includes(r.status)).length}件</div></div>
      <div class="box"><div class="small">⚠ 要確認（照合不一致）</div><div class="num">${rows.filter((r) => r.ibc === 'mismatch').length}件</div></div>
    </div>`;
  const trs = rows.map((r) => `
    <tr class="${r.ibc === 'mismatch' ? 'flag' : ''}">
      <td>${esc(r.name)}<div class="small">${esc(r.createdAt || '')}</div></td>
      <td>${esc(r.periodFrom)} 〜 ${esc(r.periodTo)}</td>
      <td>${r.ibc === 'match' ? '✓ 一致' : r.ibc === 'mismatch' ? '⚠ 一致しない' : '未照合'}</td>
      <td>${r.amount ? esc(Number(r.amount).toLocaleString()) + '円' : 'IBCで確定'}</td>
      <td><span class="pill ${PILL[r.status] || 'pill-gray'}">${esc(r.status)}</span></td>
      <td>
        <form class="inline" method="post" action="/admin/reservation/update">
          <input type="hidden" name="id" value="${esc(r.id)}">
          <select name="ibc">
            <option value="pending" ${r.ibc === 'pending' ? 'selected' : ''}>未照合</option>
            <option value="match" ${r.ibc === 'match' ? 'selected' : ''}>一致</option>
            <option value="mismatch" ${r.ibc === 'mismatch' ? 'selected' : ''}>一致しない</option>
          </select>
          <input type="text" name="amount" value="${esc(r.amount || '')}" placeholder="金額" style="width:100px">
          <select name="status">${STATUSES.map((s) => `<option ${r.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select>
          <button type="submit">更新</button>
        </form>
        <form class="inline" method="post" action="/admin/reservation/delete" onsubmit="return confirm('削除しますか？')">
          <input type="hidden" name="id" value="${esc(r.id)}"><button type="submit">削除</button>
        </form>
      </td>
    </tr>`).join('');
  const workers = data.workers.slice().reverse().map((w) => `
    <tr><td>${esc(w.name)}</td><td>${esc(w.kana)}</td><td>${esc(w.phone)}</td><td>${esc(w.birth)}</td>
    <td>${esc(w.area)}</td><td>${esc((w.days || []).join('・'))}</td><td>${esc((w.works || []).join('・'))}</td>
    <td>${esc(w.exp || '')}</td><td>${esc(w.note || '')}</td><td class="small">${esc(w.createdAt || '')}</td>
    <td><form class="inline" method="post" action="/admin/worker/delete" onsubmit="return confirm('この登録を削除しますか？')"><input type="hidden" name="id" value="${esc(w.id)}"><button type="submit">削除</button></form></td></tr>`).join('');
  const jobs = data.jobs.map((j) => `
    <tr><td>${esc(j.dateLabel)}</td><td>${esc(j.site)}</td><td>${esc(j.work)}</td><td>${esc(j.hours || '—')}</td>
    <td>あと${esc(j.remaining)}名</td><td>${j.open ? '掲載中' : '取り下げ'}</td>
    <td><form class="inline" method="post" action="/admin/job/toggle"><input type="hidden" name="id" value="${esc(j.id)}"><button type="submit">${j.open ? '取り下げる' : '掲載する'}</button></form>
    <form class="inline" method="post" action="/admin/job/delete" onsubmit="return confirm('削除しますか？')"><input type="hidden" name="id" value="${esc(j.id)}"><button type="submit">削除</button></form></td></tr>`).join('');
  const apps = data.applications.slice().reverse().map((a) => {
    const j = data.jobs.find((x) => x.id === a.jobId) || {};
    return `<tr><td>${esc(a.name)}</td><td>${esc(a.phone)}</td><td>${esc(j.site || '(削除済み)')}</td><td>${esc(j.dateLabel || '')}</td><td class="small">${esc(a.createdAt || '')}</td></tr>`;
  }).join('');
  return page('予約集計・管理画面', `
    ${head('給与振込予約の集計', 'アローズ ワーカー窓口 — 管理画面')}
    <div class="tabs">${tabs}</div>
    ${summary}
    <div class="card">
      <h2 style="margin-top:0;font-size:16px">予約一覧（${fmtJP(parseDate(active))} 振込分）</h2>
      <p><a href="/admin/reservations.csv?payday=${active}">⤓ CSVで出力</a></p>
      <table><tr><th>氏名</th><th>対象の勤務期間</th><th>IBC照合</th><th>金額</th><th>処理ステータス</th><th>操作</th></tr>
      ${trs || '<tr><td colspan="6" class="small">この振込日の予約はまだありません。</td></tr>'}</table>
      <p class="small">進み方：受付済み → 金額確定 → 金額確認（双方）→ フェローズ依頼済み → 振込完了。要確認はIBC照合で一致しなかった予約です。金額はこの画面では決めず、IBCで確定した金額を記録します。口座番号はこの画面に表示しません。</p>
    </div>
    <div class="card">
      <h2 style="margin-top:0;font-size:16px">ワーカー登録一覧（${data.workers.length}件）</h2>
      <table><tr><th>氏名</th><th>フリガナ</th><th>携帯電話</th><th>生年月日</th><th>希望エリア</th><th>曜日</th><th>希望の作業</th><th>経験</th><th>連絡事項</th><th>登録日時</th><th>操作</th></tr>
      ${workers || '<tr><td colspan="11" class="small">登録はまだありません。</td></tr>'}</table>
    </div>
    <div class="card">
      <h2 style="margin-top:0;font-size:16px">募集中の仕事（掲載管理）</h2>
      <form method="post" action="/admin/job/add" style="display:grid;gap:8px;max-width:560px">
        <input type="text" name="dateLabel" placeholder="日付表示（例：12月4日（金））" required>
        <input type="text" name="site" placeholder="現場名" required>
        <input type="text" name="work" placeholder="作業内容（例：倉庫作業）" required>
        <input type="text" name="hours" placeholder="勤務時間（例：9:00〜17:00、空欄可）">
        <input type="text" name="remaining" placeholder="残り枠（人数）" required>
        <button class="btn btn-green" type="submit" style="margin-top:4px">仕事を追加する</button>
      </form>
      <table style="margin-top:14px"><tr><th>日付</th><th>現場名</th><th>作業内容</th><th>勤務時間</th><th>残り枠</th><th>状態</th><th>操作</th></tr>
      ${jobs || '<tr><td colspan="7" class="small">掲載中の仕事はありません。</td></tr>'}</table>
      <h3 style="font-size:14px;margin-top:20px">応募一覧（${data.applications.length}件）</h3>
      <table><tr><th>氏名</th><th>携帯電話</th><th>現場</th><th>日付</th><th>応募日時</th></tr>
      ${apps || '<tr><td colspan="5" class="small">応募はまだありません。</td></tr>'}</table>
    </div>`, true);
}

function csvOf(rows) {
  const headLine = '氏名,対象期間開始,対象期間終了,振込日,IBC照合,金額,ステータス,連絡事項,受付日時';
  const lines = rows.map((r) => [r.name, r.periodFrom, r.periodTo, r.payday, r.ibc, r.amount || '', r.status, (r.note || '').replace(/[,\n]/g, ' '), r.createdAt || '']
    .map((v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`).join(','));
  return '﻿' + headLine + '\n' + lines.join('\n');
}

/* ---------------- routes ---------------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const data = loadData();
  try {
    if (req.method === 'GET' && p === '/') return send(res, 200, topPage());

    if (req.method === 'GET' && p === '/register') return send(res, 200, registerPage());
    if (req.method === 'POST' && p === '/register') {
      const f = await readBody(req);
      const days = f.getAll('days'), works = f.getAll('works');
      const w = {
        id: uid(), name: f.get('name') || '', kana: f.get('kana') || '', phone: f.get('phone') || '',
        birth: f.get('birth') || '', area: f.get('area') || '', days, works,
        exp: f.get('exp') || '', note: f.get('note') || '', createdAt: nowJST().toLocaleString('ja-JP'),
      };
      if (!w.name || !w.kana || !w.phone || !w.birth || !w.area || days.length === 0 || !f.get('agree')) {
        return send(res, 400, registerPage('<div class="alert-ng">必須項目が不足しています。入力内容をご確認ください。</div>'));
      }
      data.workers.push(w); saveData(data);
      return send(res, 200, registerPage('<div class="alert-ok">登録を受け付けました。内容を確認のうえ、登録完了のご連絡をします。</div>'));
    }

    if (req.method === 'GET' && p === '/jobs') return send(res, 200, jobsPage(data));
    if (req.method === 'POST' && p === '/jobs/apply') {
      const f = await readBody(req);
      const job = data.jobs.find((j) => j.id === f.get('jobId') && j.open);
      if (!job) return send(res, 404, jobsPage(data, '<div class="alert-ng">その仕事は募集を終了しました。</div>'));
      data.applications.push({ id: uid(), jobId: job.id, name: f.get('name') || '', phone: f.get('phone') || '', createdAt: nowJST().toLocaleString('ja-JP') });
      saveData(data);
      return send(res, 200, jobsPage(data, '<div class="alert-ok">応募しました。割り当てが確定したらLINEでお知らせします。</div>'));
    }

    if (req.method === 'GET' && p === '/reserve') return send(res, 200, reservePage());
    if (req.method === 'POST' && p === '/reserve') {
      const f = await readBody(req);
      const paydayStr = f.get('payday') || '';
      const now = nowJST();
      const opt = upcomingPaydays(6, addDays(now, -10)).find((o) => o.paydayStr === paydayStr);
      if (!opt) return send(res, 400, reservePage('<div class="alert-ng">振込日の選択が正しくありません。</div>'));
      const todayStr = fmt(now);
      if (opt.reserveStr !== todayStr) {
        return send(res, 200, reservePage('<div class="alert-ng">今日は給料予約日ではありませんので、改めて別日に予約お願いします。</div>'));
      }
      if (now.getHours() >= 17) {
        return send(res, 200, reservePage('<div class="alert-ng">本日の予約受付は17時で終了しました。改めて別日に予約お願いします。</div>'));
      }
      const r = {
        id: uid(), name: f.get('name') || '', periodFrom: f.get('periodFrom') || '', periodTo: f.get('periodTo') || '',
        payday: paydayStr, note: f.get('note') || '', ibc: 'pending', amount: '', status: '受付済み',
        createdAt: now.toLocaleString('ja-JP'),
      };
      if (!r.name || !r.periodFrom || !r.periodTo) {
        return send(res, 400, reservePage('<div class="alert-ng">必須項目が不足しています。入力内容をご確認ください。</div>'));
      }
      data.reservations.push(r); saveData(data);
      return send(res, 200, reservePage('<div class="alert-ok">給与振込予約を受け付けました。</div>'));
    }

    if (p.startsWith('/admin')) {
      if (!requireAdmin(req, res)) return;
      if (req.method === 'GET' && p === '/admin') return send(res, 200, adminPage(data, url.searchParams.get('payday')));
      if (req.method === 'GET' && p === '/admin/reservations.csv') {
        const payday = url.searchParams.get('payday') || '';
        const rows = data.reservations.filter((r) => r.payday === payday);
        return send(res, 200, csvOf(rows), 'text/csv; charset=utf-8');
      }
      if (req.method === 'POST' && p === '/admin/reservation/update') {
        const f = await readBody(req);
        const r = data.reservations.find((x) => x.id === f.get('id'));
        if (r) {
          r.ibc = f.get('ibc') || r.ibc;
          r.amount = (f.get('amount') || '').replace(/[^0-9]/g, '');
          r.status = f.get('status') || r.status;
          saveData(data);
        }
        return redirect(res, '/admin?payday=' + (r ? r.payday : ''));
      }
      if (req.method === 'POST' && p === '/admin/reservation/delete') {
        const f = await readBody(req);
        const r = data.reservations.find((x) => x.id === f.get('id'));
        data.reservations = data.reservations.filter((x) => x.id !== f.get('id'));
        saveData(data);
        return redirect(res, '/admin?payday=' + (r ? r.payday : ''));
      }
      if (req.method === 'POST' && p === '/admin/worker/delete') {
        const f = await readBody(req);
        data.workers = data.workers.filter((x) => x.id !== f.get('id'));
        saveData(data);
        return redirect(res, '/admin');
      }
      if (req.method === 'POST' && p === '/admin/job/add') {
        const f = await readBody(req);
        data.jobs.push({
          id: uid(), dateLabel: f.get('dateLabel') || '', site: f.get('site') || '', work: f.get('work') || '',
          hours: f.get('hours') || '', remaining: parseInt(f.get('remaining') || '0', 10) || 0, open: true,
        });
        saveData(data);
        return redirect(res, '/admin');
      }
      if (req.method === 'POST' && p === '/admin/job/toggle') {
        const f = await readBody(req);
        const j = data.jobs.find((x) => x.id === f.get('id'));
        if (j) { j.open = !j.open; saveData(data); }
        return redirect(res, '/admin');
      }
      if (req.method === 'POST' && p === '/admin/job/delete') {
        const f = await readBody(req);
        data.jobs = data.jobs.filter((x) => x.id !== f.get('id'));
        saveData(data);
        return redirect(res, '/admin');
      }
    }

    return send(res, 404, page('404', '<h1>ページが見つかりません</h1>'));
  } catch (e) {
    console.error(e);
    return send(res, 500, page('エラー', '<h1>エラーが発生しました</h1>'));
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`arrows-worker-app listening on :${PORT}`));
}
module.exports = { upcomingPaydays, reservationDayFor, paydayOnOrAfter, fmt, fmtJP, nowJST };
