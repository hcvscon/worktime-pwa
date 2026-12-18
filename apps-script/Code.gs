/**
 * 工時薪資紀錄 — Google 試算表後端（Google Apps Script）
 *
 * 用法：在 Google 試算表 → 擴充功能 → Apps Script，貼上本檔全部內容。
 * 第一次請先執行 setup()，它會建立工作表並在「執行記錄」印出通行碼。
 * 再部署成「網頁應用程式」，把網址與通行碼填進 PWA 的「連線設定」。
 */

var TZ = 'Asia/Taipei';
var SHEET = { rec: '每日紀錄', mon: '月報表', par: '參數', cal: '日曆快取' };
var HEAD = {
  rec: ['日期', '工時', '加班日', '國定假日', '基礎時薪', '備註', '當日總薪資', '更新時間'],
  mon: ['月份', '工作月薪', '加給', '勞健保', '應收月薪', '實收月薪', '差額', '更新時間'],
  par: ['參數', '值', '說明'],
  cal: ['年', '日期', '是否放假', '備註']
};
var DATASET_API = 'https://data.gov.tw/api/v2/rest/dataset/14718';

// ───────── 第一次設定 ─────────
function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(SHEET).forEach(function (k) {
    var sh = ss.getSheetByName(SHEET[k]) || ss.insertSheet(SHEET[k]);
    if (sh.getLastRow() === 0) {
      sh.getRange(1, 1, 1, HEAD[k].length).setValues([HEAD[k]]).setFontWeight('bold').setBackground('#d9f2e6');
      sh.setFrozenRows(1);
    }
    // 日期、月份欄設成純文字，避免試算表自動改成日期格式
    sh.getRange('A:A').setNumberFormat('@');
    if (k === 'cal') sh.getRange('B:B').setNumberFormat('@');
  });
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('TOKEN');
  if (!token) {
    token = Utilities.getUuid().replace(/-/g, '').slice(0, 16);
    props.setProperty('TOKEN', token);
  }
  Logger.log('設定完成。你的通行碼是：' + token);
  Logger.log('請把這串通行碼填進網頁的「連線設定 → 通行碼」。');
}

// 忘記通行碼時執行這個
function showToken() {
  Logger.log('通行碼：' + PropertiesService.getScriptProperties().getProperty('TOKEN'));
}

// ───────── 網頁應用程式進入點 ─────────
function doGet(e) { return handle_(e && e.parameter ? e.parameter : {}); }
function doPost(e) {
  var body = {};
  try { body = JSON.parse(e.postData.contents); } catch (x) { body = {}; }
  return handle_(body);
}

function handle_(p) {
  try {
    var token = PropertiesService.getScriptProperties().getProperty('TOKEN');
    if (!token) throw new Error('後端尚未執行 setup()');
    if (String(p.token || '') !== token) throw new Error('通行碼錯誤');
    var out;
    switch (p.action) {
      case 'ping': out = { ok: 1 }; break;
      case 'load': out = loadAll_(); break;
      case 'calendar': out = getCalendar_(Number(p.year), p.refresh === '1' || p.refresh === true); break;
      case 'saveRecord': out = withLock_(function () { return saveRecord_(p.record); }); break;
      case 'deleteRecord': out = withLock_(function () { return deleteRecord_(p.date); }); break;
      case 'saveMonth': out = withLock_(function () { return saveMonth_(p.month); }); break;
      case 'saveParams': out = withLock_(function () { return saveParams_(p.params); }); break;
      default: throw new Error('未知的動作：' + p.action);
    }
    return json_({ ok: true, data: out });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}
function sheet_(k) {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET[k]);
  if (!sh) throw new Error('找不到工作表「' + SHEET[k] + '」，請先執行 setup()');
  return sh;
}
function rows_(k) {
  var sh = sheet_(k);
  var n = sh.getLastRow() - 1;
  if (n <= 0) return [];
  return sh.getRange(2, 1, n, HEAD[k].length).getValues();
}
function nowText_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'); }
function cellText_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  return String(v);
}

