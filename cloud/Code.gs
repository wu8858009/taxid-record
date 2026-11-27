/**
 * 統編紀錄系統 — Google 雲端同步後端（Apps Script，綁定在試算表上）
 *
 * 分頁「統編紀錄」：一個統編一列，可直接在試算表查看、修改、新增（手動修改會同步回 App）。
 * 要刪除請把「已刪除」填「是」，不要整列刪掉（整列刪掉的話，其他裝置不會知道）。
 * 每列有「更新時間」(毫秒) 與「版本」：App 以更新時間決定新舊，以版本只下載有變動的列。
 * 使用次數、最近使用各裝置取最大值，不會蓋掉別台的編輯。
 * 密碼：第一次從 App 連線（ping）時設定，存成 SHA-256 雜湊在指令碼屬性 PW_HASH。
 * 每週自動檢查（v1.3）：每週一早上向公司登記資料查詢所有統編，狀態變成歇業／解散或登記名稱改變時寄信通知。
 *   第一次要在編輯器執行 setupWeekly() 完成授權（需要「連外網路、寄信、觸發器」權限）。
 *   檢查結果只改「登記狀態、狀態檢查時間、登記名稱」，不動「更新時間」，所以不會蓋掉使用者在 App 的修改。
 */

const SHEET = '統編紀錄';
const HEAD = ['統一編號', '公司名稱／抬頭', '負責人', '地址', '電話', '聯絡人', 'Email', '分類', '備註', '常用', '登記狀態',
  '使用次數', '最近使用', '已刪除', '建立時間(ms)', '最近使用(ms)', '更新時間', '版本', '狀態檢查(ms)', '登記名稱'];
const C = { no: 0, name: 1, boss: 2, addr: 3, tel: 4, contact: 5, email: 6, tags: 7, note: 8, star: 9, status: 10,
  uses: 11, usedText: 12, deleted: 13, created: 14, lastUsed: 15, at: 16, ver: 17, st: 18, regName: 19 };
const TEXT_COLS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 13, 20]; // 1 起算：統編、電話等保留開頭的 0，= + 開頭不當公式

function str_(v) { return v == null ? '' : String(v); }
function num_(v) { const n = Number(v); return isFinite(n) ? n : 0; }
function yes_(v) { return v === true || v === '是' || v === 'TRUE' || v === 'true' || v === 1 || v === '★' || v === 'V' || v === 'v'; }
function no_(v) {
  let s = str_(v).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/\D/g, '');
  if (/^\d{6,7}$/.test(s)) s = ('00' + s).slice(-8); // 試算表把開頭的 0 吃掉了
  return s;
}
function when_(ms) { return ms ? Utilities.formatDate(new Date(ms), 'Asia/Taipei', 'yyyy/MM/dd HH:mm') : ''; }
function props_() { return PropertiesService.getScriptProperties(); }
function rev_() { return num_(props_().getProperty('REV')); }
function hash_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, 'taxid:' + s, Utilities.Charset.UTF_8)
    .map((b) => ('0' + ((b + 256) % 256).toString(16)).slice(-2)).join('');
}
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

function toRow_(r, rev) {
  const a = [];
  a[C.no] = no_(r.no); a[C.name] = str_(r.name); a[C.boss] = str_(r.boss); a[C.addr] = str_(r.addr); a[C.tel] = str_(r.tel);
  a[C.contact] = str_(r.contact); a[C.email] = str_(r.email); a[C.tags] = (Array.isArray(r.tags) ? r.tags : []).join('、');
  a[C.note] = str_(r.note); a[C.star] = r.star ? '是' : ''; a[C.status] = str_(r.status);
  a[C.uses] = num_(r.uses) || ''; a[C.usedText] = when_(num_(r.lastUsed)); a[C.deleted] = r.deleted ? '是' : '';
  a[C.created] = num_(r.createdAt) || ''; a[C.lastUsed] = num_(r.lastUsed) || ''; a[C.at] = num_(r.at); a[C.ver] = rev;
  a[C.st] = num_(r.st) || ''; a[C.regName] = str_(r.regName);
  return a;
}
function fromRow_(a) {
  return {
    no: no_(a[C.no]), name: str_(a[C.name]).trim(), boss: str_(a[C.boss]).trim(), addr: str_(a[C.addr]).trim(), tel: str_(a[C.tel]).trim(),
    contact: str_(a[C.contact]).trim(), email: str_(a[C.email]).trim(),
    tags: str_(a[C.tags]).split(/[,，、;；]/).map((s) => s.trim()).filter(Boolean),
    note: str_(a[C.note]).trim(), star: yes_(a[C.star]), status: str_(a[C.status]).trim(),
    uses: num_(a[C.uses]), lastUsed: num_(a[C.lastUsed]), deleted: yes_(a[C.deleted]), createdAt: num_(a[C.created]), at: num_(a[C.at]),
    st: num_(a[C.st]), regName: str_(a[C.regName]).trim(),
  };
}

