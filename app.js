/* 工時薪資紀錄 PWA — 主程式（原生 JavaScript，不需編譯） */
(function () {
  'use strict';
  const C = window.Calc;
  const VERSION = '1.0.1';
  const LS_CFG = 'wt.cfg', LS_DATA = 'wt.data', LS_CAL = 'wt.cal.';
  const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

  // ───────── 狀態 ─────────
  let cfg = readLS(LS_CFG) || { apiUrl: '', token: '' };
  let data = readLS(LS_DATA) || { records: {}, months: {}, params: {} };
  const cal = {};        // year → { days, source }
  const calErr = {};     // year → 錯誤訊息
  const calPending = {}; // year → Promise
  const now = new Date();
  const TODAY = ymd(now.getFullYear(), now.getMonth() + 1, now.getDate());
  const TODAY_YM = TODAY.slice(0, 7);
  let cursor = { y: now.getFullYear(), m: now.getMonth() + 1 }; // 月曆與月報表共用的月份
  let syncState = '';

  // ───────── 小工具 ─────────
  function readLS(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  function writeLS(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 空間不足時忽略 */ } }
  function pad(n) { return String(n).padStart(2, '0'); }
  function ymd(y, m, d) { return y + '-' + pad(m) + '-' + pad(d); }
  function ymOf(y, m) { return y + '-' + pad(m); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function money(n) { return Number(n || 0).toLocaleString('zh-TW'); }
  function weekday(dateStr) { const p = dateStr.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]).getDay(); }
  function $(sel, el) { return (el || document).querySelector(sel); }
  function $$(sel, el) { return Array.from((el || document).querySelectorAll(sel)); }
  function tiers() { return (data.params && data.params.tiers) || C.DEFAULT_TIERS; }
  function lockMonths() { const v = data.params && data.params.lockMonths; return (v === undefined || v === '' || v === null) ? 3 : Number(v); }
  function locked(ym) { return C.isLocked(ym, TODAY_YM, lockMonths()); }
  function saveData() { writeLS(LS_DATA, data); }

  let toastTimer = null;
  function toast(msg, ms) {
    const t = $('#toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms || 2200);
  }
  function banner(msg, isErr) {
    const b = $('#banner');
    if (!msg) { b.hidden = true; return; }
    b.textContent = msg; b.className = 'banner' + (isErr ? ' err' : ''); b.hidden = false;
  }
  function setSync(s) { syncState = s; $('#sync').textContent = s; }

  // ───────── 後端（Google Apps Script）─────────
  async function api(action, payload, useGet) {
    if (!cfg.apiUrl) throw new Error('「網址」是空的，請貼上部署網址');
    if (!/^https:\/\/script\.google\.com\/.+\/exec$/.test(cfg.apiUrl)) throw new Error('「網址」不正確，應為 https://script.google.com/… 開頭、/exec 結尾');
    if (!cfg.token) throw new Error('「通行碼」是空的');
    if (!navigator.onLine) throw new Error('目前離線，無法連線');
    let res;
    if (useGet) {
      const u = new URL(cfg.apiUrl);
      u.searchParams.set('action', action);
      u.searchParams.set('token', cfg.token);
      Object.keys(payload || {}).forEach(k => u.searchParams.set(k, payload[k]));
      res = await fetch(u.toString(), { redirect: 'follow' });
    } else {
      // text/plain 才不會觸發 CORS 預檢，Apps Script 才收得到
      res = await fetch(cfg.apiUrl, {
        method: 'POST', redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(Object.assign({ action: action, token: cfg.token }, payload || {}))
      });
    }
    let j;
    try { j = await res.json(); } catch (e) { throw new Error('後端回應格式錯誤（請確認部署存取權為「所有人」）'); }
    if (!j.ok) throw new Error(j.error || '後端錯誤');
    return j.data;
  }

  async function syncAll() {
    if (!cfg.apiUrl) return;
    setSync('同步中…');
    try {
      const d = await api('load', {}, true);
      data = { records: d.records || {}, months: d.months || {}, params: d.params || {} };
      saveData();
      setSync('已同步 ' + new Date().toTimeString().slice(0, 5));
      banner('');
      render();
    } catch (e) {
      setSync(navigator.onLine ? '同步失敗' : '離線');
      banner('無法讀取 Google 試算表：' + e.message + '（目前顯示手機上的暫存資料）', true);
    }
  }

  // ───────── 政府行政機關辦公日曆表 ─────────
  function loadCalCache(year) {
    if (cal[year]) return cal[year];
    const c = readLS(LS_CAL + year);
    if (c && c.days) cal[year] = c;
    return cal[year];
  }
  function ensureCal(year, refresh) {
    if (!refresh && loadCalCache(year)) return Promise.resolve(cal[year]);
    if (calPending[year]) return calPending[year];
    if (!cfg.apiUrl) return Promise.resolve(null);
    calPending[year] = api('calendar', refresh ? { year: year, refresh: '1' } : { year: year }, true)
      .then(c => { cal[year] = { days: c.days, source: c.source }; writeLS(LS_CAL + year, cal[year]); delete calErr[year]; return cal[year]; })
      .catch(e => { calErr[year] = e.message; return null; })
      .finally(() => { delete calPending[year]; });
    return calPending[year];
  }
  function calInfo(dateStr) {
    const c = loadCalCache(+dateStr.slice(0, 4));
    if (!c) return null;
    const v = c.days[dateStr.slice(5)];
    return v ? { flag: v[0], note: v[1] } : null;
  }
  // 紅字：依日曆表的「放假」；若該年沒有日曆資料，退回週六日紅字
  function isRed(dateStr) {
    const info = calInfo(dateStr);
    if (info) return info.flag === 2;
    const w = weekday(dateStr); return w === 0 || w === 6;
  }
  // 國定假日預設：只有「平日（週一～五）放假」才預設為是；週末一律預設否
  function defaultHoliday(dateStr) {
    const info = calInfo(dateStr);
    const w = weekday(dateStr);
    return !!(info && info.flag === 2 && w !== 0 && w !== 6);
  }
  function calNotice(year) {
    if (calErr[year]) return '無法取得 ' + year + ' 年日曆：' + calErr[year] + '（暫以週六日顯示紅字）';
    if (!cfg.apiUrl) return '尚未完成連線設定，請到「參數」頁設定（暫以週六日顯示紅字）';
    return '';
  }

  // ───────── 月曆元件 ─────────
  function calendarHTML() {
    const y = cursor.y, m = cursor.m;
    const yNow = now.getFullYear();
    let minY = yNow - 3, maxY = yNow + 1;
    Object.keys(data.records).forEach(d => { const yy = +d.slice(0, 4); if (yy < minY) minY = yy; if (yy > maxY) maxY = yy; });
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    let yOpts = '';
    for (let i = minY; i <= maxY; i++) yOpts += `<option value="${i}" ${i === y ? 'selected' : ''}>${i} 年</option>`;
    let mOpts = '';
    for (let i = 1; i <= 12; i++) mOpts += `<option value="${i}" ${i === m ? 'selected' : ''}>${i} 月</option>`;

    let cells = WEEK.map((w, i) => `<div class="wd ${i === 0 ? 'sun' : ''}${i === 6 ? 'sat' : ''}">${w}</div>`).join('');
    const first = new Date(y, m - 1, 1).getDay(); // 周日為第一天
    const days = new Date(y, m, 0).getDate();
    for (let i = 0; i < first; i++) cells += '<div class="day blank"></div>';
    const lockedMonth = locked(ymOf(y, m));
    for (let d = 1; d <= days; d++) {
      const ds = ymd(y, m, d);
      const rec = data.records[ds];
      const info = calInfo(ds);
      const cls = ['day'];
      if (isRed(ds)) cls.push('hol');
      if (ds === TODAY) cls.push('today');
      if (lockedMonth) cls.push('locked');
      let memo = '';
      if (info && info.note) memo = `<div class="memo ${info.flag === 2 ? '' : 'work'}">${esc(info.note)}</div>`;
      const hrs = rec ? `<span class="hrs">${esc(rec.hours)}</span>` : '';
      cells += `<div class="${cls.join(' ')}" data-date="${ds}"><div class="top"><span class="num">${d}</span>${hrs}</div>${memo}</div>`;
    }
    return `
      <div class="monthbar">
        <button class="btn-round" data-act="prev" aria-label="上一月">‹</button>
        <div class="pick">
          <select data-act="year" aria-label="年度">${yOpts}</select>
          <select data-act="month" aria-label="月份">${mOpts}</select>
        </div>
        <button class="btn-round" data-act="next" aria-label="下一月">›</button>
      </div>
      <div class="cal">${cells}</div>
      <div class="legend"><span><b>紅字</b>＝放假日（依政府行政機關辦公日曆表）</span><span>日期右側綠色數字＝已輸入工時</span></div>`;
  }
  function bindCalendar(root) {
    $('[data-act=prev]', root).onclick = () => { cursor.m--; if (cursor.m < 1) { cursor.m = 12; cursor.y--; } render(); };
    $('[data-act=next]', root).onclick = () => { cursor.m++; if (cursor.m > 12) { cursor.m = 1; cursor.y++; } render(); };
    $('[data-act=year]', root).onchange = e => { cursor.y = +e.target.value; render(); };
    $('[data-act=month]', root).onchange = e => { cursor.m = +e.target.value; render(); };
    $$('.day[data-date]', root).forEach(el => { el.onclick = () => { location.hash = '#/record/' + el.dataset.date; }; });
    // 日曆尚未載入 → 背景下載後重畫
    if (!loadCalCache(cursor.y) && !calErr[cursor.y] && cfg.apiUrl) {
      const y = cursor.y;
      ensureCal(y).then(() => { if (cursor.y === y) render(); });
    }
    banner(calNotice(cursor.y), !!calErr[cursor.y]);
  }

  // ───────── 金額輸入框（千分位，只能數字）─────────
  function bindMoney(input, onChange) {
    const fmt = () => {
      const pos = input.selectionStart || 0;
      const digitsBefore = input.value.slice(0, pos).replace(/\D/g, '').length;
      const digits = input.value.replace(/\D/g, '').replace(/^0+(?=\d)/, '');
      input.value = digits ? Number(digits).toLocaleString('zh-TW') : '';
      // 游標維持在同一個數字後面
      let p = 0, seen = 0;
      while (p < input.value.length && seen < digitsBefore) { if (/\d/.test(input.value[p])) seen++; p++; }
      try { input.setSelectionRange(p, p); } catch (e) { /* 部分瀏覽器不支援 */ }
      onChange && onChange();
    };
    input.addEventListener('input', fmt);
  }
  function moneyVal(input) { return Number(String(input.value).replace(/\D/g, '')) || 0; }

  // ───────── 頁面：月曆 ─────────
  function viewCalendar(root) {
    root.innerHTML = calendarHTML();
    bindCalendar(root);
  }

  // ───────── 頁面：紀錄 ─────────
  function viewRecord(root, ds) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ds)) { location.hash = '#/calendar'; return; }
    const year = +ds.slice(0, 4);
    if (!loadCalCache(year) && !calErr[year] && cfg.apiUrl) {
      root.innerHTML = '<div class="loading">讀取日曆中…</div>';
      ensureCal(year).then(() => { if (location.hash === '#/record/' + ds) render(); });
      return;
    }
    const rec = data.records[ds];
    const ym = ds.slice(0, 7);
    const isLocked = locked(ym);
    const info = calInfo(ds);
    const w = weekday(ds);
    const v = {
      hours: rec ? rec.hours : '',
      overtime: rec ? rec.overtime : false,
      holiday: rec ? rec.holiday : defaultHoliday(ds),
      rate: rec ? rec.rate : (Number(data.params.lastRate) || 0),
      note: rec ? rec.note : ''
    };
    const dis = isLocked ? 'disabled' : '';
    const tag = info && info.note ? `<small class="${info.flag === 2 ? 'hol' : ''}">${esc(info.note)}</small>` : '';
    root.innerHTML = `
      <div class="datehead">${ds.replace(/-/g, '/')} <small class="${isRed(ds) ? 'hol' : ''}">星期${WEEK[w]}</small> ${tag}</div>
      ${isLocked ? `<div class="lockmsg">🔒 此月份已超過 ${lockMonths()} 個月，資料鎖定不可修改</div>` : ''}
      <div class="card">
        <div class="row"><label for="f-hours">工時<span class="req">*</span></label>
          <input id="f-hours" inputmode="decimal" placeholder="例如 8 或 8.5" value="${esc(v.hours)}" ${dis}></div>
        <div class="row"><span class="lbl">加班日<span class="req">*</span></span>
          <div class="radios">
            <label><input type="radio" name="ot" value="1" ${v.overtime ? 'checked' : ''} ${dis}>是</label>
            <label><input type="radio" name="ot" value="0" ${!v.overtime ? 'checked' : ''} ${dis}>否</label>
          </div></div>
        <div class="row"><span class="lbl">國定假日<span class="req">*</span></span>
          <div class="radios">
            <label><input type="radio" name="hol" value="1" ${v.holiday ? 'checked' : ''} ${dis}>是</label>
            <label><input type="radio" name="hol" value="0" ${!v.holiday ? 'checked' : ''} ${dis}>否</label>
          </div></div>
        <div class="row"><label for="f-rate">基礎時薪<span class="req">*</span></label>
          <input id="f-rate" inputmode="numeric" value="${money(v.rate)}" ${dis}></div>
        <div class="row"><label for="f-note">備註</label>
          <input id="f-note" class="left" value="${esc(v.note)}" ${dis}></div>
        <div class="row"><span class="lbl">當日總薪資</span><div id="f-pay" class="val">0</div></div>
        <div id="f-break" class="breakdown"></div>
      </div>
      <div class="actions">
        <button class="btn ghost" id="b-back">返回月曆</button>
        ${rec && !isLocked ? '<button class="btn danger" id="b-del">刪除</button>' : ''}
        <button class="btn" id="b-save" ${dis}>儲存</button>
      </div>
      <p class="hint">「國定假日」預設依政府行政機關辦公日曆表：週一～週五的放假日預設為「是」，週末預設為「否」，可手動改。</p>`;

    const hoursEl = $('#f-hours'), rateEl = $('#f-rate');
    let result = null;
    const readHours = () => {
      const s = hoursEl.value.trim();
      return s === '' ? null : Number(s);
    };
    const recalc = () => {
      const h = readHours();
      const ot = $('input[name=ot]:checked').value === '1';
      const hol = $('input[name=hol]:checked').value === '1';
      result = C.dailyPay(h || 0, moneyVal(rateEl), ot, hol, tiers());
      const payEl = $('#f-pay'), br = $('#f-break');
      if (result.error) {
        payEl.textContent = '錯誤'; payEl.className = 'val err';
        br.textContent = '加班日與國定假日不可同時為「是」';
      } else {
        payEl.textContent = money(result.pay); payEl.className = 'val';
        br.innerHTML = result.parts.map(p =>
          `${C.TYPE_NAMES[result.type]} 第 ${fmtH(p.from)}～${fmtH(p.to)} 小時：${p.hours} 時 × ${money(moneyVal(rateEl))} × ${C.fractionText(p.n, p.d)} = ${Math.round(p.amount * 100) / 100}`
        ).join('<br>');
      }
      $('#b-save').disabled = isLocked || !!result.error;
    };
    // 工時：只能數字，小數點後一位，0～24
    hoursEl.addEventListener('input', () => {
      let s = hoursEl.value.replace(/[^\d.]/g, '');
      const i = s.indexOf('.');
      if (i >= 0) s = s.slice(0, i + 1) + s.slice(i + 1).replace(/\./g, '').slice(0, 1);
      if (Number(s) > 24) s = '24';
      hoursEl.value = s;
      recalc();
    });
    bindMoney(rateEl, recalc);
    $$('input[type=radio]', root).forEach(r => r.addEventListener('change', recalc));
    recalc();

    $('#b-back').onclick = () => { location.hash = '#/calendar'; };
    const del = $('#b-del');
    if (del) del.onclick = async () => {
      if (!confirm(ds.replace(/-/g, '/') + ' 的紀錄會從 Google 試算表刪除，確定嗎？')) return;
      del.disabled = true;
      try {
        await api('deleteRecord', { date: ds });
        delete data.records[ds]; saveData();
        toast('已刪除'); location.hash = '#/calendar';
      } catch (e) { toast('刪除失敗：' + e.message, 4000); del.disabled = false; }
    };
    $('#b-save').onclick = async () => {
      const h = readHours();
      if (h === null || isNaN(h)) { toast('請輸入工時'); hoursEl.focus(); return; }
      if (h > 24) { toast('工時不可超過 24'); return; }
      if (result.error) { toast('加班日與國定假日不可同時為「是」'); return; }
      const r = {
        date: ds, hours: h,
        overtime: $('input[name=ot]:checked').value === '1',
        holiday: $('input[name=hol]:checked').value === '1',
        rate: moneyVal(rateEl), note: $('#f-note').value.trim(), pay: result.pay
      };
      const btn = $('#b-save'); btn.disabled = true; btn.textContent = '儲存中…';
      try {
        await api('saveRecord', { record: r });
        data.records[ds] = r; data.params.lastRate = r.rate; saveData();
        toast('已儲存到 Google 試算表');
        cursor = { y: +ds.slice(0, 4), m: +ds.slice(5, 7) };
        location.hash = '#/calendar';
      } catch (e) {
        toast('儲存失敗：' + e.message, 4000); btn.disabled = false; btn.textContent = '儲存';
      }
    };
  }
  function fmtH(x) { return x === Infinity ? '' : (Math.round(x * 10) / 10); }

  // ───────── 頁面：月報表 ─────────
  function viewReport(root) {
    const ym = ymOf(cursor.y, cursor.m);
    const isLocked = locked(ym);
    const workPay = Object.values(data.records)
      .filter(r => r.date.slice(0, 7) === ym && typeof r.pay === 'number')
      .reduce((s, r) => s + r.pay, 0);
    const saved = data.months[ym];
    const allowance = saved ? saved.allowance : 0;
    const insurance = saved ? saved.insurance : (Number(data.params.lastInsurance) || 0);
    let actualTouched = !!saved;
    const dis = isLocked ? 'disabled' : '';
    root.innerHTML = calendarHTML() + `
      ${isLocked ? `<div class="lockmsg">🔒 此月份已超過 ${lockMonths()} 個月，欄位鎖定不可修改</div>` : ''}
      <div class="card">
        <h2>${cursor.y} 年 ${cursor.m} 月 月報表</h2>
        <div class="row"><span class="lbl">工作月薪</span><div class="val" id="r-work">${money(workPay)}</div></div>
        <div class="row"><label for="r-allow">加給<span class="req">*</span></label><input id="r-allow" inputmode="numeric" value="${money(allowance)}" ${dis}></div>
        <div class="row"><label for="r-ins">勞健保<span class="req">*</span></label><input id="r-ins" inputmode="numeric" value="${money(insurance)}" ${dis}></div>
        <div class="row"><span class="lbl">應收月薪</span><div class="val" id="r-recv"></div></div>
        <div class="row"><label for="r-act">實收月薪<span class="req">*</span></label><input id="r-act" inputmode="numeric" ${dis}></div>
        <div class="row"><span class="lbl">差額</span><div class="val" id="r-diff"></div></div>
      </div>
      <div class="actions"><button class="btn" id="r-save" ${dis}>儲存月報表</button></div>
      <p class="hint">應收月薪＝工作月薪＋加給－勞健保；差額＝實收月薪－應收月薪。實收月薪預設同應收月薪。</p>`;
    bindCalendar(root);
    const allowEl = $('#r-allow'), insEl = $('#r-ins'), actEl = $('#r-act');
    actEl.value = money(saved ? saved.actual : workPay + allowance - insurance);
    const recalc = () => {
      const m = C.monthCalc(workPay, moneyVal(allowEl), moneyVal(insEl), actualTouched ? moneyVal(actEl) : null);
      $('#r-recv').textContent = money(m.receivable);
      $('#r-recv').classList.toggle('neg', m.receivable < 0);
      if (!actualTouched) actEl.value = money(Math.max(0, m.receivable));
      const diff = actualTouched ? m.diff : moneyVal(actEl) - m.receivable;
      $('#r-diff').textContent = (diff > 0 ? '+' : '') + money(diff);
      $('#r-diff').classList.toggle('neg', diff < 0);
      return m;
    };
    bindMoney(allowEl, recalc);
    bindMoney(insEl, recalc);
    bindMoney(actEl, () => { actualTouched = true; recalc(); });
    recalc();
    $('#r-save').onclick = async () => {
      const m = C.monthCalc(workPay, moneyVal(allowEl), moneyVal(insEl), moneyVal(actEl));
      const payload = { ym: ym, workPay: workPay, allowance: moneyVal(allowEl), insurance: moneyVal(insEl), receivable: m.receivable, actual: m.actual, diff: m.diff };
      const btn = $('#r-save'); btn.disabled = true; btn.textContent = '儲存中…';
      try {
        await api('saveMonth', { month: payload });
        data.months[ym] = { ym: ym, allowance: payload.allowance, insurance: payload.insurance, actual: payload.actual };
        data.params.lastInsurance = payload.insurance; saveData();
        toast('月報表已儲存');
      } catch (e) { toast('儲存失敗：' + e.message, 4000); }
      btn.disabled = false; btn.textContent = '儲存月報表';
    };
  }

  // ───────── 頁面：參數 ─────────
  function viewParams(root) {
    const draft = C.cloneTiers(tiers());
    const tierBlock = (type) => {
      const list = draft[type];
      let prev = 0;
      const rows = list.map((t, i) => {
        const last = i === list.length - 1;
        const from = prev;
        if (!last) prev = t.to;
        return `<div class="tier">
          <div>${last ? `<span class="from">第 ${from} 小時以上</span>` : `<span class="from">第 ${from} ～</span> <input data-type="${type}" data-i="${i}" data-k="to" inputmode="decimal" value="${t.to}" style="width:56px"> <span class="from">小時</span>`}</div>
          <input data-type="${type}" data-i="${i}" data-k="mul" value="${C.fractionText(t.n, t.d)}" aria-label="倍數">
          ${list.length > 1 && !last ? `<button class="x" data-del="${type}:${i}" aria-label="刪除此段">✕</button>` : '<span></span>'}
        </div>`;
      }).join('');
      return `<h2>${C.TYPE_NAMES[type]}</h2>
        <div class="tierhead"><span>時數區間</span><span style="text-align:right">倍數（可寫分數）</span><span></span></div>
        ${rows}
        <button class="addtier" data-add="${type}">＋ 新增一段</button>`;
    };
    const draw = () => {
      root.innerHTML = `
        <div class="card">
          <h2>連線設定（Google 試算表）</h2>
          <div class="row"><label for="p-url">網址</label><input id="p-url" class="left" placeholder="（空白）請貼上 /exec 結尾的網址" value="${esc(cfg.apiUrl)}"></div>
          <div class="row"><label for="p-token">通行碼</label><input id="p-token" class="left" value="${esc(cfg.token)}"></div>
          <div class="actions"><button class="btn" id="p-conn">儲存並測試連線</button></div>
        </div>
        <div class="card">
          ${tierBlock('normal')}${tierBlock('overtime')}${tierBlock('holiday')}
          <h2>其他</h2>
          <div class="row"><label for="p-lock">鎖定月數</label><input id="p-lock" inputmode="numeric" value="${lockMonths()}"></div>
          <p class="hint">例：3 ＝ 現在是 12 月時，9 月（含）以前的紀錄與月報表鎖定不可改。0 ＝ 不鎖定。</p>
          <div class="actions">
            <button class="btn ghost" id="p-reset">恢復法定預設</button>
            <button class="btn" id="p-save">儲存參數</button>
          </div>
        </div>
        <div class="card">
          <h2>日曆資料</h2>
          <p class="hint">日曆會自動從政府資料開放平台下載並存在試算表的「日曆快取」。若人事總處更新了日曆表，按下面按鈕重新下載。</p>
          <div class="actions"><button class="btn ghost" id="p-cal">重新下載 ${cursor.y} 年日曆</button></div>
        </div>
        <p class="hint" style="text-align:center">版本 ${VERSION}</p>`;
      bind();
    };
    const collect = () => {
      $$('input[data-type]', root).forEach(inp => {
        const t = draft[inp.dataset.type][+inp.dataset.i];
        if (inp.dataset.k === 'to') t.to = inp.value.trim() === '' ? NaN : Number(inp.value);
        else { const f = C.parseFraction(inp.value); t.n = f ? f.n : NaN; t.d = f ? f.d : NaN; }
      });
    };
    const bind = () => {
      $('#p-conn').onclick = async () => {
        cfg = { apiUrl: $('#p-url').value.trim(), token: $('#p-token').value.trim() };
        writeLS(LS_CFG, cfg);
        try { await api('ping', {}, true); toast('連線成功'); await syncAll(); }
        catch (e) { toast('連線失敗：' + e.message, 5000); }
      };
      $$('[data-add]', root).forEach(b => b.onclick = () => {
        collect();
        const list = draft[b.dataset.add];
        const prevTo = list.length > 1 ? Number(list[list.length - 2].to) : 0;
        list.splice(list.length - 1, 0, { to: prevTo + 2, n: 1, d: 1 });
        draw();
      });
      $$('[data-del]', root).forEach(b => b.onclick = () => {
        collect();
        const [type, i] = b.dataset.del.split(':');
        draft[type].splice(+i, 1);
        draw();
      });
      $('#p-reset').onclick = () => {
        if (!confirm('把三種倍數恢復成勞基法預設值？（按「儲存參數」後才會生效）')) return;
        Object.assign(draft, C.cloneTiers(C.DEFAULT_TIERS)); draw();
      };
      $('#p-save').onclick = async () => {
        collect();
        for (const type of ['normal', 'overtime', 'holiday']) {
          const msg = C.validateTiers(draft[type]);
          if (msg) { toast(C.TYPE_NAMES[type] + '：' + msg, 4000); return; }
        }
        const lm = Number($('#p-lock').value.replace(/\D/g, '') || 0);
        try {
          const p = await api('saveParams', { params: { tiers: draft, lockMonths: lm } });
          data.params = Object.assign(data.params, p, { tiers: draft, lockMonths: lm }); saveData();
          toast('參數已儲存（只影響之後儲存的紀錄）');
        } catch (e) { toast('儲存失敗：' + e.message, 4000); }
      };
      $('#p-cal').onclick = async () => {
        const y = cursor.y;
        toast('下載中…', 8000);
        const c = await ensureCal(y, true);
        toast(c ? y + ' 年日曆已更新' : '下載失敗：' + (calErr[y] || ''), 4000);
      };
    };
    draw();
    banner(cfg.apiUrl ? '' : '第一次使用：請填入 Google Apps Script 網址與通行碼，再按「儲存並測試連線」。');
  }

  // ───────── 路由 ─────────
  function render() {
    const root = $('#view');
    const h = location.hash || '#/calendar';
    const parts = h.replace(/^#\//, '').split('/');
    const tab = parts[0] === 'record' ? 'calendar' : parts[0];
    $$('.tabs a').forEach(a => a.classList.toggle('on', a.dataset.tab === tab));
    banner('');
    const titles = { calendar: '工時薪資紀錄', record: '紀錄', report: '月報表', params: '參數' };
    $('#title').textContent = titles[parts[0]] || titles.calendar;
    if (parts[0] === 'record') viewRecord(root, parts[1] || '');
    else if (parts[0] === 'report') viewReport(root);
    else if (parts[0] === 'params') viewParams(root);
    else viewCalendar(root);
    window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', render);
  window.addEventListener('online', () => { setSync('連線恢復'); syncAll(); });
  window.addEventListener('offline', () => setSync('離線'));

  // 啟動
  if (!cfg.apiUrl && !location.hash) location.hash = '#/params';
  render();
  syncAll();
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