// ───────── 讀取全部資料 ─────────
function loadAll_() {
  var records = {};
  rows_('rec').forEach(function (r) {
    var d = cellText_(r[0]);
    if (!d) return;
    records[d] = {
      date: d, hours: Number(r[1]) || 0, overtime: r[2] === '是', holiday: r[3] === '是',
      rate: Number(r[4]) || 0, note: String(r[5] || ''), pay: r[6] === '' ? null : r[6]
    };
  });
  var months = {};
  rows_('mon').forEach(function (r) {
    var ym = cellText_(r[0]).slice(0, 7);
    if (!ym) return;
    months[ym] = { ym: ym, allowance: Number(r[2]) || 0, insurance: Number(r[3]) || 0, actual: Number(r[5]) || 0 };
  });
  return { records: records, months: months, params: readParams_(), today: Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd') };
}

// ───────── 參數 ─────────
function readParams_() {
  var out = {};
  rows_('par').forEach(function (r) {
    var k = String(r[0] || ''); if (!k) return;
    var v = r[1];
    if (k === 'tiers') { try { v = JSON.parse(v); } catch (x) { return; } }
    out[k] = v;
  });
  return out;
}
var PARAM_NOTE = {
  tiers: '平日 / 加班日 / 國定假日的分段倍數（請在網頁的「參數」頁修改）',
  lockMonths: '幾個月前的資料鎖定不可改（3 = 12 月時 9 月以前鎖定）',
  lastRate: '上一次輸入的基礎時薪',
  lastInsurance: '上一次輸入的勞健保'
};
function writeParam_(key, value) {
  var sh = sheet_('par');
  var data = rows_('par');
  var text = (typeof value === 'object') ? JSON.stringify(value) : value;
  for (var i = 0; i < data.length; i++) {
    if (String(data[i][0]) === key) { sh.getRange(i + 2, 2).setValue(text); return; }
  }
  sh.appendRow([key, text, PARAM_NOTE[key] || '']);
}
function saveParams_(params) {
  if (!params) throw new Error('沒有參數');
  Object.keys(params).forEach(function (k) { writeParam_(k, params[k]); });
  return readParams_();
}

// ───────── 鎖定判斷（超過 N 個月前不可改）─────────
function assertUnlocked_(ym) {
  var p = readParams_();
  var k = Number(p.lockMonths === undefined ? 3 : p.lockMonths);
  if (!(k > 0)) return;
  var t = Utilities.formatDate(new Date(), TZ, 'yyyy-MM').split('-');
  var a = ym.split('-');
  var idx = Number(a[0]) * 12 + Number(a[1]) - 1;
  var today = Number(t[0]) * 12 + Number(t[1]) - 1;
  if (idx <= today - k) throw new Error(ym + ' 已鎖定，不可修改');
}

function findRow_(k, key, len) {
  var data = rows_(k);
  for (var i = 0; i < data.length; i++) if (cellText_(data[i][0]).slice(0, len) === key) return i + 2;
  return -1;
}

// ───────── 每日紀錄 ─────────
function saveRecord_(r) {
  if (!r || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) throw new Error('日期格式錯誤');
  assertUnlocked_(r.date.slice(0, 7));
  if (r.overtime && r.holiday) throw new Error('加班日與國定假日不可同時為「是」');
  var row = [r.date, Number(r.hours) || 0, r.overtime ? '是' : '否', r.holiday ? '是' : '否',
    Number(r.rate) || 0, String(r.note || ''), Number(r.pay) || 0, nowText_()];
  var sh = sheet_('rec');
  var at = findRow_('rec', r.date, 10);
  if (at > 0) sh.getRange(at, 1, 1, row.length).setValues([row]);
  else {
    sh.appendRow(row);
    sh.getRange(2, 1, sh.getLastRow() - 1, HEAD.rec.length).sort(1); // 依日期排序
  }
  writeParam_('lastRate', Number(r.rate) || 0);
  return { saved: r.date };
}
function deleteRecord_(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error('日期格式錯誤');
  assertUnlocked_(date.slice(0, 7));
  var at = findRow_('rec', date, 10);
  if (at > 0) sheet_('rec').deleteRow(at);
  return { deleted: date };
}

// ───────── 月報表 ─────────
function saveMonth_(m) {
  if (!m || !/^\d{4}-\d{2}$/.test(m.ym)) throw new Error('月份格式錯誤');
  assertUnlocked_(m.ym);
  var row = [m.ym, Number(m.workPay) || 0, Number(m.allowance) || 0, Number(m.insurance) || 0,
    Number(m.receivable) || 0, Number(m.actual) || 0, Number(m.diff) || 0, nowText_()];
  var sh = sheet_('mon');
  var at = findRow_('mon', m.ym, 7);
  if (at > 0) sh.getRange(at, 1, 1, row.length).setValues([row]);
  else {
    sh.appendRow(row);
    sh.getRange(2, 1, sh.getLastRow() - 1, HEAD.mon.length).sort(1);
  }
  writeParam_('lastInsurance', Number(m.insurance) || 0);
  return { saved: m.ym };
}

// ───────── 政府行政機關辦公日曆表 ─────────
// 回傳 { year, source, days: { 'MM-DD': [是否放假(0/2), 備註] } }
function getCalendar_(year, refresh) {
  if (!(year >= 2017 && year <= 2100)) throw new Error('年份錯誤');
  var sh = sheet_('cal');
  var cached = rows_('cal').filter(function (r) { return Number(r[0]) === year; });
  if (cached.length && !refresh) return { year: year, source: 'cache', days: toDays_(cached) };

  var list = null, source = '';
  // 1) 手動匯入的工作表「日曆_YYYY」（政府網站連不上時的備援）
  var manual = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('日曆_' + year);
  if (manual) { list = parseRows_(manual.getDataRange().getDisplayValues()); source = 'manual'; }
  // 2) 參數表手動指定網址「日曆網址_YYYY」，否則從政府資料開放平台自動尋找
  if (!list) {
    var url = readParams_()['日曆網址_' + year] || findCalendarUrl_(year);
    if (!url) throw new Error((year - 1911) + ' 年的日曆表尚未公布');
    list = parseRows_(Utilities.parseCsv(fetchText_(url)));
    source = 'dgpa';
  }
  if (!list.length) throw new Error('日曆檔讀不到資料');

  // 寫入快取（先刪掉該年舊資料）
  var all = rows_('cal');
  var keep = all.filter(function (r) { return Number(r[0]) !== year; });
  var add = list.map(function (d) { return [year, d.date, d.flag, d.note]; });
  var rowsOut = keep.concat(add);
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, HEAD.cal.length).clearContent();
  sh.getRange(2, 1, rowsOut.length, HEAD.cal.length).setValues(rowsOut);
  return { year: year, source: source, days: toDays_(add) };
}