function sheet_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(SHEET);
  if (!sh) {
    sh = ss.insertSheet(SHEET);
    sh.getRange(1, 1, 1, HEAD.length).setValues([HEAD]).setFontWeight('bold');
    sh.setFrozenRows(1);
    const first = ss.getSheetByName('工作表1') || ss.getSheetByName('Sheet1');
    if (first && first.getLastRow() === 0) ss.deleteSheet(first);
  } else if (sh.getLastColumn() < HEAD.length) {
    sh.getRange(1, 1, 1, HEAD.length).setValues([HEAD]).setFontWeight('bold'); // 舊版分頁補上新欄位標題
  }
  return sh;
}
function read_() {
  const sh = sheet_(), n = sh.getLastRow() - 1;
  return n > 0 ? sh.getRange(2, 1, n, HEAD.length).getValues().filter((a) => no_(a[C.no]).length === 8) : [];
}
function write_(rows) {
  const sh = sheet_(), w = HEAD.length, last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, w).clearContent();
  if (!rows.length) return;
  TEXT_COLS.forEach((c) => sh.getRange(2, c, rows.length, 1).setNumberFormat('@'));
  sh.getRange(2, 1, rows.length, w).setValues(rows);
}

function doGet() {
  return ContentService.createTextOutput('統編紀錄系統 雲端服務運作中');
}

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, err: '要求格式錯誤' }); }
  const p = props_();
  const stored = p.getProperty('PW_HASH');
  const pw = str_(req.pw);
  if (!pw) return json_({ ok: false, err: '請輸入密碼' });
  let claimed = false;
  if (!stored) {
    if (req.a !== 'ping') return json_({ ok: false, err: '雲端尚未設定密碼，請重新連線' });
    if (pw.length < 4) return json_({ ok: false, err: '密碼至少 4 個字' });
    p.setProperty('PW_HASH', hash_(pw));
    claimed = true;
  } else if (hash_(pw) !== stored) {
    return json_({ ok: false, err: '密碼錯誤', auth: true });
  }

  if (req.a === 'ping') {
    return json_({ ok: true, claimed: claimed, rev: rev_(), sheet: SpreadsheetApp.getActive().getUrl(),
      counts: { items: read_().filter((a) => !yes_(a[C.deleted])).length } });
  }
  if (req.a === 'rev') return json_({ ok: true, rev: rev_() });
  if (req.a === 'setpw') {
    const np = str_(req.newpw);
    if (np.length < 4) return json_({ ok: false, err: '新密碼至少 4 個字' });
    p.setProperty('PW_HASH', hash_(np));
    return json_({ ok: true });
  }
  if (req.a === 'weekly') {
    try { return json_(weeklyCfg_(req.set)); } catch (err) { return json_({ ok: false, err: authErr_(err), needAuth: true }); }
  }
  if (req.a === 'checknow') {
    try { return json_(Object.assign({ ok: true }, runCheck_(true))); } catch (err) { return json_({ ok: false, err: authErr_(err), needAuth: /權限|授權|permission|authoriz/i.test(String(err)) }); }
  }
  if (req.a === 'sync') {
    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try { return json_(sync_(req)); } finally { lock.releaseLock(); }
  }
  return json_({ ok: false, err: '未知的動作' });
}

