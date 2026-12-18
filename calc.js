/* 工時薪資計算（純函式，前端與測試共用）
 * 倍數一律用分數 n/d 儲存，避免 1.33 / 1.66 這種近似值造成少算。
 */
(function (root) {
  'use strict';

  // 預設參數（依勞基法第 24、39 條；使用者可在「參數」頁修改）
  // to = 到第幾小時為止（null = 以上全部）
  const DEFAULT_TIERS = {
    normal: [ // 一般平日
      { to: 8, n: 1, d: 1 },
      { to: 10, n: 4, d: 3 },
      { to: null, n: 5, d: 3 }
    ],
    overtime: [ // 加班日（休息日）
      { to: 2, n: 4, d: 3 },
      { to: 8, n: 5, d: 3 },
      { to: null, n: 8, d: 3 }
    ],
    holiday: [ // 國定假日
      { to: 8, n: 2, d: 1 },
      { to: 10, n: 4, d: 3 },
      { to: null, n: 5, d: 3 }
    ]
  };

  const TYPE_NAMES = { normal: '一般平日', overtime: '加班日', holiday: '國定假日' };

  function cloneTiers(t) { return JSON.parse(JSON.stringify(t || DEFAULT_TIERS)); }

  // 計算當日總薪資。回傳 { error } 或 { pay, type, parts:[{from,to,hours,n,d,amount}] }
  function dailyPay(hours, rate, isOvertime, isHoliday, tiersAll) {
    if (isOvertime && isHoliday) return { error: '錯誤' };
    const type = isOvertime ? 'overtime' : (isHoliday ? 'holiday' : 'normal');
    const tiers = (tiersAll && tiersAll[type]) || DEFAULT_TIERS[type];
    hours = Number(hours) || 0;
    rate = Number(rate) || 0;
    let prev = 0, total = 0;
    const parts = [];
    for (const t of tiers) {
      const upper = (t.to === null || t.to === undefined || t.to === '') ? Infinity : Number(t.to);
      const h = Math.min(hours, upper) - prev;
      if (h > 0) {
        const amount = h * rate * t.n / t.d;
        total += amount;
        parts.push({ from: prev, to: Math.min(hours, upper), hours: round6(h), n: t.n, d: t.d, amount: amount });
      }
      prev = upper;
      if (hours <= upper) break;
    }
    return { pay: roundHalfUp(total), type: type, parts: parts };
  }

  function round6(x) { return Math.round(x * 1e6) / 1e6; }
  // 四捨五入至整數（先去掉浮點誤差，例如 1234.4999999 → 1234.5 → 1235）
  function roundHalfUp(x) { return Math.round(round6(x)); }

  // 分數字串 "4/3"、"2"、"1.5" → {n,d}；無效回傳 null
  function parseFraction(s) {
    s = String(s || '').trim().replace(/\s/g, '').replace('／', '/');
    let m = s.match(/^(\d+)\/(\d+)$/);
    if (m) { const n = +m[1], d = +m[2]; return d > 0 ? { n: n, d: d } : null; }
    m = s.match(/^(\d+)(?:\.(\d+))?$/);
    if (m) {
      const dec = m[2] || '';
      const d = Math.pow(10, dec.length);
      return { n: Number(m[1] + dec), d: d };
    }
    return null;
  }
  function fractionText(n, d) { return d === 1 ? String(n) : n + '/' + d; }

  // 驗證某類型的分段設定，回傳錯誤訊息或 ''
  function validateTiers(tiers) {
    if (!Array.isArray(tiers) || !tiers.length) return '至少要有一段';
    let prev = 0;
    for (let i = 0; i < tiers.length; i++) {
      const t = tiers[i];
      const last = i === tiers.length - 1;
      if (!(t.d > 0) || !(t.n >= 0)) return '第 ' + (i + 1) + ' 段倍數不正確';
      if (last) { if (t.to !== null) return '最後一段必須是「以上」'; }
      else {
        if (!(Number(t.to) > prev)) return '第 ' + (i + 1) + ' 段的時數必須大於上一段';
        prev = Number(t.to);
      }
    }
    return '';
  }

  // 月份工具
  function ymIndex(ym) { const p = ym.split('-'); return Number(p[0]) * 12 + Number(p[1]) - 1; }
  function isLocked(ym, todayYm, lockMonths) {
    const k = Number(lockMonths);
    if (!(k > 0)) return false;
    return ymIndex(ym) <= ymIndex(todayYm) - k;
  }

  // 月報表計算
  function monthCalc(workPay, allowance, insurance, actual) {
    const receivable = workPay + allowance - insurance;
    const act = (actual === null || actual === undefined || actual === '') ? receivable : Number(actual);
    return { receivable: receivable, actual: act, diff: act - receivable };
  }

  const api = {
    DEFAULT_TIERS: DEFAULT_TIERS, TYPE_NAMES: TYPE_NAMES, cloneTiers: cloneTiers,
    dailyPay: dailyPay, roundHalfUp: roundHalfUp, parseFraction: parseFraction,
    fractionText: fractionText, validateTiers: validateTiers,
    ymIndex: ymIndex, isLocked: isLocked, monthCalc: monthCalc
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Calc = api;
})(this);
