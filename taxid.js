/* 統一編號工具：檢查碼驗證、輸入整理、線上查詢結果轉換（可在 node 直接 require 測試） */
(function (root) {
  'use strict';
  const W = [1, 2, 1, 2, 1, 2, 4, 1];

  /** 全形數字 → 半形，只留數字 */
  function clean(s) {
    return String(s == null ? '' : s).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/\D/g, '');
  }

  /** 財政部檢查碼規則（112 年起改為可被 5 整除，舊號碼可被 10 整除也一定符合） */
  function valid(no) {
    no = String(no || '');
    if (!/^\d{8}$/.test(no)) return false;
    let sum = 0;
    for (let i = 0; i < 8; i++) {
      const p = +no[i] * W[i];
      sum += Math.floor(p / 10) + (p % 10);
    }
    if (sum % 5 === 0) return true;
    return no[6] === '7' && (sum + 1) % 5 === 0;
  }

  /** 回傳 { ok, msg } 給畫面顯示 */
  function status(raw) {
    const no = clean(raw);
    if (!no) return { ok: false, empty: true, msg: '' };
    if (no.length < 8) return { ok: false, msg: `還差 ${8 - no.length} 碼` };
    if (no.length > 8) return { ok: false, msg: '統編只有 8 碼' };
    return valid(no) ? { ok: true, msg: '檢查碼正確' } : { ok: false, msg: '檢查碼不符，請再確認' };
  }

  const str = (v) => (Array.isArray(v) ? v[0] : v) == null ? '' : String(Array.isArray(v) ? v[0] : v).replace(/\s+/g, ' ').trim();

  /** company.g0v.ronny.tw 的一筆資料 → 本系統欄位 */
  function fromG0v(d, no) {
    if (!d || typeof d !== 'object') return null;
    const f = d['財政部'] && typeof d['財政部'] === 'object' ? d['財政部'] : {};
    const name = str(d['公司名稱']) || str(d['商業名稱']) || str(d['名稱']) || str(f['營業人名稱']);
    if (!name) return null;
    return {
      no: clean(d['統一編號'] || no),
      name,
      boss: str(d['代表人姓名']) || str(d['負責人姓名']) || (str(f['負責人姓氏']) ? str(f['負責人姓氏']) + '○○' : ''),
      addr: str(d['公司所在地']) || str(d['地址']) || str(f['營業地址']),
      status: str(d['登記現況']) || str(d['公司狀況']) || str(d['現況']) || (f['營業人名稱'] ? '營業中（財政部）' : ''),
      kind: d['公司名稱'] ? '公司' : d['商業名稱'] ? '商號' : '營業人',
    };
  }

  /** 經濟部商工登記 API（data.gcis.nat.gov.tw）的一筆資料 → 本系統欄位 */
  function fromGcis(d) {
    if (!d || !d.Company_Name) return null;
    return {
      no: clean(d.Business_Accounting_NO),
      name: str(d.Company_Name),
      boss: str(d.Responsible_Name),
      addr: str(d.Company_Location),
      status: str(d.Company_Status_Desc),
      kind: '公司',
    };
  }

  /** 狀態是否需要提醒（歇業、解散、撤銷…） */
  function badStatus(s) {
    s = String(s || '');
    return !!s && !/核准設立|營業中|核准登記|設立/.test(s.replace(/撤銷設立|廢止設立/g, ''));
  }

  const api = { clean, valid, status, fromG0v, fromGcis, badStatus };
  root.TaxId = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
