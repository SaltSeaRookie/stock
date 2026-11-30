/* 台股看盤 — 前端 */
(() => {
  'use strict';

  // 台股前十大權值股（依市值排序，可於「恢復預設」還原）
  const DEFAULT_WATCHLIST = ['2330', '2317', '2454', '2308', '2382', '3711', '2891', '2881', '2412', '2882'];
  const DEFAULT_NAMES = {
    2330: '台積電', 2317: '鴻海', 2454: '聯發科', 2308: '台達電', 2382: '廣達',
    3711: '日月光投控', 2891: '中信金', 2881: '富邦金', 2412: '中華電', 2882: '國泰金',
  };
  const LS_WATCH = 'twstock.watchlist';
  const LS_THEME = 'twstock.theme';
  const LS_SEL = 'twstock.selected';
  const LS_RANGE = 'twstock.range';
  const QUOTE_INTERVAL = 10000;
  const WATCH_TARGET_DAYS = 180;

  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];

  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 無痕模式等 */ } },
  };

  const state = {
    watchlist: store.get(LS_WATCH, null) || [...DEFAULT_WATCHLIST],
    quotes: {},
    prevPrice: {},
    selected: store.get(LS_SEL, null),
    range: store.get(LS_RANGE, '6mo'),
    sort: { key: null, asc: false },
    targets: {},             // days -> payload
    detailDays: 180,
    allDays: 90,
    allSort: { key: 'date', asc: false },
    names: { ...DEFAULT_NAMES },
  };
  if (!state.selected || !state.watchlist.includes(state.selected)) state.selected = state.watchlist[0] || '2330';

  // ------------------------------------------------------------ 工具
  const fmt = (n, d) => {
    if (n == null || !Number.isFinite(n)) return '—';
    const digits = d ?? (Math.abs(n) >= 1000 ? 0 : Math.abs(n) >= 100 ? 1 : 2);
    return n.toLocaleString('zh-TW', { minimumFractionDigits: digits, maximumFractionDigits: Math.max(digits, 2) });
  };
  const fmtPx = (n) => {
    if (n == null || !Number.isFinite(n)) return '—';
    return n.toLocaleString('zh-TW', { minimumFractionDigits: n < 10 ? 2 : n < 1000 ? 1 : 0, maximumFractionDigits: 2 });
  };
  const fmtInt = (n) => (n == null ? '—' : Math.round(n).toLocaleString('zh-TW'));
  const dir = (n) => (n > 0 ? 'up' : n < 0 ? 'down' : 'flat');
  const sign = (n) => (n > 0 ? '+' : '');
  const arrow = (n) => (n > 0 ? '▲' : n < 0 ? '▼' : '');
  const pct = (n) => (n == null ? '—' : `${sign(n)}${n.toFixed(2)}%`);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();

  async function api(path) {
    if (window.__snapshotApi) return window.__snapshotApi(path); // 靜態快照版
    const res = await fetch(path);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  let toastTimer;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
  }

  const BULL = /買進|強力買進|加碼|增持|優於|超越|outperform|buy|overweight/i;
  const BEAR = /賣出|減碼|減持|落後|劣於|underperform|sell|underweight/i;
  const ratingTag = (r) => {
    if (!r) return '<span class="muted">—</span>';
    const cls = BULL.test(r) ? 'bull' : BEAR.test(r) ? 'bear' : '';
    return `<span class="rating ${cls}">${esc(r)}</span>`;
  };
  const actionTag = (a) => {
    if (!a) return '—';
    if (/升/.test(a)) return `<span class="up">▲ ${esc(a)}</span>`;
    if (/降/.test(a)) return `<span class="down">▼ ${esc(a)}</span>`;
    return esc(a);
  };
  const nameOf = (code) => state.quotes[code]?.name || state.names[code] || '';

  // ------------------------------------------------------------ 主題
  let chart; let candle; let volume; let ma5; let ma20; let ma60; let targetLine; let lastCandles = null;
  // 主題模式：light 白天 / dark 夜晚 / auto 跟隨系統
  const mql = window.matchMedia?.('(prefers-color-scheme: light)');
  let themeMode = store.get(LS_THEME, 'auto');
  if (!['light', 'dark', 'auto'].includes(themeMode)) themeMode = 'auto';
  function applyTheme(mode) {
    themeMode = mode;
    store.set(LS_THEME, mode);
    const theme = mode === 'auto' ? (mql?.matches ? 'light' : 'dark') : mode;
    document.documentElement.dataset.theme = theme;
    $$('#themeSeg button').forEach((b) => {
      const on = b.dataset.theme === mode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    if (chart) styleChart();
  }
  $('#themeSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-theme]');
    if (b) applyTheme(b.dataset.theme);
  });
  mql?.addEventListener?.('change', () => { if (themeMode === 'auto') applyTheme('auto'); });
  applyTheme(themeMode);

  // ------------------------------------------------------------ 大盤指數
  async function loadIndices() {
    try {
      const { indices } = await api('/api/indices');
      $('#indices').innerHTML = indices.map((i) => `
        <div class="idx"><span class="n">${esc(i.name)}</span>
          <span class="p ${dir(i.change)}">${fmt(i.price, 2)}</span>
          <span class="c ${dir(i.change)}">${arrow(i.change)} ${fmt(Math.abs(i.change), 2)} (${pct(i.changePct)})</span>
        </div>`).join('');
    } catch { /* 指數失敗不影響主畫面 */ }
  }

  // ------------------------------------------------------------ 法人目標價資料
  const targetLoads = {};
  function loadTargets(days) {
    if (state.targets[days]) return Promise.resolve(state.targets[days]);
    if (!targetLoads[days]) {
      targetLoads[days] = api(`/api/targets?days=${days}`)
        .then((d) => {
          state.targets[days] = d;
          for (const r of d.rows) if (r.name && !state.names[r.code]) state.names[r.code] = r.name;
          return d;
        })
        .finally(() => { delete targetLoads[days]; });
    }
    return targetLoads[days];
  }
  function latestTarget(code) {
    const d = state.targets[WATCH_TARGET_DAYS];
    if (!d) return null;
    return d.rows.find((r) => r.code === code && r.newTarget != null) || null;
  }

  // ------------------------------------------------------------ 自選股
  function saveWatchlist() { store.set(LS_WATCH, state.watchlist); }

  function addStock(code, name) {
    code = String(code).toUpperCase().trim();
    if (!/^[0-9A-Z]{4,6}$/.test(code)) { toast('股票代號格式錯誤'); return; }
    if (name) state.names[code] = name;
    if (state.watchlist.includes(code)) {
      toast(`${name || code} 已在自選股中`);
    } else {
      state.watchlist.push(code);
      saveWatchlist();
      toast(`已加入 ${code} ${name || ''}`);
    }
    selectStock(code);
    refreshQuotes();
    renderAllTargets();
  }

  function removeStock(code) {
    state.watchlist = state.watchlist.filter((c) => c !== code);
    saveWatchlist();
    if (state.selected === code) selectStock(state.watchlist[0] || '2330');
    renderWatchlist();
    renderAllTargets();
  }

  // 按兩下確認（不使用 confirm()，以便在嵌入式頁面中也能運作）
  let resetArmed = null;
  $('#resetBtn').addEventListener('click', () => {
    const btn = $('#resetBtn');
    if (!resetArmed) {
      btn.textContent = '再按一次確認';
      resetArmed = setTimeout(() => { btn.textContent = '恢復預設'; resetArmed = null; }, 3000);
      return;
    }
    clearTimeout(resetArmed); resetArmed = null;
    btn.textContent = '恢復預設';
    toast('已恢復為台股前十大權值股');
    state.watchlist = [...DEFAULT_WATCHLIST];
    saveWatchlist();
    selectStock(state.watchlist[0]);
    refreshQuotes();
  });

  function sortedWatchlist() {
    const { key, asc } = state.sort;
    if (!key) return state.watchlist;
    const val = (c) => {
      const q = state.quotes[c] || {};
      if (key === 'code') return c;
      if (key === 'target') return latestTarget(c)?.newTarget ?? null;
      if (key === 'upside') {
        const t = latestTarget(c)?.newTarget;
        return t && q.price ? (t / q.price - 1) : null;
      }
      return q[key] ?? null;
    };
    return [...state.watchlist].sort((a, b) => {
      const va = val(a); const vb = val(b);
      if (va == null) return 1;
      if (vb == null) return -1;
      const r = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
      return asc ? r : -r;
    });
  }

  function renderWatchlist() {
    $('#wlCount').textContent = `${state.watchlist.length} 檔`;
    const rows = sortedWatchlist().map((code) => {
      const q = state.quotes[code] || {};
      const t = latestTarget(code);
      const upside = t?.newTarget && q.price ? (t.newTarget / q.price - 1) * 100 : null;
      const d = dir(q.change);
      const limitCls = q.limitUp && q.price >= q.limitUp ? 'limit-up' : q.limitDown && q.price <= q.limitDown ? 'limit-down' : '';
      return `<tr data-code="${esc(code)}" class="${code === state.selected ? 'selected' : ''} ${limitCls}">
        <td class="stock"><span class="nm">${esc(nameOf(code) || code)}</span><span class="cd">${esc(code)}</span></td>
        <td class="num px ${d}" data-px>${fmtPx(q.price)}</td>
        <td class="num ${d}">${q.change == null ? '—' : `${arrow(q.change)} ${fmtPx(Math.abs(q.change))}`}</td>
        <td class="num"><span class="chg-pill ${d}">${pct(q.changePct)}</span></td>
        <td class="num hide-sm">${fmtInt(q.volume)}</td>
        <td class="num" title="${t ? esc(`${t.date} ${t.broker}`) : ''}">${t ? fmtPx(t.newTarget) : '—'}</td>
        <td class="num hide-sm ${dir(upside)}">${upside == null ? '—' : pct(upside)}</td>
        <td><button class="del-btn" data-del="${esc(code)}" title="移除">×</button></td>
      </tr>`;
    });
    $('#quoteBody').innerHTML = rows.join('') ||
      '<tr class="empty-row"><td colspan="8">尚無自選股，請由上方搜尋列加入</td></tr>';

    // 價格變動閃爍
    for (const code of state.watchlist) {
      const q = state.quotes[code];
      const prev = state.prevPrice[code];
      if (q?.price != null && prev != null && q.price !== prev) {
        const cell = $(`#quoteBody tr[data-code="${code}"] [data-px]`);
        cell?.classList.add(q.price > prev ? 'flash-up' : 'flash-down');
      }
      if (q?.price != null) state.prevPrice[code] = q.price;
    }
    $$('#quoteTable th[data-sort]').forEach((th) => {
      th.classList.toggle('sorted', th.dataset.sort === state.sort.key);
      th.classList.toggle('asc', th.dataset.sort === state.sort.key && state.sort.asc);
    });
  }

  $('#quoteBody').addEventListener('click', (e) => {
    const del = e.target.closest('[data-del]');
    if (del) { e.stopPropagation(); removeStock(del.dataset.del); return; }
    const tr = e.target.closest('tr[data-code]');
    if (tr) selectStock(tr.dataset.code);
  });
  $$('#quoteTable th[data-sort]').forEach((th) => th.addEventListener('click', () => {
    const k = th.dataset.sort;
    if (state.sort.key === k) {
      if (!state.sort.asc) state.sort.asc = true; else state.sort = { key: null, asc: false };
    } else state.sort = { key: k, asc: k === 'code' };
    renderWatchlist();
  }));

  let quoteBusy = false;
  async function refreshQuotes() {
    if (quoteBusy) return;
    const codes = [...new Set([...state.watchlist, state.selected])].filter(Boolean);
    if (!codes.length) { renderWatchlist(); return; }
    quoteBusy = true;
    try {
      const { quotes, updatedAt } = await api(`/api/quotes?codes=${codes.join(',')}`);
      Object.assign(state.quotes, quotes);
      const src = [...new Set(Object.values(quotes).map((q) => q.source))].join('/');
      $('#status').textContent = `更新 ${new Date(updatedAt).toLocaleTimeString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' })}${src ? `．${src}` : ''}`;
      renderWatchlist();
      renderDetailHead();
      if (detailPxMissing && state.quotes[state.selected]?.price != null) renderDetailTargets();
    } catch (e) {
      $('#status').textContent = `報價更新失敗：${e.message}`;
    } finally {
      quoteBusy = false;
    }
  }

  // ------------------------------------------------------------ 搜尋
  const input = $('#searchInput');
  const results = $('#searchResults');
  let searchItems = [];
  let searchIdx = -1;
  let searchTimer;

  function renderSearch() {
    if (!searchItems.length) { results.hidden = true; return; }
    results.innerHTML = searchItems.map((s, i) => `
      <li data-i="${i}" class="${i === searchIdx ? 'active' : ''}">
        <span><b>${esc(s.code)}</b> ${esc(s.name)}</span>
        <span class="m">${s.market === 'otc' ? '上櫃' : s.market === 'tse' ? '上市' : ''}${state.watchlist.includes(s.code) ? '．已加入' : ''}</span>
      </li>`).join('');
    results.hidden = false;
  }
  input.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const q = input.value.trim();
    if (!q) { searchItems = []; renderSearch(); return; }
    searchTimer = setTimeout(async () => {
      try {
        const { results: r } = await api(`/api/search?q=${encodeURIComponent(q)}`);
        searchItems = r;
        if (!r.length && /^[0-9A-Z]{4,6}$/i.test(q)) searchItems = [{ code: q.toUpperCase(), name: '（直接加入代號）', market: '' }];
        searchIdx = searchItems.length ? 0 : -1;
        renderSearch();
      } catch { /* ignore */ }
    }, 180);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { searchIdx = Math.min(searchIdx + 1, searchItems.length - 1); renderSearch(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { searchIdx = Math.max(searchIdx - 1, 0); renderSearch(); e.preventDefault(); }
    else if (e.key === 'Enter') {
      const it = searchItems[searchIdx];
      if (it) pickSearch(it);
      else if (/^[0-9A-Z]{4,6}$/i.test(input.value.trim())) pickSearch({ code: input.value.trim() });
    } else if (e.key === 'Escape') { results.hidden = true; }
  });
  results.addEventListener('mousedown', (e) => {
    const li = e.target.closest('li[data-i]');
    if (li) { e.preventDefault(); pickSearch(searchItems[Number(li.dataset.i)]); }
  });
  input.addEventListener('blur', () => setTimeout(() => { results.hidden = true; }, 120));
  input.addEventListener('focus', () => { if (searchItems.length) results.hidden = false; });
  function pickSearch(it) {
    const name = it.name && !it.name.startsWith('（') ? it.name : '';
    addStock(it.code, name);
    input.value = '';
    searchItems = [];
    results.hidden = true;
    switchTab('board');
  }

  // ------------------------------------------------------------ 個股明細
  function selectStock(code) {
    state.selected = code;
    store.set(LS_SEL, code);
    $$('#quoteBody tr').forEach((tr) => tr.classList.toggle('selected', tr.dataset.code === code));
    renderDetailHead();
    loadChart();
    renderDetailTargets();
    if (!state.quotes[code]) refreshQuotes();
  }

  function renderDetailHead() {
    const code = state.selected;
    const q = state.quotes[code] || {};
    $('#dName').textContent = nameOf(code) || code;
    $('#dCode').textContent = code;
    $('#dMarket').textContent = q.market === 'otc' ? '上櫃' : q.market === 'tse' ? '上市' : '';
    const d = dir(q.change);
    $('#dPrice').textContent = fmtPx(q.price);
    $('#dPrice').className = `big ${d}`;
    $('#dChange').innerHTML = q.change == null ? '' :
      `<span class="${d}">${arrow(q.change)} ${fmtPx(Math.abs(q.change))}</span> <span class="chg-pill ${d}">${pct(q.changePct)}</span>`;
    const cell = (k, v, cls = '') => `<div><dt>${k}</dt><dd class="${cls}">${v}</dd></div>`;
    $('#dStats').innerHTML = [
      cell('開盤', fmtPx(q.open), dir(q.open - q.prevClose)),
      cell('最高', fmtPx(q.high), dir(q.high - q.prevClose)),
      cell('最低', fmtPx(q.low), dir(q.low - q.prevClose)),
      cell('昨收', fmtPx(q.prevClose)),
      cell('成交量', `${fmtInt(q.volume)} 張`),
      cell('漲停', fmtPx(q.limitUp), 'up'),
      cell('跌停', fmtPx(q.limitDown), 'down'),
      cell('時間', q.time ? new Date(q.time).toLocaleTimeString('zh-TW', { hour12: false, hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Taipei' }) : '—'),
    ].join('');
    document.title = q.price != null ? `${fmtPx(q.price)} ${nameOf(code)} — 台股看盤` : '台股看盤';
  }

  // ------------------------------------------------------------ K 線圖
  const TZ = 8 * 3600; // 以台北時間顯示

  function styleChart() {
    chart.applyOptions({
      layout: { background: { color: css('--panel') }, textColor: css('--muted'), fontFamily: getComputedStyle(document.body).fontFamily },
      grid: { vertLines: { color: css('--border') }, horzLines: { color: css('--border') } },
      rightPriceScale: { borderColor: css('--border') },
      timeScale: { borderColor: css('--border') },
    });
    const up = css('--up'); const down = css('--down');
    candle.applyOptions({ upColor: up, downColor: down, borderUpColor: up, borderDownColor: down, wickUpColor: up, wickDownColor: down });
    ma5.applyOptions({ color: css('--ma5') });
    ma20.applyOptions({ color: css('--ma20') });
    ma60.applyOptions({ color: css('--ma60') });
    if (lastCandles) setVolume(lastCandles);
    if (targetLine) targetLine.applyOptions({ color: css('--tgt') });
  }

  function initChart() {
    const el = $('#chart');
    chart = LightweightCharts.createChart(el, {
      autoSize: true,
      localization: { locale: 'zh-TW', dateFormat: 'yyyy/MM/dd' },
      crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
      timeScale: { rightOffset: 3, timeVisible: false },
    });
    candle = chart.addCandlestickSeries({
      priceLineVisible: true,
      // 讓縱軸範圍包含法人目標價，目標價線才看得到
      autoscaleInfoProvider: (base) => {
        const r = base();
        const t = targetLine?.options().price;
        if (!r || !r.priceRange || !t) return r;
        return { ...r, priceRange: { minValue: Math.min(r.priceRange.minValue, t), maxValue: Math.max(r.priceRange.maxValue, t) } };
      },
    });
    candle.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: 0.25 } });
    volume = chart.addHistogramSeries({ priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
    chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
    const lineOpts = { lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
    ma5 = chart.addLineSeries(lineOpts);
    ma20 = chart.addLineSeries(lineOpts);
    ma60 = chart.addLineSeries(lineOpts);
    styleChart();
  }

  function setVolume(candles) {
    const upC = css('--up'); const downC = css('--down');
    volume.setData(candles.map((c, i) => ({
      time: c.time,
      value: c.volume,
      color: (c.close >= (i ? candles[i - 1].close : c.open) ? upC : downC) + '80',
    })));
  }
  function maData(candles, n) {
    const out = [];
    let sum = 0;
    candles.forEach((c, i) => {
      sum += c.close;
      if (i >= n) sum -= candles[i - n].close;
      if (i >= n - 1) out.push({ time: c.time, value: +(sum / n).toFixed(2) });
    });
    return out;
  }

  let chartSeq = 0;
  async function loadChart() {
    const code = state.selected;
    const seq = ++chartSeq;
    $$('#rangeSeg button').forEach((b) => b.classList.toggle('active', b.dataset.range === state.range));
    const el = $('#chart');
    $('.empty', el)?.remove();
    try {
      const data = await api(`/api/chart?code=${code}&range=${state.range}`);
      if (seq !== chartSeq) return;
      const candles = data.candles.map((c) => ({ ...c, time: c.time + TZ }));
      lastCandles = candles;
      chart.applyOptions({ timeScale: { timeVisible: data.intraday, secondsVisible: false } });
      candle.setData(candles);
      setVolume(candles);
      const showMa = !data.intraday;
      ma5.setData(showMa ? maData(candles, 5) : []);
      ma20.setData(showMa ? maData(candles, 20) : []);
      ma60.setData(showMa ? maData(candles, 60) : []);
      chart.timeScale().fitContent();
      updateTargetLine();
      if (!candles.length) throw new Error('查無 K 線資料');
    } catch (e) {
      if (seq !== chartSeq) return;
      candle.setData([]); volume.setData([]); ma5.setData([]); ma20.setData([]); ma60.setData([]);
      const div = document.createElement('div');
      div.className = 'empty';
      div.textContent = `K 線載入失敗：${e.message}`;
      el.appendChild(div);
    }
  }

  function updateTargetLine() {
    if (targetLine) { candle.removePriceLine(targetLine); targetLine = null; }
    const t = latestTarget(state.selected);
    if (t?.newTarget) {
      targetLine = candle.createPriceLine({
        price: t.newTarget, color: css('--tgt'), lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed,
        axisLabelVisible: true, title: '目標價',
      });
    }
  }

  $('#rangeSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-range]');
    if (!b) return;
    state.range = b.dataset.range;
    store.set(LS_RANGE, state.range);
    loadChart();
  });

  // ------------------------------------------------------------ 個股法人目標價
  let detailPxMissing = false;
  async function renderDetailTargets() {
    const code = state.selected;
    const days = state.detailDays;
    $$('#tgtDaysSeg button').forEach((b) => b.classList.toggle('active', Number(b.dataset.days) === days));
    const body = $('#tgtBody');
    if (!state.targets[days]) {
      body.innerHTML = '<tr class="empty-row"><td colspan="9">法人目標價載入中…</td></tr>';
      $('#tgtSummary').innerHTML = '';
    }
    let data;
    try { data = await loadTargets(days); } catch (e) {
      body.innerHTML = `<tr class="empty-row"><td colspan="9">法人目標價載入失敗：${esc(e.message)}</td></tr>`;
      return;
    }
    if (code !== state.selected || days !== state.detailDays) return;
    const rows = data.rows.filter((r) => r.code === code);
    const px = state.quotes[code]?.price;
    detailPxMissing = px == null;
    const tg = rows.map((r) => r.newTarget).filter((x) => x != null);
    const latest = rows.find((r) => r.newTarget != null);
    const card = (k, v, s = '') => `<div class="tgt-card"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${s}</div></div>`;
    const up = (t) => (t && px ? (t / px - 1) * 100 : null);
    const upHtml = (t) => { const u = up(t); return u == null ? '' : `<span class="${dir(u)}">距現價 ${pct(u)}</span>`; };
    if (tg.length) {
      const avg = tg.reduce((a, b) => a + b, 0) / tg.length;
      $('#tgtSummary').innerHTML = [
        card('最新目標價', fmtPx(latest.newTarget), `${esc(latest.date)}．${upHtml(latest.newTarget)}`),
        card('平均目標價', fmtPx(avg), upHtml(avg)),
        card('最高目標價', fmtPx(Math.max(...tg)), upHtml(Math.max(...tg))),
        card('最低目標價', fmtPx(Math.min(...tg)), upHtml(Math.min(...tg))),
        card('評等筆數', `${rows.length} 筆`, `近 ${days} 天`),
      ].join('');
    } else {
      $('#tgtSummary').innerHTML = '';
    }
    body.innerHTML = rows.map((r) => `<tr>
        <td>${esc(r.date)}</td>
        <td title="${esc(r.brokerRaw)}">${esc(r.broker)}</td>
        <td>${ratingTag(r.oldRating)}</td>
        <td>${actionTag(r.action)}</td>
        <td>${ratingTag(r.newRating)}</td>
        <td class="num">${fmtPx(r.oldTarget)}</td>
        <td class="num"><b>${fmtPx(r.newTarget)}</b></td>
        <td class="num">${fmtPx(r.price)}</td>
        <td class="num ${dir(up(r.newTarget))}">${pct(up(r.newTarget))}</td>
      </tr>`).join('') ||
      `<tr class="empty-row"><td colspan="9">近 ${days} 天無 ${esc(nameOf(code) || code)} 的法人目標價資料</td></tr>`;
  }
  $('#tgtDaysSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-days]');
    if (!b) return;
    state.detailDays = Number(b.dataset.days);
    renderDetailTargets();
  });

  // ------------------------------------------------------------ 法人目標價總表
  async function renderAllTargets() {
    if ($('#view-targets').hidden) return;
    const days = state.allDays;
    $$('#allDaysSeg button').forEach((b) => b.classList.toggle('active', Number(b.dataset.days) === days));
    const body = $('#allBody');
    if (!state.targets[days]) body.innerHTML = '<tr class="empty-row"><td colspan="11">法人目標價載入中…（首次載入約需數秒）</td></tr>';
    let data;
    try { data = await loadTargets(days); } catch (e) {
      body.innerHTML = `<tr class="empty-row"><td colspan="11">載入失敗：${esc(e.message)}</td></tr>`;
      return;
    }
    if (days !== state.allDays) return;

    // 評等選單
    const sel = $('#tgtRating');
    const cur = sel.value;
    const ratings = [...new Set(data.rows.map((r) => r.newRating).filter(Boolean))].sort();
    sel.innerHTML = '<option value="">全部評等</option>' + ratings.map((r) => `<option ${r === cur ? 'selected' : ''}>${esc(r)}</option>`).join('');

    const f = $('#tgtFilter').value.trim().toUpperCase();
    const onlyWatch = $('#onlyWatch').checked;
    const rating = sel.value;
    let rows = data.rows.filter((r) =>
      (!f || r.code.includes(f) || r.name.toUpperCase().includes(f) || r.broker.toUpperCase().includes(f) || r.brokerRaw.toUpperCase().includes(f)) &&
      (!onlyWatch || state.watchlist.includes(r.code)) &&
      (!rating || r.newRating === rating));
    const { key, asc } = state.allSort;
    rows = [...rows].sort((a, b) => {
      const va = a[key]; const vb = b[key];
      if (va == null || va === '') return 1;
      if (vb == null || vb === '') return -1;
      const r = typeof va === 'string' ? va.localeCompare(vb, 'zh-TW') : va - vb;
      return asc ? r : -r;
    });
    $('#allCount').textContent = `${rows.length} 筆`;
    body.innerHTML = rows.map((r) => {
      const inWl = state.watchlist.includes(r.code);
      return `<tr>
        <td>${esc(r.date)}</td>
        <td class="stockcell" data-go="${esc(r.code)}"><span class="cd">${esc(r.code)}</span><span class="nm">${esc(r.name)}</span></td>
        <td title="${esc(r.brokerRaw)}">${esc(r.broker)}</td>
        <td>${ratingTag(r.oldRating)}</td>
        <td>${actionTag(r.action)}</td>
        <td>${ratingTag(r.newRating)}</td>
        <td class="num">${fmtPx(r.oldTarget)}</td>
        <td class="num"><b>${fmtPx(r.newTarget)}</b></td>
        <td class="num">${fmtPx(r.price)}</td>
        <td class="num ${dir(r.upside)}">${pct(r.upside)}</td>
        <td><button class="add-btn" data-add="${esc(r.code)}" data-name="${esc(r.name)}" ${inWl ? 'disabled' : ''}>${inWl ? '已加入' : '+ 自選'}</button></td>
      </tr>`;
    }).join('') || '<tr class="empty-row"><td colspan="11">沒有符合條件的資料</td></tr>';
    $('#allSource').textContent = `資料來源：${data.source}（${data.from} ~ ${data.to}），更新於 ${new Date(data.updatedAt).toLocaleString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' })}．「FactSet 綜合預估」為多家法人預估之共識值．潛在漲幅 = 新目標價 ÷ 現價 − 1`;
    $$('#allTable th[data-sort]').forEach((th) => {
      th.classList.toggle('sorted', th.dataset.sort === key);
      th.classList.toggle('asc', th.dataset.sort === key && asc);
    });
  }
  $('#allBody').addEventListener('click', (e) => {
    const add = e.target.closest('[data-add]');
    if (add) { addStock(add.dataset.add, add.dataset.name); switchTab('targets'); return; }
    const go = e.target.closest('[data-go]');
    if (go) {
      const code = go.dataset.go;
      if (!state.watchlist.includes(code)) { state.names[code] = state.names[code] || ''; }
      switchTab('board');
      selectStock(code);
    }
  });
  $$('#allTable th[data-sort]').forEach((th) => th.addEventListener('click', () => {
    const k = th.dataset.sort;
    state.allSort = state.allSort.key === k ? { key: k, asc: !state.allSort.asc } : { key: k, asc: ['code', 'broker'].includes(k) };
    renderAllTargets();
  }));
  $('#tgtFilter').addEventListener('input', () => renderAllTargets());
  $('#tgtRating').addEventListener('change', () => renderAllTargets());
  $('#onlyWatch').addEventListener('change', () => renderAllTargets());
  $('#allDaysSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-days]');
    if (!b) return;
    state.allDays = Number(b.dataset.days);
    renderAllTargets();
  });

  // ------------------------------------------------------------ 分頁
  function switchTab(tab) {
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
    $('#view-board').hidden = tab !== 'board';
    $('#view-targets').hidden = tab !== 'targets';
    if (tab === 'targets') renderAllTargets();
  }
  $$('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

  // ------------------------------------------------------------ 啟動
  initChart();
  renderWatchlist();
  selectStock(state.selected);
  refreshQuotes();
  loadIndices();
  loadTargets(WATCH_TARGET_DAYS).then(() => { renderWatchlist(); updateTargetLine(); }).catch(() => {});

  setInterval(() => {
    if (!$('#autoRefresh').checked || document.hidden) return;
    refreshQuotes();
    loadIndices();
  }, QUOTE_INTERVAL);
  setInterval(() => {
    if (!$('#autoRefresh').checked || document.hidden) return;
    if (state.range === '1d' || state.range === '5d') loadChart();
  }, 60000);
})();