function sync_(req) {
  const cur = rev_(), next = cur + 1;
  const rows = read_(), idx = {};
  rows.forEach((a, i) => { idx[no_(a[C.no])] = i; });
  let changed = false;
  for (const r of req.items || []) {
    if (!r || no_(r.no).length !== 8) continue;
    const k = no_(r.no), i = idx[k];
    if (i === undefined) { idx[k] = rows.length; rows.push(toRow_(r, next)); changed = true; continue; }
    const old = fromRow_(rows[i]);
    const uses = Math.max(old.uses, num_(r.uses)), lastUsed = Math.max(old.lastUsed, num_(r.lastUsed));
    // 登記狀態以「狀態檢查時間」較新的為準（每週自動檢查不會被舊資料蓋掉；v1.2 以前的 App 不送 st）
    const newer = num_(r.st) > old.st;
    const stat = newer ? { status: str_(r.status), st: num_(r.st), regName: str_(r.regName) || old.regName } : { status: old.status, st: old.st, regName: old.regName };
    if (num_(r.at) > old.at) {
      rows[i] = toRow_(Object.assign({}, r, { uses: uses, lastUsed: lastUsed, createdAt: old.createdAt || r.createdAt }, stat), next);
      changed = true;
    } else if (uses !== old.uses || lastUsed !== old.lastUsed || newer) {
      rows[i] = toRow_(Object.assign({}, old, { uses: uses, lastUsed: lastUsed }, stat), next);
      changed = true;
    }
  }
  if (changed) {
    // 已刪除的放最後面，其他保持原本順序
    const live = rows.filter((a) => !yes_(a[C.deleted])), dead = rows.filter((a) => yes_(a[C.deleted]));
    write_(live.concat(dead));
    props_().setProperty('REV', String(next));
  }
  const rev = changed ? next : cur;
  // 回傳用戶端還沒有的列（版本 > since）；since 比目前版本還大（試算表被重設過）就全部回傳
  let since = num_(req.since);
  if (since > rev) since = 0;
  return { ok: true, rev: rev, full: since === 0, sheet: SpreadsheetApp.getActive().getUrl(),
    items: rows.filter((a) => num_(a[C.ver]) > since).map(fromRow_) };
}

/** 在試算表上手動修改或新增時：更新該列的更新時間與版本，App 下次同步就會拿到 */
function onEdit(e) {
  try {
    const sh = e.range.getSheet();
    if (sh.getName() !== SHEET) return;
    const r0 = Math.max(2, e.range.getRow()), r1 = e.range.getRow() + e.range.getNumRows() - 1;
    if (r1 < r0) return;
    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      const rev = rev_() + 1, w = HEAD.length, now = Date.now();
      const vals = sh.getRange(r0, 1, r1 - r0 + 1, w).getValues();
      let any = false;
      vals.forEach((a) => {
        const no = no_(a[C.no]);
        if (no.length !== 8) return;
        a[C.no] = no;
        if (!num_(a[C.created])) a[C.created] = now;
        a[C.at] = now; a[C.ver] = rev;
        any = true;
      });
      if (!any) return;
      TEXT_COLS.forEach((c) => sh.getRange(r0, c, vals.length, 1).setNumberFormat('@'));
      sh.getRange(r0, 1, vals.length, w).setValues(vals);
      props_().setProperty('REV', String(rev));
    } finally { lock.releaseLock(); }
  } catch (err) {
    console.error(err);
  }
}

/** 在編輯器手動執行一次，完成授權並建立分頁 */
function setup() {
  sheet_();
  Logger.log('完成：' + SpreadsheetApp.getActive().getUrl());
}

/* ===================== 每週自動檢查歇業 ===================== */
const G0V = 'https://company.g0v.ronny.tw/api/show/';
const GCIS = 'https://data.gcis.nat.gov.tw/od/data/api/5F64D864-61CB-4D0D-8AD9-492047CC1EA6?$format=json&$skip=0&$top=1&$filter=Business_Accounting_NO%20eq%20';
const CHECK_BUDGET_MS = 4.5 * 60 * 1000; // Apps Script 單次最多 6 分鐘，留一點時間寫回

function badStatus_(s) {
  s = str_(s);
  return !!s && !/核准設立|營業中|核准登記|設立/.test(s.replace(/撤銷設立|廢止設立/g, ''));
}
function pick_(v) { v = Array.isArray(v) ? v[0] : v; return v == null ? '' : String(v).replace(/\s+/g, ' ').trim(); }
/** g0v 回傳的 data → { name, status }；查無資料回傳 null */
function fromG0v_(d) {
  if (!d || typeof d !== 'object') return null;
  const f = d['財政部'] && typeof d['財政部'] === 'object' ? d['財政部'] : {};
  const name = pick_(d['公司名稱']) || pick_(d['商業名稱']) || pick_(d['名稱']) || pick_(f['營業人名稱']);
  if (!name) return null;
  return { name: name, status: pick_(d['登記現況']) || pick_(d['公司狀況']) || pick_(d['現況']) || (f['營業人名稱'] ? '營業中（財政部）' : '') };
}
function authErr_(err) {
  const m = String(err && err.message || err);
  return /權限|授權|permission|authoriz/i.test(m) ? '需要授權：請在 Apps Script 編輯器執行 setupWeekly 一次' : m;
}
function ownerEmail_() { try { return Session.getEffectiveUser().getEmail() || ''; } catch (e) { return ''; } }
function lastCheck_() { try { return JSON.parse(props_().getProperty('LAST_CHECK') || 'null'); } catch (e) { return null; } }