function toDays_(rows) {
  var days = {};
  rows.forEach(function (r) {
    var d = cellText_(r[1]);
    days[d.slice(5)] = [Number(r[2]) || 0, String(r[3] || '')];
  });
  return days;
}

// 解析 CSV 列（標頭：西元日期,星期,是否放假,備註）→ [{date:'YYYY-MM-DD', flag, note}]
function parseRows_(rows) {
  if (!rows || !rows.length) return [];
  var head = rows[0].map(function (h) { return String(h).replace(/^\uFEFF/, '').trim(); });
  var iD = head.indexOf('西元日期'), iF = head.indexOf('是否放假'), iN = head.indexOf('備註');
  if (iD < 0 || iF < 0) throw new Error('日曆檔欄位不符（找不到「西元日期 / 是否放假」）');
  var out = [];
  for (var i = 1; i < rows.length; i++) {
    var raw = String(rows[i][iD] || '').replace(/\D/g, '');
    if (raw.length !== 8) continue;
    out.push({
      date: raw.slice(0, 4) + '-' + raw.slice(4, 6) + '-' + raw.slice(6, 8),
      flag: Number(rows[i][iF]) === 2 ? 2 : 0,
      note: iN >= 0 ? String(rows[i][iN] || '').trim() : ''
    });
  }
  return out;
}

function fetchText_(url) {
  url = url.replace(/[^\x00-\x7F]/g, function (c) { return encodeURIComponent(c); });
  var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
  if (res.getResponseCode() !== 200) throw new Error('下載日曆失敗（HTTP ' + res.getResponseCode() + '）');
  var blob = res.getBlob();
  var text = blob.getDataAsString('UTF-8');
  if (text.indexOf('西元日期') < 0) text = blob.getDataAsString('Big5');
  return text.replace(/^\uFEFF/, '');
}

// 從資料開放平台 API 找出該年度「中華民國政府行政機關辦公日曆表」CSV（非 Google 行事曆版）
function findCalendarUrl_(year) {
  var roc = String(year - 1911);
  var res = UrlFetchApp.fetch(DATASET_API, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('無法連到政府資料開放平台（HTTP ' + res.getResponseCode() + '）');
  var dist = (JSON.parse(res.getContentText()).result || {}).distribution || [];
  var hits = dist.filter(function (d) {
    var name = String(d.resourceDescription || '');
    return name.indexOf(roc + '年') === 0 && name.indexOf('辦公日曆表') >= 0 && name.indexOf('Google') < 0;
  });
  if (!hits.length) return '';
  var updated = hits.filter(function (d) { return String(d.resourceDescription).indexOf('更新') >= 0; });
  var pick = (updated.length ? updated : hits)[(updated.length ? updated : hits).length - 1];
  return pick.resourceDownloadUrl;
}

// 在編輯器手動測試：選這個函式按「執行」，看執行記錄
function testCalendar() {
  var y = Number(Utilities.formatDate(new Date(), TZ, 'yyyy'));
  var c = getCalendar_(y, true);
  Logger.log(y + ' 年日曆：' + Object.keys(c.days).length + ' 天，來源 ' + c.source);
  Logger.log('1/1 → ' + JSON.stringify(c.days['01-01']));
}
