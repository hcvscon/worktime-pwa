/* 工時薪資紀錄 PWA — 主程式（原生 JavaScript，不需編譯） */
(function () {
  'use strict';
  const C = window.Calc;
  const VERSION = '1.8.0';
  const LS_CFG = 'wt.cfg', LS_DATA = 'wt.data', LS_CAL = 'wt.cal.', LS_UI = 'wt.ui', LS_BGC = 'wt.bgc';
  const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
  const NEXT_YEAR_FROM_MONTH = 10; // 每年 10 月起自動下載下一年度日曆

  // ───────── 狀態 ─────────
  let cfg = readLS(LS_CFG) || { apiUrl: '', token: '', ok: false };
  let data = readLS(LS_DATA) || { records: {}, months: {}, params: {} };
  const cal = {};        // year → { days, source }
  const calErr = {};     // year → 錯誤訊息
  const calPending = {}; // year → Promise
  const now = new Date();
  const TODAY = ymd(now.getFullYear(), now.getMonth() + 1, now.getDate());
  const TODAY_YM = TODAY.slice(0, 7);
  let cursor = { y: now.getFullYear(), m: now.getMonth() + 1 }; // 月曆與月報表共用的月份
  const multi = { on: false, set: new Set() };                  // 多選日期

  // ───────── 小工具 ─────────
  function readLS(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  function writeLS(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 空間不足時忽略 */ } }
  function pad(n) { return String(n).padStart(2, '0'); }
  function ymd(y, m, d) { return y + '-' + pad(m) + '-' + pad(d); }
  function ymOf(y, m) { return y + '-' + pad(m); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function money(n) { return Number(n || 0).toLocaleString('zh-TW'); }
  function weekday(dateStr) { const p = dateStr.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]).getDay(); }
  function md(ds) { return (+ds.slice(5, 7)) + '/' + (+ds.slice(8, 10)); }
  function $(sel, el) { return (el || document).querySelector(sel); }
  function $$(sel, el) { return Array.from((el || document).querySelectorAll(sel)); }
  function tiers() { return (data.params && data.params.tiers) || C.DEFAULT_TIERS; }
  function lockMonths() { const v = data.params && data.params.lockMonths; return (v === undefined || v === '' || v === null) ? 3 : Number(v); }
  function locked(ym) { return C.isLocked(ym, TODAY_YM, lockMonths()); }
  function saveData() { writeLS(LS_DATA, data); }
  function saveCfg() { writeLS(LS_CFG, cfg); }

  let toastTimer = null;
  function toast(msg, ms) {
    const t = $('#toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms || 2200);
  }
  function banner(msg, isErr) {
    const b = $('#banner');
    if (!msg) { b.hidden = true; b.textContent = ''; return; }
    b.textContent = msg; b.className = 'banner' + (isErr ? ' err' : ''); b.hidden = false;
  }
  function setSync(s) { $('#sync').textContent = s; }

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
    if (!j.ok) {
      if (/未知的動作/.test(j.error || '')) throw new Error('後端程式是舊版，請更新 Code.gs 並部署「新版本」');
      throw new Error(j.error || '後端錯誤');
    }
    return j.data;
  }

  async function syncAll() {
    if (!cfg.apiUrl) return;
    setSync('同步中…');
    try {
      const d = await api('load', {}, true);
      data = { records: d.records || {}, months: d.months || {}, params: d.params || {} };
      saveData();
      if (!cfg.ok) { cfg.ok = true; saveCfg(); }
      setSync('已同步 ' + new Date().toTimeString().slice(0, 5));
      render();
      autoNextYear();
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
      .then(c => { cal[year] = { days: c.days, source: c.source, at: TODAY }; writeLS(LS_CAL + year, cal[year]); delete calErr[year]; if (location.hash === '#/params') setTimeout(render, 0); return cal[year]; })
      .catch(e => { calErr[year] = e.message; return null; })
      .finally(() => { delete calPending[year]; });
    return calPending[year];
  }
  // 10 月起，每次開啟 App 自動檢查下一年度日曆；尚未公布就下次再試
  function autoNextYear() {
    if (now.getMonth() + 1 < NEXT_YEAR_FROM_MONTH) return;
    const ny = now.getFullYear() + 1;
    if (loadCalCache(ny)) return;
    ensureCal(ny).then(c => { if (c) toast(ny + ' 年政府日曆已自動下載'); });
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
  function calendarHTML(allowMulti) {
    const y = cursor.y, m = cursor.m;
    const yNow = now.getFullYear();
    let minY = yNow - 3, maxY = yNow + 1;
    Object.keys(data.records).forEach(d => { const yy = +d.slice(0, 4); if (yy < minY) minY = yy; if (yy > maxY) maxY = yy; });
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    let yOpts = '';
    for (let i = minY; i <= maxY; i++) yOpts += `<option value="${i}" ${i === y ? 'selected' : ''}>${i} 年</option>`;
    let mOpts = '';
    for (let i = 1; i <= 12; i++) mOpts += `<option value="${i}" ${i === m ? 'selected' : ''}>${i} 月</option>`;

    let cells = WEEK.map((w, i) => `<div class="wd ${i === 0 || i === 6 ? 'red' : ''}">${w}</div>`).join('');
    const first = new Date(y, m - 1, 1).getDay(); // 周日為第一天
    const days = new Date(y, m, 0).getDate();
    for (let i = 0; i < first; i++) cells += '<div class="day blank"></div>';
    const lockedMonth = locked(ymOf(y, m));
    const isMulti = allowMulti && multi.on;
    for (let d = 1; d <= days; d++) {
      const ds = ymd(y, m, d);
      const rec = data.records[ds];
      const info = calInfo(ds);
      const cls = ['day'];
      if (isRed(ds)) cls.push('hol');
      if (ds === TODAY) cls.push('today');
      if (lockedMonth) cls.push('locked');
      if (rec) cls.push('has');
      if (isMulti && multi.set.has(ds)) cls.push('sel');
      const memo = (info && info.note) ? `<div class="memo ${info.flag === 2 ? '' : 'work'}">${esc(info.note)}</div>` : '';
      let hrs = '';
      if (rec) {
        const t = String(rec.hours);
        hrs = `<div class="hrs ${t.length >= 4 ? 'xl4' : t.length === 3 ? 'xl3' : ''}">${esc(t)}</div>`;
      }
      cells += `<div class="${cls.join(' ')}" data-date="${ds}"><span class="num">${d}</span>${memo}${hrs}</div>`;
    }
    const multiBar = !allowMulti ? '' : (multi.on
      ? `<div class="multibar on">
           <span>已選 <b>${multi.set.size}</b> 天</span>
           <button class="chip" data-act="mcancel">取消</button>
           <button class="chip solid" data-act="mgo" ${multi.set.size ? '' : 'disabled'}>輸入工時</button>
         </div>`
      : `<div class="multibar"><button class="chip" data-act="mon">☑ 多選日期</button></div>`);
    return `
      <div class="monthbar">
        <button class="btn-round" data-act="prev" aria-label="上一月">‹</button>
        <div class="pick">
          <select data-act="year" aria-label="年度">${yOpts}</select>
          <select data-act="month" aria-label="月份">${mOpts}</select>
        </div>
        <button class="btn-round" data-act="next" aria-label="下一月">›</button>
      </div>
      ${multiBar}
      <div class="cal glass">${cells}</div>
      <div class="legend"><span><b>紅字</b>＝放假日（政府行政機關辦公日曆表）</span><span><i class="dot"></i>大數字＝已輸入工時</span></div>`;
  }
  function bindCalendar(root, allowMulti) {
    $('[data-act=prev]', root).onclick = () => { cursor.m--; if (cursor.m < 1) { cursor.m = 12; cursor.y--; } render(); };
    $('[data-act=next]', root).onclick = () => { cursor.m++; if (cursor.m > 12) { cursor.m = 1; cursor.y++; } render(); };
    $('[data-act=year]', root).onchange = e => { cursor.y = +e.target.value; render(); };
    $('[data-act=month]', root).onchange = e => { cursor.m = +e.target.value; render(); };
    if (allowMulti) {
      const on = $('[data-act=mon]', root);
      if (on) on.onclick = () => { multi.on = true; multi.set.clear(); render(); toast('點選要輸入的日期（可跨月）'); };
      const cancel = $('[data-act=mcancel]', root);
      if (cancel) cancel.onclick = () => { multi.on = false; multi.set.clear(); render(); };
      const go = $('[data-act=mgo]', root);
      if (go) go.onclick = () => { location.hash = '#/batch'; };
    }
    $$('.day[data-date]', root).forEach(el => {
      el.onclick = () => {
        const ds = el.dataset.date;
        if (allowMulti && multi.on) {
          if (locked(ds.slice(0, 7))) { toast('此月份已鎖定，不能選'); return; }
          if (multi.set.has(ds)) multi.set.delete(ds); else multi.set.add(ds);
          el.classList.toggle('sel');
          const n = $('.multibar b', root); if (n) n.textContent = multi.set.size;
          const g = $('[data-act=mgo]', root); if (g) g.disabled = !multi.set.size;
          return;
        }
        location.hash = '#/record/' + ds;
      };
    });
    // 日曆尚未載入 → 背景下載後重畫
    if (!loadCalCache(cursor.y) && !calErr[cursor.y] && cfg.apiUrl) {
      const y = cursor.y;
      ensureCal(y).then(() => { if (cursor.y === y) render(); });
    }
    banner(calNotice(cursor.y), !!calErr[cursor.y]);
  }

  // ───────── 金額輸入框（千分位，只能數字）─────────
  function bindMoney(input, onChange) {
    input.addEventListener('input', () => {
      const pos = input.selectionStart || 0;
      const digitsBefore = input.value.slice(0, pos).replace(/\D/g, '').length;
      const digits = input.value.replace(/\D/g, '').replace(/^0+(?=\d)/, '');
      input.value = digits ? Number(digits).toLocaleString('zh-TW') : '';
      let p = 0, seen = 0;
      while (p < input.value.length && seen < digitsBefore) { if (/\d/.test(input.value[p])) seen++; p++; }
      try { input.setSelectionRange(p, p); } catch (e) { /* 部分瀏覽器不支援 */ }
      onChange && onChange();
    });
  }
  function moneyVal(input) { return Number(String(input.value).replace(/\D/g, '')) || 0; }
  // 工時：只能數字，小數點後一位，0～24
  function bindHours(input, onChange) {
    input.addEventListener('input', () => {
      let s = input.value.replace(/[^\d.]/g, '');
      const i = s.indexOf('.');
      if (i >= 0) s = s.slice(0, i + 1) + s.slice(i + 1).replace(/\./g, '').slice(0, 1);
      if (Number(s) > 24) s = '24';
      input.value = s;
      onChange && onChange();
    });
  }
  function fmtH(x) { return x === Infinity ? '' : (Math.round(x * 10) / 10); }

  // ───────── 頁面：月曆 ─────────
  function viewCalendar(root) {
    root.innerHTML = calendarHTML(true) + stickers('cal');
    bindCalendar(root, true);
  }

  // ───────── 頁面：紀錄（單日）─────────
  function viewRecord(root, ds) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ds)) { location.hash = '#/calendar'; return; }
    const year = +ds.slice(0, 4);
    if (!loadCalCache(year) && !calErr[year] && cfg.apiUrl) {
      root.innerHTML = '<div class="loading">讀取日曆中…</div>';
      ensureCal(year).then(() => { if (location.hash === '#/record/' + ds) render(); });
      return;
    }
    const rec = data.records[ds];
    const isLocked = locked(ds.slice(0, 7));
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
      <div class="card glass">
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
    const readHours = () => { const s = hoursEl.value.trim(); return s === '' ? null : Number(s); };
    const recalc = () => {
      const ot = $('input[name=ot]:checked').value === '1';
      const hol = $('input[name=hol]:checked').value === '1';
      result = C.dailyPay(readHours() || 0, moneyVal(rateEl), ot, hol, tiers());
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
    bindHours(hoursEl, recalc);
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

  // ───────── 頁面：多選日期批次輸入 ─────────
  function viewBatch(root) {
    const dates = Array.from(multi.set).sort();
    if (!dates.length) { location.hash = '#/calendar'; return; }
    const years = Array.from(new Set(dates.map(d => +d.slice(0, 4))));
    const missing = years.filter(y => !loadCalCache(y) && !calErr[y] && cfg.apiUrl);
    if (missing.length) {
      root.innerHTML = '<div class="loading">讀取日曆中…</div>';
      Promise.all(missing.map(y => ensureCal(y))).then(() => { if (location.hash === '#/batch') render(); });
      return;
    }
    const existing = dates.filter(d => data.records[d]);
    const chips = dates.map(d => `<span class="dchip ${isRed(d) ? 'hol' : ''} ${data.records[d] ? 'has' : ''}">${md(d)}(${WEEK[weekday(d)]})</span>`).join('');
    root.innerHTML = `
      <div class="datehead">多選輸入 <small>共 ${dates.length} 天</small></div>
      <div class="dchips">${chips}</div>
      ${existing.length ? `<div class="lockmsg warn">⚠ 其中 ${existing.length} 天已有紀錄（虛線框），儲存後會被覆蓋</div>` : ''}
      <div class="card glass">
        <div class="row"><label for="f-hours">工時<span class="req">*</span></label>
          <input id="f-hours" inputmode="decimal" placeholder="例如 8 或 8.5"></div>
        <div class="row"><span class="lbl">加班日<span class="req">*</span></span>
          <div class="radios">
            <label><input type="radio" name="ot" value="1">是</label>
            <label><input type="radio" name="ot" value="0" checked>否</label>
          </div></div>
        <div class="row"><span class="lbl">國定假日<span class="req">*</span></span>
          <div class="radios">
            <label><input type="radio" name="hol" value="auto" checked>依日曆</label>
            <label><input type="radio" name="hol" value="1">是</label>
            <label><input type="radio" name="hol" value="0">否</label>
          </div></div>
        <div class="row"><label for="f-rate">基礎時薪<span class="req">*</span></label>
          <input id="f-rate" inputmode="numeric" value="${money(Number(data.params.lastRate) || 0)}"></div>
        <div class="row"><label for="f-note">備註</label><input id="f-note" class="left"></div>
        <div class="row"><span class="lbl">合計薪資</span><div id="f-pay" class="val">0</div></div>
        <div id="f-break" class="breakdown"></div>
      </div>
      <div class="actions">
        <button class="btn ghost" id="b-back">返回選日期</button>
        <button class="btn" id="b-save">全部儲存</button>
      </div>
      <p class="hint">「依日曆」＝每一天各自依政府日曆判斷（週一～週五放假日為國定假日）。每天的薪資各自計算、各自存一筆。</p>`;
    const hoursEl = $('#f-hours'), rateEl = $('#f-rate');
    let list = [], bad = [];
    const recalc = () => {
      const h = Number(hoursEl.value) || 0;
      const ot = $('input[name=ot]:checked').value === '1';
      const holMode = $('input[name=hol]:checked').value;
      list = []; bad = [];
      let total = 0;
      const lines = [];
      dates.forEach(d => {
        const hol = holMode === 'auto' ? defaultHoliday(d) : holMode === '1';
        const r = C.dailyPay(h, moneyVal(rateEl), ot, hol, tiers());
        if (r.error) { bad.push(d); lines.push(`${md(d)}：<span class="neg">錯誤（加班日＋國定假日）</span>`); return; }
        total += r.pay;
        list.push({ date: d, hours: h, overtime: ot, holiday: hol, rate: moneyVal(rateEl), note: '', pay: r.pay });
        lines.push(`${md(d)}（${C.TYPE_NAMES[r.type]}）：${money(r.pay)}`);
      });
      const payEl = $('#f-pay');
      payEl.textContent = bad.length ? '錯誤' : money(total);
      payEl.className = 'val' + (bad.length ? ' err' : '');
      $('#f-break').innerHTML = lines.join('<br>');
      $('#b-save').disabled = !!bad.length;
    };
    bindHours(hoursEl, recalc);
    bindMoney(rateEl, recalc);
    $$('input[type=radio]', root).forEach(r => r.addEventListener('change', recalc));
    recalc();
    $('#b-back').onclick = () => { location.hash = '#/calendar'; };
    $('#b-save').onclick = async () => {
      if (hoursEl.value.trim() === '') { toast('請輸入工時'); hoursEl.focus(); return; }
      if (bad.length) { toast('有日期同時是加班日與國定假日'); return; }
      if (existing.length && !confirm(`有 ${existing.length} 天已有紀錄，確定要覆蓋嗎？`)) return;
      const note = $('#f-note').value.trim();
      list.forEach(r => { r.note = note; });
      const btn = $('#b-save'); btn.disabled = true; btn.textContent = '儲存中…';
      try {
        await api('saveRecords', { records: list });
        list.forEach(r => { data.records[r.date] = r; });
        data.params.lastRate = moneyVal(rateEl); saveData();
        toast(`已儲存 ${list.length} 天`);
        const last = dates[dates.length - 1];
        cursor = { y: +last.slice(0, 4), m: +last.slice(5, 7) };
        multi.on = false; multi.set.clear();
        location.hash = '#/calendar';
      } catch (e) { toast('儲存失敗：' + e.message, 5000); btn.disabled = false; btn.textContent = '全部儲存'; }
    };
  }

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
    root.innerHTML = calendarHTML(false) + `
      ${isLocked ? `<div class="lockmsg">🔒 此月份已超過 ${lockMonths()} 個月，欄位鎖定不可修改</div>` : ''}
      <div class="card glass">
        <h2>${cursor.y} 年 ${cursor.m} 月 月報表</h2>
        <div class="row"><span class="lbl">工作月薪</span><div class="val" id="r-work">${money(workPay)}</div></div>
        <div class="row"><label for="r-allow">加給<span class="req">*</span></label><input id="r-allow" inputmode="numeric" value="${money(allowance)}" ${dis}></div>
        <div class="row"><label for="r-ins">勞健保<span class="req">*</span></label><input id="r-ins" inputmode="numeric" value="${money(insurance)}" ${dis}></div>
        <div class="row"><span class="lbl">應收月薪</span><div class="val" id="r-recv"></div></div>
        <div class="row"><label for="r-act">實收月薪<span class="req">*</span></label><input id="r-act" inputmode="numeric" ${dis}></div>
        <div class="row"><span class="lbl">差額</span><div class="val" id="r-diff"></div></div>
      </div>
      <div class="actions"><button class="btn" id="r-save" ${dis}>儲存月報表</button></div>
      <p class="hint">應收月薪＝工作月薪＋加給－勞健保；差額＝實收月薪－應收月薪。實收月薪預設同應收月薪。</p>${stickers('report')}`;
    bindCalendar(root, false);
    const allowEl = $('#r-allow'), insEl = $('#r-ins'), actEl = $('#r-act');
    actEl.value = money(saved ? saved.actual : workPay + allowance - insurance);
    const recalc = () => {
      const m = C.monthCalc(workPay, moneyVal(allowEl), moneyVal(insEl), actualTouched ? moneyVal(actEl) : null);
      $('#r-recv').textContent = money(m.receivable);
      $('#r-recv').classList.toggle('neg', m.receivable < 0);
      if (!actualTouched) actEl.value = money(Math.max(0, m.receivable));
      const diff = moneyVal(actEl) - m.receivable;
      $('#r-diff').textContent = (diff > 0 ? '+' : '') + money(diff);
      $('#r-diff').classList.toggle('neg', diff < 0);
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
    const yNow = now.getFullYear();
    let calYear = (now.getMonth() + 1 >= NEXT_YEAR_FROM_MONTH) ? yNow + 1 : yNow;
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
    const calStatus = () => {
      const ys = [yNow - 1, yNow, yNow + 1];
      return ys.map(y => {
        const c = loadCalCache(y);
        return `<span class="dchip ${c ? 'ok' : ''}">${y} ${c ? '✓ 已下載' : (calErr[y] ? '✕ ' + esc(calErr[y]) : '未下載')}</span>`;
      }).join('');
    };
    const draw = () => {
      const connected = !!(cfg.apiUrl && cfg.ok);
      let calOpts = '';
      for (let y = yNow - 3; y <= yNow + 1; y++) calOpts += `<option value="${y}" ${y === calYear ? 'selected' : ''}>${y} 年（民國 ${y - 1911} 年）</option>`;
      root.innerHTML = `
        <details class="card glass conn" ${connected ? '' : 'open'}>
          <summary><span>連線設定（Google 試算表）</span><span class="state ${connected ? 'ok' : ''}">${connected ? '● 已連線' : '○ 未連線'}</span></summary>
          <div class="row"><label for="p-url">網址</label><input id="p-url" class="left" placeholder="（空白）請貼上 /exec 結尾的網址" value="${esc(cfg.apiUrl)}"></div>
          <div class="row"><label for="p-token">通行碼</label><input id="p-token" class="left" value="${esc(cfg.token)}"></div>
          <div class="actions"><button class="btn" id="p-conn">儲存並測試連線</button></div>
        </details>
        <div class="card glass">
          ${tierBlock('normal')}${tierBlock('overtime')}${tierBlock('holiday')}
          <h2>其他</h2>
          <div class="row"><label for="p-lock">鎖定月數</label><input id="p-lock" inputmode="numeric" value="${lockMonths()}"></div>
          <p class="hint">例：3 ＝ 現在是 12 月時，9 月（含）以前的紀錄與月報表鎖定不可改。0 ＝ 不鎖定。</p>
          <div class="actions">
            <button class="btn ghost" id="p-reset">恢復法定預設</button>
            <button class="btn" id="p-save">儲存參數</button>
          </div>
        </div>
        <div class="card glass">
          <h2>政府日曆</h2>
          <div class="dchips">${calStatus()}</div>
          <p class="hint">每年 ${NEXT_YEAR_FROM_MONTH} 月起，開啟 App 時會自動下載下一年度日曆（尚未公布就下次再試）。人事總處若更新日曆，也可在這裡手動重新下載。</p>
          <div class="row"><label for="p-caly">年度</label><select id="p-caly">${calOpts}</select></div>
          <div class="actions"><button class="btn ghost" id="p-cal">下載／更新日曆</button></div>
        </div>
        ${stickers('params')}<p class="hint" style="text-align:center">版本 ${VERSION}</p>`;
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
        collect();
        cfg = { apiUrl: $('#p-url').value.trim(), token: $('#p-token').value.trim(), ok: false };
        saveCfg();
        try {
          await api('ping', {}, true);
          cfg.ok = true; saveCfg();
          toast('連線成功');
          await syncAll();
          draw();
        } catch (e) { toast('連線失敗：' + e.message, 5000); draw(); }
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
      $('#p-caly').onchange = e => { calYear = +e.target.value; };
      $('#p-cal').onclick = async () => {
        collect();
        const y = calYear;
        const btn = $('#p-cal'); btn.disabled = true; btn.textContent = '下載中…';
        const c = await ensureCal(y, true);
        toast(c ? y + ' 年日曆已下載' : '下載失敗：' + (calErr[y] || ''), 4000);
        draw();
      };
    };
    draw();
    if (!cfg.apiUrl) banner('第一次使用：請填入 Google Apps Script 網址與通行碼，再按「儲存並測試連線」。');
  }

  // ───────── 頁面：設定（顯示，只存在這支手機）─────────
  const THEMES = [
    { id: 'soda', name: '汽水綠', desc: '清透薄荷綠＋白', sw: ['#2fc496', '#e6faf3', '#ffffff'], meta: '#3eb489' },
    { id: 'contrast', name: '高對比', desc: '白底黑字、粗框線，最好讀', sw: ['#00704f', '#ffffff', '#000000'], meta: '#00704f' },
    { id: 'dark', name: '深色', desc: '晚上不刺眼', sw: ['#3fd29b', '#1b2d28', '#0f1c19'], meta: '#12221e' },
    { id: 'pudding', name: '焦糖布丁', desc: '奶油黃＋焦糖棕', sw: ['#f2c23a', '#fff6d6', '#8a5a2b'], meta: '#f0c03c' },
    { id: 'custom', name: '自訂', desc: '自己挑顏色', sw: [], meta: '#2fc496' }
  ];
  const CUSTOM_DEF = { primary: '#2fc496', bg: '#e9fbf4', card: '#ffffff', text: '#1d4a3f', red: '#f0516a' };
  const CUSTOM_FIELDS = [['primary', '主色（按鈕、重點）'], ['bg', '背景色'], ['card', '卡片色'], ['text', '文字色'], ['red', '假日紅字']];
  // ── 顏色小工具 ──
  function hex2rgb(h) { h = String(h).replace('#', ''); if (h.length === 3) h = h.split('').map(c => c + c).join(''); const n = parseInt(h, 16) || 0; return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
  function rgb2hex(r) { return '#' + r.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join(''); }
  function mix(a, b, t) { const x = hex2rgb(a), y = hex2rgb(b); return rgb2hex(x.map((v, i) => v + (y[i] - v) * t)); }
  function lum(h) { const c = hex2rgb(h).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }); return .2126 * c[0] + .7152 * c[1] + .0722 * c[2]; }
  function contrastRatio(a, b) { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + .05) / (Math.min(l1, l2) + .05); }
  // 由 5 個顏色推出整套主題變數
  function customVars(c) {
    const dark = lum(c.bg) < .18;
    const pd = dark ? mix(c.primary, '#ffffff', .35) : mix(c.primary, '#000000', .35); // 深一階（強調字）
    const onP = contrastRatio(c.primary, '#ffffff') >= 2.6 ? '#ffffff' : '#1a1a1a';      // 按鈕上的字
    const rgb = h => hex2rgb(h).join(', ');
    return {
      '--mint': c.primary, '--mint-2': mix(c.primary, '#ffffff', .35), '--mint-dark': pd,
      '--mint-soft': mix(c.primary, c.card, .86), '--mint-line': 'rgba(' + rgb(c.primary) + ', .3)',
      '--text': c.text, '--muted': mix(c.text, c.bg, .45), '--red': c.red,
      '--glass': 'rgba(' + rgb(c.card) + ', .82)', '--glass-line': 'rgba(' + rgb(mix(c.card, '#ffffff', .5)) + ', .9)',
      '--c-bg': c.bg, '--c-bg2': mix(c.bg, dark ? '#000000' : '#ffffff', .6), '--c-card': c.card, '--c-on': onP,
      '--card-rgb': rgb(c.card), '--cell-rgb': rgb(mix(c.card, c.primary, .06)),
      '--has-rgb': rgb(mix(c.card, c.primary, .22)), '--sel-rgb': rgb(mix(c.card, c.primary, .4)),
      '--veil-rgb': rgb(c.bg)
    };
  }
  const FONTS = [{ id: 'm', name: '標準' }, { id: 'l', name: '大' }, { id: 'xl', name: '特大' }];
  function uiPrefs() { return Object.assign({ theme: 'soda', font: 'm', bg: '0', veil: 55, stk: true, cardT: 35, custom: Object.assign({}, CUSTOM_DEF) }, readLS(LS_UI) || {}); }
  // 空白處的貼圖（設定頁可關）
  function stickers() { return ''; } // 舊版固定貼圖，已改用可自由排版的貼圖層
  const BGS = [{ id: '0', name: '無' }, { id: '1', name: '背景 1' }, { id: '2', name: '背景 2' }, { id: '3', name: '背景 3' }, { id: 'c', name: '自訂' }];
  function applyUI() {
    const u = uiPrefs();
    document.documentElement.dataset.theme = u.theme;
    document.documentElement.dataset.font = u.font;
    document.documentElement.dataset.bg = u.bg;
    const cbg = localStorage.getItem(LS_BGC);
    if (cbg) document.documentElement.style.setProperty('--bgc', 'url(' + cbg + ')');
    else document.documentElement.style.removeProperty('--bgc');
    const rs = document.documentElement.style;
    rs.setProperty('--veil', u.veil / 100);
    rs.setProperty('--card-a', (100 - u.cardT) / 100);
    // 自訂主題：清掉舊變數再套新的；同時存一份給 index.html 開頭先套，避免閃爍
    const cv = customVars(Object.assign({}, CUSTOM_DEF, u.custom || {}));
    Object.keys(cv).forEach(k => rs.removeProperty(k));
    if (u.theme === 'custom') Object.keys(cv).forEach(k => rs.setProperty(k, cv[k]));
    writeLS(LS_UI, Object.assign(u, { cv: u.theme === 'custom' ? cv : null }));
    const t = THEMES.find(x => x.id === u.theme) || THEMES[0];
    const meta = document.querySelector('meta[name=theme-color]');
    if (meta) meta.setAttribute('content', u.theme === 'custom' ? u.custom.primary : t.meta);
    renderStk();
  }
  // ───────── 自訂背景：拖曳＋縮放框選範圍（不變形，依手機螢幕比例裁切）─────────
  function openCropper(file, done) {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onerror = () => { URL.revokeObjectURL(url); toast('這張圖片讀不到，請換一張（建議 JPG / PNG）', 4000); };
    img.onload = () => {
      const ov = document.createElement('div');
      ov.className = 'cropper';
      ov.innerHTML = `
        <div class="crop-head">拖曳移動、雙指或滑桿縮放，框內就是背景範圍</div>
        <div class="crop-frame"><img alt=""></div>
        <div class="crop-tools">
          <span>縮放</span><input type="range" min="100" max="400" value="100" class="crop-zoom">
        </div>
        <div class="actions crop-actions"><button class="btn ghost" data-c="cancel">取消</button><button class="btn" data-c="ok">使用這個範圍</button></div>`;
      document.body.appendChild(ov);
      const frame = $('.crop-frame', ov), pic = $('img', frame), zoomEl = $('.crop-zoom', ov);
      pic.src = url;
      // 框的比例＝手機螢幕比例（直向）
      const vw = window.innerWidth, vh = window.innerHeight;
      const ratio = Math.min(vw, vh) / Math.max(vw, vh);
      const maxH = vh * 0.62, maxW = vw * 0.86;
      let H = maxH, W = H * ratio;
      if (W > maxW) { W = maxW; H = W / ratio; }
      frame.style.width = W + 'px'; frame.style.height = H + 'px';
      const iw = img.naturalWidth, ih = img.naturalHeight;
      const s0 = Math.max(W / iw, H / ih);
      let z = 1, s = s0, x = (W - iw * s) / 2, y = (H - ih * s) / 2;
      const clamp = () => {
        x = Math.min(0, Math.max(W - iw * s, x));
        y = Math.min(0, Math.max(H - ih * s, y));
      };
      const draw = () => { clamp(); pic.style.width = iw * s + 'px'; pic.style.height = ih * s + 'px'; pic.style.transform = `translate(${x}px, ${y}px)`; };
      const setZoom = (nz, cx, cy) => {
        nz = Math.min(4, Math.max(1, nz));
        const ns = s0 * nz;
        cx = cx == null ? W / 2 : cx; cy = cy == null ? H / 2 : cy;
        x = cx - (cx - x) * ns / s; y = cy - (cy - y) * ns / s;
        z = nz; s = ns; zoomEl.value = Math.round(z * 100); draw();
      };
      draw();
      zoomEl.oninput = () => setZoom(zoomEl.value / 100);
      const pts = new Map(); let pinch = null;
      frame.addEventListener('pointerdown', e => { frame.setPointerCapture(e.pointerId); pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); });
      frame.addEventListener('pointermove', e => {
        if (!pts.has(e.pointerId)) return;
        const prev = pts.get(e.pointerId);
        pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pts.size === 1) { x += e.clientX - prev.x; y += e.clientY - prev.y; draw(); }
        else if (pts.size === 2) {
          const [p1, p2] = [...pts.values()];
          const d = Math.hypot(p1.x - p2.x, p1.y - p2.y);
          const r = frame.getBoundingClientRect();
          const cx = (p1.x + p2.x) / 2 - r.left, cy = (p1.y + p2.y) / 2 - r.top;
          if (pinch) setZoom(z * d / pinch, cx, cy);
          pinch = d;
        }
      });
      const up = e => { pts.delete(e.pointerId); if (pts.size < 2) pinch = null; };
      frame.addEventListener('pointerup', up); frame.addEventListener('pointercancel', up);
      const close = () => { ov.remove(); URL.revokeObjectURL(url); };
      $('[data-c=cancel]', ov).onclick = close;
      $('[data-c=ok]', ov).onclick = () => {
        const outW = Math.min(1080, Math.round(W * Math.min(3, window.devicePixelRatio || 2)));
        const outH = Math.round(outW * H / W);
        const cv = document.createElement('canvas'); cv.width = outW; cv.height = outH;
        const ctx = cv.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, -x / s, -y / s, W / s, H / s, 0, 0, outW, outH);
        let q = 0.85, data = cv.toDataURL('image/jpeg', q);
        while (data.length > 1500000 && q > 0.4) { q -= 0.1; data = cv.toDataURL('image/jpeg', q); }
        try { localStorage.setItem(LS_BGC, data); }
        catch (err) { toast('手機空間不足，存不下這張背景', 4000); return; }
        writeLS(LS_UI, Object.assign(uiPrefs(), { bg: 'c' }));
        applyUI(); close(); toast('已換成自訂背景'); done && done();
      };
    };
    img.src = url;
  }

  function viewSettings(root) {
    const u = uiPrefs();
    root.innerHTML = `
      <div class="card glass">
        <h2>主題顏色</h2>
        <div class="themes">${THEMES.map(t => `
          <button class="theme ${u.theme === t.id ? 'on' : ''}" data-theme-id="${t.id}">
            <span class="sw">${(t.id === 'custom' ? [u.custom.primary, u.custom.bg, u.custom.text] : t.sw).map(c => `<i style="background:${c}"></i>`).join('')}</span>
            <span class="tname">${t.name}</span><span class="tdesc">${t.desc}</span>
          </button>`).join('')}</div>
        ${u.theme === 'custom' ? `<div class="custombox">
          ${CUSTOM_FIELDS.map(([k, n]) => `<div class="row"><label for="cc-${k}">${n}</label><div class="cpick"><input type="color" id="cc-${k}" data-cc="${k}" value="${u.custom[k] || CUSTOM_DEF[k]}"><code>${u.custom[k] || CUSTOM_DEF[k]}</code></div></div>`).join('')}
          <p class="hint" id="cc-warn"></p>
          <div class="actions" style="margin:6px 0"><button class="btn ghost" id="cc-reset">重設成預設顏色</button></div>
        </div>` : ''}
        <h2>字體大小</h2>
        <div class="radios left">${FONTS.map(f => `<label><input type="radio" name="font" value="${f.id}" ${u.font === f.id ? 'checked' : ''}>${f.name}</label>`).join('')}</div>
        <h2>背景圖片</h2>
        <div class="bgs">${BGS.map(b => `
          <button class="bgopt ${u.bg === b.id ? 'on' : ''}" data-bg-id="${b.id}">
            ${b.id === '0' ? '<span class="none">無</span>'
              : b.id === 'c' ? (localStorage.getItem(LS_BGC) ? `<img src="${localStorage.getItem(LS_BGC)}" alt="自訂"><span class="tag">自訂</span>` : '<span class="none">＋<br>上傳</span>')
              : `<img src="bg/bg${b.id}-s.jpg" alt="${b.name}">`}
          </button>`).join('')}</div>
        <div class="actions" style="margin:8px 0">
          <button class="btn ghost" id="s-up">📷 上傳新背景</button>
          ${localStorage.getItem(LS_BGC) ? '<button class="btn danger" id="s-del">刪除自訂</button>' : ''}
        </div>
        <input type="file" id="s-file" accept="image/*" hidden>
        <div class="row"><label for="s-veil">淡化程度</label><input id="s-veil" type="range" min="20" max="85" step="5" value="${u.veil}" ${u.bg === '0' ? 'disabled' : ''}></div>
        <p class="hint">數字越大越淡，字越清楚。目前：<b id="s-veil-v">${u.veil}%</b></p>
        <div class="row"><label for="s-card">卡片透明度</label><input id="s-card" type="range" min="0" max="85" step="5" value="${u.cardT}" ${u.bg === '0' ? 'disabled' : ''}></div>
        <p class="hint">數字越大，月曆格子和卡片越透明，背景露出越多（太透明字會比較難讀）。目前：<b id="s-card-v">${u.cardT}%</b>${u.bg === '0' ? '　（要先選一張背景圖片）' : ''}</p>
        <p class="preview">預覽：12 月 25 日　工時 <b>8.5</b>　當日總薪資 <b>1,666</b></p>
        <p class="hint">這些設定只存在這支手機（每個人可以設自己的），不會寫進 Google 試算表。</p>
      </div>
      ${stkSettingsHTML()}
      <div class="card glass">
        <h2>帳號安全</h2>
        <p class="hint">• 請到 Google 帳戶 →「安全性」開啟<b>兩步驟驗證</b>。<br>• 通行碼外洩時：到 Apps Script 執行 <b>resetToken</b> 取得新通行碼，再到「參數 → 連線設定」換上新的。</p>
      </div>
      ${stickers('settings')}<p class="hint" style="text-align:center">版本 ${VERSION}</p>`;
    $$('input[name=stk]', root).forEach(r => r.onchange = () => {
      writeLS(LS_UI, Object.assign(uiPrefs(), { stk: r.value === '1' })); renderStk(); viewSettings(root);
      toast(r.value === '1' ? '貼圖已顯示' : '貼圖已隱藏（貼圖庫和排版都保留）');
    });
    const card = $('#s-card', root);
    card.oninput = () => { writeLS(LS_UI, Object.assign(uiPrefs(), { cardT: +card.value })); applyUI(); $('#s-card-v', root).textContent = card.value + '%'; };
    const ccWarn = () => {
      const w = $('#cc-warn', root); if (!w) return;
      const c = Object.assign({}, CUSTOM_DEF, uiPrefs().custom);
      const r = contrastRatio(c.text, c.card);
      w.textContent = r < 4.5 ? `⚠ 文字色和卡片色太接近（對比 ${r.toFixed(1)}，建議 4.5 以上），字會不好讀` : `對比 ${r.toFixed(1)}，好讀 ✓`;
      w.style.color = r < 4.5 ? 'var(--red)' : '';
    };
    $$('[data-cc]', root).forEach(inp => inp.oninput = () => {
      const u2 = uiPrefs(); u2.custom = Object.assign({}, CUSTOM_DEF, u2.custom, { [inp.dataset.cc]: inp.value });
      writeLS(LS_UI, u2); applyUI(); inp.nextElementSibling.textContent = inp.value; ccWarn();
    });
    $$('[data-cc]', root).forEach(inp => inp.onchange = () => viewSettings(root)); // 選完顏色後更新主題縮圖
    const ccr = $('#cc-reset', root);
    if (ccr) ccr.onclick = () => { const u2 = uiPrefs(); u2.custom = Object.assign({}, CUSTOM_DEF); writeLS(LS_UI, u2); applyUI(); viewSettings(root); };
    ccWarn();
    bindStkSettings(root, () => viewSettings(root));
    $$('[data-theme-id]', root).forEach(b => b.onclick = () => {
      writeLS(LS_UI, Object.assign(uiPrefs(), { theme: b.dataset.themeId })); applyUI(); viewSettings(root);
    });
    $$('[data-bg-id]', root).forEach(b => b.onclick = () => {
      if (b.dataset.bgId === 'c' && !localStorage.getItem(LS_BGC)) { $('#s-file', root).click(); return; }
      writeLS(LS_UI, Object.assign(uiPrefs(), { bg: b.dataset.bgId })); applyUI(); viewSettings(root);
    });
    $('#s-up', root).onclick = () => $('#s-file', root).click();
    $('#s-file', root).onchange = e => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) openCropper(f, () => viewSettings(root));
    };
    const sdel = $('#s-del', root);
    if (sdel) sdel.onclick = () => {
      if (!confirm('刪除自訂背景？')) return;
      localStorage.removeItem(LS_BGC);
      const u2 = uiPrefs(); if (u2.bg === 'c') u2.bg = '0';
      writeLS(LS_UI, u2); applyUI(); viewSettings(root);
    };
    const veil = $('#s-veil', root);
    veil.oninput = () => {
      writeLS(LS_UI, Object.assign(uiPrefs(), { veil: +veil.value })); applyUI();
      $('#s-veil-v', root).textContent = veil.value + '%';
    };
    $$('input[name=font]', root).forEach(r => r.onchange = () => {
      writeLS(LS_UI, Object.assign(uiPrefs(), { font: r.value })); applyUI();
    });
  }

  // ═════════ 貼圖：貼圖庫＋每頁自由排版（存在這支手機）═════════
  const LS_STK = 'wt.stk', STK_MAX = 12;
  const STK_PAGES = { cal: '月曆', report: '月報表', params: '參數', settings: '設定' };
  const BUILTIN = [{ id: 'b1', src: 'stickers/s1.png' }, { id: 'b2', src: 'stickers/s2.png' }, { id: 'b3', src: 'stickers/s3.png' }];
  function stkDefaults() {
    return {
      lib: BUILTIN.map(b => Object.assign({}, b)),
      pages: {
        cal: [{ id: 'b2', x: 72, y: 84, w: 44, r: 0 }, { id: 'b1', x: 16, y: 83, w: 22, r: -6 }],
        report: [{ id: 'b3', x: 80, y: 84, w: 30, r: 8 }],
        params: [{ id: 'b1', x: 82, y: 84, w: 22, r: -6 }],
        settings: [{ id: 'b3', x: 20, y: 84, w: 30, r: 8 }, { id: 'b2', x: 70, y: 85, w: 44, r: 0 }]
      }
    };
  }
  function stkData() { const d = readLS(LS_STK); return (d && d.lib && d.pages) ? d : stkDefaults(); }
  function stkSave(d) {
    try { localStorage.setItem(LS_STK, JSON.stringify(d)); return true; }
    catch (e) { toast('手機空間不足，存不下更多貼圖', 4000); return false; }
  }
  function pageKey() {
    const p = (location.hash || '#/calendar').replace(/^#\//, '').split('/')[0] || 'calendar';
    return { calendar: 'cal', report: 'report', params: 'params', settings: 'settings' }[p] || '';
  }
  const stkEdit = { on: false, page: '', sel: -1 };
  function stkLayer() {
    let el = document.getElementById('stklayer');
    if (!el) { el = document.createElement('div'); el.id = 'stklayer'; el.setAttribute('aria-hidden', 'true'); document.documentElement.appendChild(el); }
    return el;
  }
  function renderStk() {
    const layer = stkLayer();
    const key = stkEdit.on ? stkEdit.page : pageKey();
    const show = stkEdit.on || (uiPrefs().stk && key);
    if (!show) { layer.innerHTML = ''; return; }
    const d = stkData();
    const lib = {}; d.lib.forEach(s => { lib[s.id] = s.src; });
    layer.innerHTML = (d.pages[key] || []).map((p, i) => lib[p.id]
      ? `<img class="stk2 ${stkEdit.on && stkEdit.sel === i ? 'sel' : ''}" data-i="${i}" src="${lib[p.id]}" alt="" draggable="false"
           style="left:${p.x}%;top:${p.y}%;width:${p.w}vw;transform:translate(-50%,-50%) rotate(${p.r}deg)">` : '').join('');
  }

  // ── 排版模式 ──
  function startStkEdit(page) {
    stkEdit.on = true; stkEdit.page = page; stkEdit.sel = -1;
    const map = { cal: '#/calendar', report: '#/report', params: '#/params', settings: '#/settings' };
    if (location.hash !== map[page]) location.hash = map[page]; else render();
    let veil = document.getElementById('stkveil');
    if (!veil) { veil = document.createElement('div'); veil.id = 'stkveil'; document.documentElement.appendChild(veil); }
    let bar = document.getElementById('stkbar');
    if (!bar) { bar = document.createElement('div'); bar.id = 'stkbar'; document.documentElement.appendChild(bar); }
    document.documentElement.classList.add('stk-editing');
    drawStkBar(); bindStkLayer();
  }
  function endStkEdit() {
    stkEdit.on = false; stkEdit.sel = -1;
    document.documentElement.classList.remove('stk-editing');
    ['stkveil', 'stkbar', 'stkpick'].forEach(id => { const e = document.getElementById(id); if (e) e.remove(); });
    renderStk(); toast('排版已儲存');
  }
  function drawStkBar() {
    const bar = document.getElementById('stkbar'); if (!bar) return;
    const d = stkData(); const p = (d.pages[stkEdit.page] || [])[stkEdit.sel];
    bar.innerHTML = `
      <div class="sb-title">排版：${STK_PAGES[stkEdit.page]}頁　<small>${p ? '拖曳移動、雙指縮放' : '點一張貼圖來調整'}</small></div>
      ${p ? `<div class="sb-row"><span>大小</span><input type="range" min="6" max="95" value="${p.w}" data-k="w"></div>
             <div class="sb-row"><span>旋轉</span><input type="range" min="-180" max="180" value="${p.r}" data-k="r"></div>` : ''}
      <div class="sb-btns">
        <button class="chip" data-a="add">＋ 加入貼圖</button>
        ${p ? '<button class="chip danger" data-a="del">刪除這張</button>' : ''}
        <button class="chip solid" data-a="done">完成</button>
      </div>`;
    $$('input[type=range]', bar).forEach(r => r.oninput = () => {
      const d2 = stkData(); const q = d2.pages[stkEdit.page][stkEdit.sel]; if (!q) return;
      q[r.dataset.k] = +r.value; stkSave(d2); renderStk();
    });
    $('[data-a=done]', bar).onclick = endStkEdit;
    $('[data-a=add]', bar).onclick = openStkPicker;
    const del = $('[data-a=del]', bar);
    if (del) del.onclick = () => { const d2 = stkData(); d2.pages[stkEdit.page].splice(stkEdit.sel, 1); stkSave(d2); stkEdit.sel = -1; renderStk(); drawStkBar(); };
  }
  function openStkPicker() {
    const d = stkData();
    let pick = document.getElementById('stkpick');
    if (!pick) { pick = document.createElement('div'); pick.id = 'stkpick'; document.documentElement.appendChild(pick); }
    pick.innerHTML = `<div class="sp-box"><div class="sb-title">選一張貼圖加入</div>
      <div class="sp-grid">${d.lib.map(s => `<button data-id="${s.id}"><img src="${s.src}" alt=""></button>`).join('') || '<p class="hint">貼圖庫是空的，請先到設定頁上傳</p>'}</div>
      <div class="sb-btns"><button class="chip" data-a="close">取消</button></div></div>`;
    $('[data-a=close]', pick).onclick = () => pick.remove();
    $$('[data-id]', pick).forEach(b => b.onclick = () => {
      const d2 = stkData(); (d2.pages[stkEdit.page] = d2.pages[stkEdit.page] || []).push({ id: b.dataset.id, x: 50, y: 55, w: 30, r: 0 });
      stkSave(d2); stkEdit.sel = d2.pages[stkEdit.page].length - 1; pick.remove(); renderStk(); drawStkBar();
    });
  }
  function bindStkLayer() {
    const layer = stkLayer();
    if (layer.dataset.bound) return; layer.dataset.bound = '1';
    const pts = new Map(); let pinch = null, dragI = -1;
    layer.addEventListener('pointerdown', e => {
      if (!stkEdit.on) return;
      const t = e.target.closest('.stk2');
      if (t && pts.size === 0) { dragI = +t.dataset.i; if (stkEdit.sel !== dragI) { stkEdit.sel = dragI; renderStk(); drawStkBar(); } }
      if (dragI < 0) { stkEdit.sel = -1; renderStk(); drawStkBar(); return; }
      layer.setPointerCapture(e.pointerId); pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); e.preventDefault();
    });
    layer.addEventListener('pointermove', e => {
      if (!stkEdit.on || !pts.has(e.pointerId) || dragI < 0) return;
      const prev = pts.get(e.pointerId); pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const d = stkData(); const q = d.pages[stkEdit.page][dragI]; if (!q) return;
      if (pts.size === 1) {
        q.x = Math.min(100, Math.max(0, q.x + (e.clientX - prev.x) / window.innerWidth * 100));
        q.y = Math.min(100, Math.max(0, q.y + (e.clientY - prev.y) / window.innerHeight * 100));
      } else if (pts.size === 2) {
        const [p1, p2] = [...pts.values()]; const dd = Math.hypot(p1.x - p2.x, p1.y - p2.y);
        if (pinch) q.w = Math.min(95, Math.max(6, q.w * dd / pinch));
        pinch = dd;
      }
      stkSave(d); const img = layer.querySelector(`[data-i="${dragI}"]`);
      if (img) { img.style.left = q.x + '%'; img.style.top = q.y + '%'; img.style.width = q.w + 'vw'; }
    });
    const up = e => { pts.delete(e.pointerId); if (pts.size < 2) pinch = null; if (pts.size === 0) { dragI = -1; drawStkBar(); } };
    layer.addEventListener('pointerup', up); layer.addEventListener('pointercancel', up);
  }

  // ── 上傳＋簡易去背（從圖片四邊吃掉相近的背景色）──
  function openStkUpload(file, done) {
    const d0 = stkData();
    if (d0.lib.length >= STK_MAX) { toast(`貼圖庫最多 ${STK_MAX} 張，請先刪掉幾張`, 4000); return; }
    const url = URL.createObjectURL(file); const img = new Image();
    img.onerror = () => { URL.revokeObjectURL(url); toast('這張圖片讀不到，請換一張（JPG / PNG）', 4000); };
    img.onload = () => {
      const sc = Math.min(1, 600 / Math.max(img.naturalWidth, img.naturalHeight));
      const W = Math.max(1, Math.round(img.naturalWidth * sc)), H = Math.max(1, Math.round(img.naturalHeight * sc));
      const src = document.createElement('canvas'); src.width = W; src.height = H;
      const sctx = src.getContext('2d'); sctx.drawImage(img, 0, 0, W, H);
      const base = sctx.getImageData(0, 0, W, H);
      URL.revokeObjectURL(url);
      // 已經是透明背景（例如手機相簿去背）→ 不再去背
      let transparent = 0;
      for (let i = 3; i < base.data.length; i += 4 * 7) if (base.data[i] < 200) transparent++;
      const hasAlpha = transparent > (W * H / 7) * 0.05;
      const ov = document.createElement('div'); ov.className = 'cropper';
      ov.innerHTML = `
        <div class="crop-head">${hasAlpha ? '這張已經是透明背景，直接使用' : '去背預覽（格子＝透明）：背景沒去乾淨就調高強度，主體被吃掉就調低'}</div>
        <canvas class="stk-prev"></canvas>
        ${hasAlpha ? '' : `<div class="crop-tools"><span>去背強度</span><input type="range" min="0" max="90" value="30" class="stk-tol"><b class="stk-tolv">30</b></div>`}
        <div class="actions crop-actions"><button class="btn ghost" data-c="cancel">取消</button><button class="btn" data-c="ok">加入貼圖庫</button></div>`;
      document.body.appendChild(ov);
      const cv = $('.stk-prev', ov); cv.width = W; cv.height = H;
      const maxW = Math.min(window.innerWidth * 0.86, 420), maxH = window.innerHeight * 0.55;
      const k = Math.min(maxW / W, maxH / H); cv.style.width = W * k + 'px'; cv.style.height = H * k + 'px';
      const ctx = cv.getContext('2d');
      let out = null;
      const run = tol => {
        const px = new Uint8ClampedArray(base.data);
        if (!hasAlpha && tol > 0) {
          const bg = new Uint8Array(W * H); const stack = [];
          const fillFrom = (sx, sy) => {
            const si = sy * W + sx; if (bg[si]) return;
            const r0 = px[si * 4], g0 = px[si * 4 + 1], b0 = px[si * 4 + 2];
            stack.push(si); bg[si] = 1;
            while (stack.length) {
              const p = stack.pop(); const x = p % W, y = (p - x) / W;
              const nb = [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1];
              for (const q of nb) {
                if (q < 0 || bg[q]) continue;
                const o = q * 4;
                if (Math.abs(px[o] - r0) <= tol && Math.abs(px[o + 1] - g0) <= tol && Math.abs(px[o + 2] - b0) <= tol) { bg[q] = 1; stack.push(q); }
              }
            }
          };
          for (let x = 0; x < W; x += 3) { fillFrom(x, 0); fillFrom(x, H - 1); }
          for (let y = 0; y < H; y += 3) { fillFrom(0, y); fillFrom(W - 1, y); }
          for (let p = 0; p < W * H; p++) {
            if (bg[p]) { px[p * 4 + 3] = 0; continue; }
            const x = p % W, y = (p - x) / W;
            if ((x > 0 && bg[p - 1]) || (x < W - 1 && bg[p + 1]) || (y > 0 && bg[p - W]) || (y < H - 1 && bg[p + W])) px[p * 4 + 3] = 150; // 邊緣柔化
          }
        }
        const id = new ImageData(px, W, H); ctx.clearRect(0, 0, W, H); ctx.putImageData(id, 0, 0);
        out = id;
      };
      run(hasAlpha ? 0 : 30);
      const tolEl = $('.stk-tol', ov);
      if (tolEl) tolEl.oninput = () => { $('.stk-tolv', ov).textContent = tolEl.value; run(+tolEl.value); };
      $('[data-c=cancel]', ov).onclick = () => ov.remove();
      $('[data-c=ok]', ov).onclick = () => {
        // 裁掉透明邊，縮到最長 400px
        let x0 = W, y0 = H, x1 = -1, y1 = -1;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (out.data[(y * W + x) * 4 + 3] > 10) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        if (x1 < 0) { toast('整張都被去掉了，請把強度調低', 4000); return; }
        const cw = x1 - x0 + 1, ch = y1 - y0 + 1, s2 = Math.min(1, 400 / Math.max(cw, ch));
        const fin = document.createElement('canvas'); fin.width = Math.round(cw * s2); fin.height = Math.round(ch * s2);
        fin.getContext('2d').drawImage(cv, x0, y0, cw, ch, 0, 0, fin.width, fin.height);
        const d = stkData(); d.lib.push({ id: 'u' + Date.now().toString(36), src: fin.toDataURL('image/png') });
        if (!stkSave(d)) return;
        ov.remove(); toast('已加入貼圖庫，按「排版」把它擺到頁面上'); done && done();
      };
    };
    img.src = url;
  }
  function stkSettingsHTML() {
    const d = stkData();
    return `
      <div class="card glass">
        <h2>貼圖（${d.lib.length}／${STK_MAX}）</h2>
        <div class="row"><span class="lbl">顯示貼圖</span><div class="radios"><label><input type="radio" name="stk" value="1" ${uiPrefs().stk ? 'checked' : ''}>顯示</label><label><input type="radio" name="stk" value="0" ${!uiPrefs().stk ? 'checked' : ''}>隱藏</label></div></div>
        <div class="stklib">${d.lib.map(s => `<div class="stkitem"><img src="${s.src}" alt=""><button class="x" data-stkdel="${s.id}" aria-label="刪除">✕</button></div>`).join('')}</div>
        <div class="actions" style="margin:8px 0">
          <button class="btn ghost" id="stk-up">📷 上傳貼圖</button>
          <button class="btn ghost" id="stk-reset">恢復預設</button>
        </div>
        <input type="file" id="stk-file" accept="image/*" hidden>
        <p class="hint">上傳後會自動去背（背景單純的圖效果最好）。已經是透明背景的 PNG（例如手機相簿長按主體去背）會直接使用。</p>
        <h2>排版（把貼圖擺到頁面上）</h2>
        <div class="stkpages">${Object.keys(STK_PAGES).map(k => `<button class="chip" data-stkpage="${k}">✏️ ${STK_PAGES[k]}頁</button>`).join('')}</div>
        <p class="hint">貼圖放在內容後面，不會擋到字和按鈕，被卡片蓋住的部分會淡淡透出來。</p>
      </div>`;
  }
  function bindStkSettings(root, redraw) {
    $('#stk-up', root).onclick = () => $('#stk-file', root).click();
    $('#stk-file', root).onchange = e => { const f = e.target.files && e.target.files[0]; e.target.value = ''; if (f) openStkUpload(f, redraw); };
    $('#stk-reset', root).onclick = () => {
      if (!confirm('恢復成預設的 3 張貼圖和位置？（你上傳的貼圖會保留在貼圖庫）')) return;
      const d = stkData(), def = stkDefaults();
      const ups = d.lib.filter(s => !BUILTIN.some(b => b.id === s.id));
      def.lib = def.lib.concat(ups).slice(0, STK_MAX); stkSave(def); redraw();
    };
    $$('[data-stkdel]', root).forEach(b => b.onclick = () => {
      if (!confirm('從貼圖庫刪除這張？（所有頁面上的這張也會一起移除）')) return;
      const d = stkData(), id = b.dataset.stkdel;
      d.lib = d.lib.filter(s => s.id !== id);
      Object.keys(d.pages).forEach(k => { d.pages[k] = d.pages[k].filter(p => p.id !== id); });
      stkSave(d); redraw();
    });
    $$('[data-stkpage]', root).forEach(b => b.onclick = () => {
      if (!uiPrefs().stk) writeLS(LS_UI, Object.assign(uiPrefs(), { stk: true }));
      startStkEdit(b.dataset.stkpage);
    });
  }

  // ───────── 路由 ─────────
  function render() {
    const root = $('#view');
    const h = location.hash || '#/calendar';
    const parts = h.replace(/^#\//, '').split('/');
    const tab = (parts[0] === 'record' || parts[0] === 'batch') ? 'calendar' : parts[0];
    $$('.tabs a').forEach(a => a.classList.toggle('on', a.dataset.tab === tab));
    banner('');
    const titles = { calendar: '工時薪資紀錄', record: '紀錄', batch: '多選輸入', report: '月報表', params: '參數', settings: '設定' };
    $('#title').textContent = titles[parts[0]] || titles.calendar;
    if (parts[0] === 'record') viewRecord(root, parts[1] || '');
    else if (parts[0] === 'batch') viewBatch(root);
    else if (parts[0] === 'report') viewReport(root);
    else if (parts[0] === 'params') viewParams(root);
    else if (parts[0] === 'settings') viewSettings(root);
    else viewCalendar(root);
    renderStk();
    window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', render);
  window.addEventListener('online', () => { setSync('連線恢復'); syncAll(); });
  window.addEventListener('offline', () => setSync('離線'));

  // 啟動
  applyUI();
  if (!cfg.apiUrl && !location.hash) location.hash = '#/params';
  // 舊版設定沒有 ok 旗標：有網址就先視為已連線（同步失敗時橫幅會提示）
  if (cfg.apiUrl && cfg.ok === undefined) { cfg.ok = true; saveCfg(); }
  render();
  syncAll();
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