/** 讀取／修改每週檢查設定：set = { on, email } */
function weeklyCfg_(set) {
  const p = props_();
  if (set && typeof set === 'object') {
    if ('email' in set) {
      const em = str_(set.email).trim();
      if (em && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return { ok: false, err: 'Email 格式不對' };
      p.setProperty('WEEKLY_EMAIL', em);
    }
    if ('on' in set) {
      if (set.on) ensureTrigger_(); else removeTrigger_();
      p.setProperty('WEEKLY_ON', set.on ? '1' : '');
    }
  }
  return { ok: true, on: !!p.getProperty('WEEKLY_ON'), email: str_(p.getProperty('WEEKLY_EMAIL')), owner: ownerEmail_(), last: lastCheck_() };
}
function ensureTrigger_() {
  if (ScriptApp.getProjectTriggers().some((t) => t.getHandlerFunction() === 'weeklyCheck')) return;
  ScriptApp.newTrigger('weeklyCheck').timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(8).create();
}
function removeTrigger_() {
  ScriptApp.getProjectTriggers().filter((t) => t.getHandlerFunction() === 'weeklyCheck').forEach((t) => ScriptApp.deleteTrigger(t));
}

/** 觸發器每週呼叫 */
function weeklyCheck() {
  if (!props_().getProperty('WEEKLY_ON')) return;
  runCheck_(false);
}

/** 查詢所有統編的登記狀態；manual = 從 App 按「立即檢查」 */
function runCheck_(manual) {
  const t0 = Date.now();
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  let rows, order;
  try {
    rows = read_();
    // 最久沒檢查的先查；時間不夠時下次接著查
    order = rows.map((a, i) => i).filter((i) => !yes_(rows[i][C.deleted]) && no_(rows[i][C.no]).length === 8)
      .sort((x, y) => num_(rows[x][C.st]) - num_(rows[y][C.st]));
  } finally { lock.releaseLock(); }
  const results = {}; // 統編 → { name, status } 或 null（查無）
  let failed = 0, partial = false;
  for (let k = 0; k < order.length; k += 25) {
    if (Date.now() - t0 > CHECK_BUDGET_MS) { partial = true; break; }
    const chunk = order.slice(k, k + 25).map((i) => no_(rows[i][C.no]));
    const res = UrlFetchApp.fetchAll(chunk.map((no) => ({ url: G0V + no, muteHttpExceptions: true })));
    res.forEach((r, j) => {
      const no = chunk[j];
      try {
        if (r.getResponseCode() !== 200) throw new Error('HTTP ' + r.getResponseCode());
        const j2 = JSON.parse(r.getContentText());
        results[no] = fromG0v_(j2 && j2.data);
      } catch (e) {
        try { // 備援：經濟部商工登記 API
          const g = UrlFetchApp.fetch(GCIS + no, { muteHttpExceptions: true });
          const arr = g.getResponseCode() === 200 ? JSON.parse(g.getContentText() || '[]') : null;
          if (!arr) throw new Error('GCIS ' + g.getResponseCode());
          results[no] = arr[0] ? { name: pick_(arr[0].Company_Name), status: pick_(arr[0].Company_Status_Desc) } : null;
        } catch (e2) { failed++; }
      }
    });
  }
  // 寫回（重新讀取，避免覆蓋檢查期間 App 同步進來的修改）
  const now = Date.now(), changes = [];
  let checked = 0, badNow = 0;
  lock.waitLock(30000);
  try {
    const cur = read_(), next = rev_() + 1;
    let any = false;
    cur.forEach((a) => {
      const no = no_(a[C.no]);
      if (!(no in results) || yes_(a[C.deleted])) return;
      checked++;
      const r = results[no], label = str_(a[C.name]) || (r && r.name) || '';
      const oldStatus = str_(a[C.status]), oldReg = str_(a[C.regName]);
      if (!r) {
        a[C.st] = now; a[C.ver] = next; any = true;
        if (oldReg) changes.push({ no: no, name: label, kind: 'gone', from: oldReg, to: '' });
        return;
      }
      if (badStatus_(r.status)) badNow++;
      // 狀態變成（或不再是）歇業等才通知；第一次檢查、原本就是歇業的不重複通知
      if (r.status && r.status !== oldStatus && (badStatus_(r.status) || badStatus_(oldStatus))) {
        changes.push({ no: no, name: label, kind: 'status', from: oldStatus, to: r.status });
      }
      if (oldReg && r.name && r.name !== oldReg) changes.push({ no: no, name: label, kind: 'name', from: oldReg, to: r.name });
      a[C.status] = r.status || oldStatus; a[C.regName] = r.name; a[C.st] = now; a[C.ver] = next;
      any = true;
    });
    if (any) {
      write_(cur.filter((a) => !yes_(a[C.deleted])).concat(cur.filter((a) => yes_(a[C.deleted]))));
      props_().setProperty('REV', String(next));
    }
  } finally { lock.releaseLock(); }
  const summary = { at: now, manual: !!manual, total: order.length, checked: checked, failed: failed, partial: partial, bad: badNow, changes: changes.slice(0, 200), mailed: '' };
  if (changes.length) {
    const to = str_(props_().getProperty('WEEKLY_EMAIL')) || ownerEmail_();
    if (to) {
      try { MailApp.sendEmail({ to: to, subject: mailSubject_(changes), htmlBody: mailHtml_(summary) }); summary.mailed = to; } catch (e) { summary.mailErr = String(e.message || e); }
    }
  }
  props_().setProperty('LAST_CHECK', JSON.stringify(summary));
  return summary;
}

function esc_(s) { return str_(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function mailSubject_(changes) {
  const bad = changes.filter((c) => c.kind === 'status' && badStatus_(c.to)).length;
  return '【統編紀錄】' + (bad ? bad + ' 家公司狀態變更為歇業／解散等' : changes.length + ' 筆公司資料有變動');
}
function mailHtml_(sum) {
  const label = { status: '登記狀態變更', name: '登記名稱變更', gone: '查無登記資料' };
  const rows = sum.changes.map((c) => '<tr><td style="padding:6px 10px;font-family:Consolas,monospace">' + esc_(c.no) + '</td><td style="padding:6px 10px">' + esc_(c.name) + '</td>'
    + '<td style="padding:6px 10px">' + label[c.kind] + '</td><td style="padding:6px 10px">' + (esc_(c.from) || '—') + ' → <b style="color:'
    + (c.kind === 'status' && badStatus_(c.to) ? '#c2261d' : '#0e7c74') + '">' + (esc_(c.to) || '—') + '</b></td></tr>').join('');
  const url = SpreadsheetApp.getActive().getUrl();
  return '<div style="font-family:\'Microsoft JhengHei\',sans-serif;color:#142029">'
    + '<h2 style="color:#0b2530">統編紀錄系統｜每週公司狀態檢查</h2>'
    + '<p>檢查時間：' + Utilities.formatDate(new Date(sum.at), 'Asia/Taipei', 'yyyy/MM/dd HH:mm') + '　共檢查 ' + sum.checked + ' 筆'
    + (sum.failed ? '，' + sum.failed + ' 筆查詢失敗' : '') + (sum.partial ? '（時間不夠，剩下的下次繼續）' : '') + '</p>'
    + '<table style="border-collapse:collapse;border:1px solid #e1e7ec" border="1"><tr style="background:#f1f4f7"><th style="padding:6px 10px">統一編號</th><th style="padding:6px 10px">公司</th><th style="padding:6px 10px">變動</th><th style="padding:6px 10px">內容</th></tr>'
    + rows + '</table><p style="color:#6b7a86">開立發票前請再確認對方統編是否仍可使用。<br><a href="' + url + '">開啟 Google 試算表</a></p></div>';
}

/** 在編輯器執行一次：授權連外查詢、寄信、建立每週觸發器並開啟功能 */
function setupWeekly() {
  sheet_();
  UrlFetchApp.fetch(G0V + '22099131', { muteHttpExceptions: true });
  MailApp.getRemainingDailyQuota();
  ensureTrigger_();
  props_().setProperty('WEEKLY_ON', '1');
  Logger.log('每週自動檢查已開啟，通知信箱：' + (str_(props_().getProperty('WEEKLY_EMAIL')) || ownerEmail_()));
}
