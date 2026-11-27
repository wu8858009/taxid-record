/**
 * 統編紀錄系統 — Google 雲端同步後端（Apps Script，綁定在試算表上）
 *
 * 分頁「統編紀錄」：一個統編一列，可直接在試算表查看、修改、新增（手動修改會同步回 App）。
 * 要刪除請把「已刪除」填「是」，不要整列刪掉（整列刪掉的話，其他裝置不會知道）。
 * 每列有「更新時間」(毫秒) 與「版本」：App 以更新時間決定新舊，以版本只下載有變動的列。
 * 使用次數、最近使用各裝置取最大值，不會蓋掉別台的編輯。
 * 密碼：第一次從 App 連線（ping）時設定，存成 SHA-256 雜湊在指令碼屬性 PW_HASH。
 */

const SHEET = '統編紀錄';
const HEAD = ['統一編號', '公司名稱／抬頭', '負責人', '地址', '電話', '聯絡人', 'Email', '分類', '備註', '常用', '登記狀態',
  '使用次數', '最近使用', '已刪除', '建立時間(ms)', '最近使用(ms)', '更新時間', '版本'];
const C = { no: 0, name: 1, boss: 2, addr: 3, tel: 4, contact: 5, email: 6, tags: 7, note: 8, star: 9, status: 10,
  uses: 11, usedText: 12, deleted: 13, created: 14, lastUsed: 15, at: 16, ver: 17 };
const TEXT_COLS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 13]; // 1 起算：統編、電話等保留開頭的 0，= + 開頭不當公式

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
  return a;
}
function fromRow_(a) {
  return {
    no: no_(a[C.no]), name: str_(a[C.name]).trim(), boss: str_(a[C.boss]).trim(), addr: str_(a[C.addr]).trim(), tel: str_(a[C.tel]).trim(),
    contact: str_(a[C.contact]).trim(), email: str_(a[C.email]).trim(),
    tags: str_(a[C.tags]).split(/[,，、;；]/).map((s) => s.trim()).filter(Boolean),
    note: str_(a[C.note]).trim(), star: yes_(a[C.star]), status: str_(a[C.status]).trim(),
    uses: num_(a[C.uses]), lastUsed: num_(a[C.lastUsed]), deleted: yes_(a[C.deleted]), createdAt: num_(a[C.created]), at: num_(a[C.at]),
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
    if (num_(r.at) > old.at) {
      rows[i] = toRow_(Object.assign({}, r, { uses: uses, lastUsed: lastUsed, createdAt: old.createdAt || r.createdAt }), next);
      changed = true;
    } else if (uses !== old.uses || lastUsed !== old.lastUsed) {
      rows[i] = toRow_(Object.assign({}, old, { uses: uses, lastUsed: lastUsed }), next);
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
