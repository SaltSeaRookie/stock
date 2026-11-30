// 台股看盤 — 後端 (Node.js >= 18，無第三方套件)
// 負責代理外部資料來源（避免瀏覽器 CORS 限制）並整理成前端好用的 JSON。
//   GET /api/quotes?codes=2330,2317     即時報價（TWSE 基本市況 → 失敗時改用 Yahoo）
//   GET /api/chart?code=2330&range=6mo  K 線資料（Yahoo Finance）
//   GET /api/indices                    加權指數、櫃買指數
//   GET /api/targets?days=90            法人目標價（鉅亨網 ratediff，已轉中文）
//   GET /api/search?q=台積              股票代號/名稱搜尋（上市 + 上櫃名單）

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// ---------------------------------------------------------------- 小工具
const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  const v = await fn();
  cache.set(key, { t: Date.now(), v });
  return v;
}

async function fetchText(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeout || 15000);
  try {
    const res = await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-TW,zh;q=0.9', ...(opts.headers || {}) },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, opts) {
  const t = await fetchText(url, opts);
  return JSON.parse(t);
}

const num = (v) => {
  if (v === null || v === undefined) return null;
  const n = parseFloat(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
};

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try { out[idx] = await fn(items[idx], idx); } catch (e) { out[idx] = null; }
    }
  });
  await Promise.all(workers);
  return out;
}

const decodeEntities = (s) => s
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const stripTags = (s) => decodeEntities(String(s).replace(/<[^>]+>/g, '')).trim();

// ---------------------------------------------------------------- 股票名單（中文名稱）
// market: 'tse' 上市, 'otc' 上櫃
async function loadStockList() {
  return cached('stocklist', 12 * 3600e3, async () => {
    const list = new Map();
    // 上市：TWSE 每日收盤行情（回傳 CSV）
    try {
      const csv = await fetchText('https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY_ALL?response=json');
      if (csv.trim().startsWith('{')) {
        const j = JSON.parse(csv);
        for (const r of j.data || []) list.set(r[0].trim(), { code: r[0].trim(), name: r[1].trim(), market: 'tse' });
      } else {
        for (const line of csv.split(/\r?\n/).slice(1)) {
          const cells = line.match(/"([^"]*)"/g);
          if (!cells || cells.length < 3) continue;
          const code = cells[1].replace(/"/g, '').trim();
          const name = cells[2].replace(/"/g, '').trim();
          if (code) list.set(code, { code, name, market: 'tse' });
        }
      }
    } catch (e) { console.warn('[stocklist] TWSE 名單取得失敗:', e.message); }
    // 上櫃：TPEx OpenAPI
    try {
      const arr = await fetchJson('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes');
      for (const r of arr) {
        const code = (r.SecuritiesCompanyCode || '').trim();
        const name = (r.CompanyName || '').trim();
        if (code && !list.has(code)) list.set(code, { code, name, market: 'otc' });
      }
    } catch (e) { console.warn('[stocklist] TPEx 名單取得失敗:', e.message); }
    return list;
  });
}

// 記錄每檔股票實際在哪個市場（Yahoo 後綴 .TW / .TWO）與中文名稱
const marketHint = new Map();
const nameCache = new Map();

async function marketOf(code) {
  if (marketHint.has(code)) return marketHint.get(code);
  const list = await loadStockList().catch(() => new Map());
  return list.get(code)?.market || null;
}

// ---------------------------------------------------------------- 報價：TWSE 基本市況
async function quotesFromTwse(codes) {
  const exch = [];
  for (const c of codes) {
    const m = await marketOf(c);
    if (m === 'tse' || !m) exch.push(`tse_${c}.tw`);
    if (m === 'otc' || !m) exch.push(`otc_${c}.tw`);
  }
  const url = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent(exch.join('|'))}&json=1&delay=0&_=${Date.now()}`;
  const text = await fetchText(url, { headers: { Referer: 'https://mis.twse.com.tw/stock/index.jsp' }, timeout: 8000 });
  if (!text.trim().startsWith('{')) throw new Error('TWSE 回傳非 JSON');
  const j = JSON.parse(text);
  const out = {};
  for (const r of j.msgArray || []) {
    const code = r.c;
    if (!code) continue;
    const prev = num(r.y);
    // z 為最近成交價；盤中無成交時為 '-'，以最佳買價或昨收代替
    let price = num(r.z);
    if (price === null) price = num((r.b || '').split('_')[0]) ?? num((r.a || '').split('_')[0]) ?? prev;
    marketHint.set(code, r.ex === 'otc' ? 'otc' : 'tse');
    if (r.n) nameCache.set(code, r.n);
    out[code] = {
      code,
      name: r.n,
      market: r.ex,
      price,
      prevClose: prev,
      open: num(r.o),
      high: num(r.h),
      low: num(r.l),
      volume: num(r.v), // 張
      limitUp: num(r.u),
      limitDown: num(r.w),
      time: r.tlong ? Number(r.tlong) : null,
      source: 'TWSE',
    };
  }
  return out;
}

// ---------------------------------------------------------------- 報價 / K 線：Yahoo Finance
async function yahooChart(code, range, interval) {
  const tries = [];
  const m = await marketOf(code);
  if (/^\^/.test(code)) tries.push(code);
  else if (m === 'otc') tries.push(`${code}.TWO`, `${code}.TW`);
  else tries.push(`${code}.TW`, `${code}.TWO`);
  let lastErr;
  for (const sym of tries) {
    try {
      const j = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${interval}&includePrePost=false`);
      const r = j?.chart?.result?.[0];
      if (!r || !r.timestamp) throw new Error('無資料');
      if (!/^\^/.test(code)) marketHint.set(code, sym.endsWith('.TWO') ? 'otc' : 'tse');
      return r;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('查無資料');
}

async function quoteFromYahoo(code) {
  const r = await yahooChart(code, '1d', '5m');
  const meta = r.meta;
  const q = r.indicators?.quote?.[0] || {};
  const highs = (q.high || []).filter((x) => x != null);
  const lows = (q.low || []).filter((x) => x != null);
  const opens = (q.open || []).filter((x) => x != null);
  const vols = (q.volume || []).filter((x) => x != null);
  const list = await loadStockList().catch(() => new Map());
  return {
    code,
    name: list.get(code)?.name || nameCache.get(code) || meta.shortName || code,
    market: meta.exchangeName === 'TWO' ? 'otc' : 'tse',
    price: meta.regularMarketPrice,
    prevClose: meta.chartPreviousClose ?? meta.previousClose,
    open: opens[0] ?? null,
    high: meta.regularMarketDayHigh ?? (highs.length ? Math.max(...highs) : null),
    low: meta.regularMarketDayLow ?? (lows.length ? Math.min(...lows) : null),
    volume: meta.regularMarketVolume != null ? Math.round(meta.regularMarketVolume / 1000)
      : Math.round(vols.reduce((a, b) => a + b, 0) / 1000),
    time: meta.regularMarketTime ? meta.regularMarketTime * 1000 : null,
    source: 'Yahoo',
  };
}

let twseBlockedUntil = 0;
async function getQuotes(codes) {
  let out = {};
  if (Date.now() > twseBlockedUntil) {
    try {
      out = await quotesFromTwse(codes);
    } catch (e) {
      console.warn('[quotes] TWSE 失敗，改用 Yahoo:', e.message);
      twseBlockedUntil = Date.now() + 5 * 60e3; // 5 分鐘內不再嘗試
    }
  }
  const missing = codes.filter((c) => !out[c] || out[c].price == null);
  const fallback = await mapLimit(missing, 6, (c) => quoteFromYahoo(c));
  missing.forEach((c, i) => { if (fallback[i]) out[c] = fallback[i]; });
  for (const q of Object.values(out)) {
    if (q.price != null && q.prevClose) {
      q.change = +(q.price - q.prevClose).toFixed(2);
      q.changePct = +((q.change / q.prevClose) * 100).toFixed(2);
    }
  }
  return out;
}

// 大盤指數：先用 TWSE 基本市況（t00 加權、o00 櫃買），失敗時以 Yahoo 補加權指數
async function getIndices() {
  const finish = (o) => {
    o.change = +(o.price - o.prevClose).toFixed(2);
    o.changePct = +((o.change / o.prevClose) * 100).toFixed(2);
    return o;
  };
  try {
    const text = await fetchText(`https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent('tse_t00.tw|otc_o00.tw')}&json=1&delay=0&_=${Date.now()}`,
      { headers: { Referer: 'https://mis.twse.com.tw/stock/index.jsp' }, timeout: 8000 });
    const j = JSON.parse(text);
    const out = (j.msgArray || []).filter((r) => r.c).map((r) => finish({
      symbol: r.c,
      name: r.c === 't00' ? '加權指數' : '櫃買指數',
      price: num(r.z) ?? num(r.y),
      prevClose: num(r.y),
    })).filter((o) => o.price != null && o.prevClose);
    if (out.length) return out.sort((a) => (a.symbol === 't00' ? -1 : 1));
  } catch (e) { /* 改用 Yahoo */ }
  const r = await yahooChart('^TWII', '1d', '5m');
  return [finish({ symbol: '^TWII', name: '加權指數', price: r.meta.regularMarketPrice, prevClose: r.meta.chartPreviousClose ?? r.meta.previousClose })];
}

const RANGE_MAP = {
  '1d': ['1d', '5m'],
  '5d': ['5d', '15m'],
  '1mo': ['1mo', '1d'],
  '3mo': ['3mo', '1d'],
  '6mo': ['6mo', '1d'],
  '1y': ['1y', '1d'],
  '2y': ['2y', '1wk'],
  '5y': ['5y', '1wk'],
  'max': ['max', '1mo'],
};

async function getChart(code, rangeKey) {
  const [range, interval] = RANGE_MAP[rangeKey] || RANGE_MAP['6mo'];
  return cached(`chart:${code}:${rangeKey}`, interval.endsWith('m') ? 60e3 : 10 * 60e3, async () => {
    const r = await yahooChart(code, range, interval);
    const q = r.indicators.quote[0];
    const candles = [];
    r.timestamp.forEach((t, i) => {
      if (q.open[i] == null || q.close[i] == null) return;
      candles.push({ time: t, open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] || 0 });
    });
    return { code, range: rangeKey, interval, intraday: interval.endsWith('m'), candles };
  });
}

// ---------------------------------------------------------------- 法人目標價（鉅亨網）
const BROKER_ZH = [
  [/factset/i, 'FactSet 綜合預估'],
  [/goldman/i, '高盛'],
  [/morgan\s*stanley|^ms$|大摩/i, '摩根士丹利'],
  [/j\.?\s*p\.?\s*morgan|jpm|小摩/i, '摩根大通'],
  [/citi/i, '花旗'],
  [/clsa/i, '里昂'],
  [/hsbc/i, '滙豐'],
  [/merrill|bofa|bank of america|banc of america/i, '美銀'],
  [/nomura/i, '野村'],
  [/daiwa/i, '大和'],
  [/macquarie/i, '麥格理'],
  [/ubs/i, '瑞銀'],
  [/credit\s*suisse|csfb/i, '瑞信'],
  [/deutsche/i, '德意志'],
  [/barclays/i, '巴克萊'],
  [/jefferies/i, '傑富瑞'],
  [/mizuho/i, '瑞穗'],
  [/bernstein/i, '伯恩斯坦'],
  [/bnp/i, '法國巴黎'],
  [/sg\s*securities|societe/i, '法興'],
  [/kgi/i, '凱基'],
  [/yuanta/i, '元大'],
  [/mirae/i, '未來資產'],
  [/sinopac/i, '永豐'],
  [/fubon/i, '富邦'],
  [/cathay/i, '國泰'],
  [/capital/i, '群益'],
  [/masterlink/i, '元富'],
  [/cazenove/i, '嘉誠'],
  [/bear\s*stearns/i, '貝爾斯登'],
  [/abn/i, '荷銀'],
  [/smbc|nikko/i, '日興'],
  [/mitsubishi|mufg/i, '三菱日聯'],
  [/bofa|bank of america/i, '美銀'],
];

const RATING_ZH = [
  [/strong\s*buy|conviction\s*buy/i, '強力買進'],
  [/^buy$|^buy\b/i, '買進'],
  [/outperform|out-perform/i, '優於大盤'],
  [/overweight|over-weight/i, '加碼'],
  [/accumulate/i, '增持'],
  [/^add$/i, '加碼'],
  [/market\s*perform|in-line|inline|peer\s*perform|sector\s*perform/i, '與大盤同步'],
  [/equal[-\s]*weight/i, '中立'],
  [/neutral/i, '中立'],
  [/^hold$/i, '持有'],
  [/underperform|under-perform/i, '落後大盤'],
  [/underweight|under-weight/i, '減碼'],
  [/reduce/i, '減持'],
  [/strong\s*sell/i, '強力賣出'],
  [/^sell$/i, '賣出'],
  [/not\s*rated|^nr$/i, '未評等'],
];

const ACTION_ZH = [
  [/^(up|upgrade|升|↑|調升)/i, '調升'],
  [/^(down|downgrade|降|↓|調降)/i, '調降'],
  [/^(maintain|reiterate|維持|持平|-)/i, '維持'],
  [/^(initiat|new|首次)/i, '首次評等'],
];

function toZh(value, table) {
  const v = (value || '').trim();
  if (!v) return '';
  if (/[一-鿿]/.test(v)) return v; // 已是中文
  for (const [re, zh] of table) if (re.test(v)) return zh;
  return v;
}

function parseRateRows(html) {
  const rows = [];
  const re = /<tr>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = re.exec(html))) {
    const cells = [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((x) => stripTags(x[1]));
    if (cells.length < 9 || !/^\d{8}$/.test(cells[0])) continue;
    const [date, stock, broker, oldRating, action, newRating, oldTarget, newTarget, price] = cells;
    const mm = stock.match(/^([0-9A-Z]+)-(.*)$/);
    const code = mm ? mm[1] : stock;
    const name = mm ? mm[2] : '';
    const nt = num(newTarget);
    const px = num(price);
    rows.push({
      date: `${date.slice(0, 4)}/${date.slice(4, 6)}/${date.slice(6, 8)}`,
      code,
      name,
      broker: toZh(broker, BROKER_ZH),
      brokerRaw: broker,
      oldRating: toZh(oldRating, RATING_ZH),
      action: toZh(action, ACTION_ZH),
      newRating: toZh(newRating, RATING_ZH),
      oldTarget: num(oldTarget),
      newTarget: nt,
      price: px,
      upside: nt && px ? +(((nt - px) / px) * 100).toFixed(2) : null,
    });
  }
  return rows;
}

function hiddenFields(html) {
  const form = {};
  for (const m of html.matchAll(/<input[^>]*>/gi)) {
    const tag = m[0];
    const type = (tag.match(/type="([^"]*)"/i) || [])[1];
    if (type !== 'hidden' && type !== 'text') continue;
    const name = (tag.match(/name="([^"]*)"/i) || [])[1];
    if (!name || name in form) continue;
    form[name] = decodeEntities((tag.match(/value="([^"]*)"/i) || [])[1] || '');
  }
  return form;
}

const fmtDate = (d) => `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;

async function getTargets(days) {
  return cached(`targets:${days}`, 30 * 60e3, async () => {
    const URL_RD = 'https://www.cnyes.com/twstock/board/ratediff.aspx';
    const first = await fetchText(URL_RD, { timeout: 20000 });
    const base = hiddenFields(first);
    const end = new Date();
    const start = new Date(Date.now() - days * 86400e3);
    base['ctl00$ContentPlaceHolder1$tbDT01'] = fmtDate(start);
    base['ctl00$ContentPlaceHolder1$tbDT02'] = fmtDate(end);

    const PH = 'ctl00$ContentPlaceHolder1$PageHelpSc1$';
    const post = (extra) => fetchText(URL_RD, {
      method: 'POST',
      timeout: 20000,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: URL_RD },
      body: new URLSearchParams({ ...base, __EVENTTARGET: '', __EVENTARGUMENT: '', ...extra }).toString(),
    });

    // 以指定日期區間按「查詢」取得第 1 頁與總頁數
    const page1 = await post({ 'ctl00$ContentPlaceHolder1$Button1': '查詢' });
    const totalPages = Number((page1.match(/共\s*(\d+)\s*頁/) || [])[1] || 1);
    const pages = [page1];
    // 其餘頁面：模擬在第 p-1 頁按「下一頁」
    const rest = Array.from({ length: Math.min(totalPages, 60) - 1 }, (_, i) => i + 2);
    const more = await mapLimit(rest, 4, (p) => post({ [`${PH}hide_nowpage`]: String(p - 1), [`${PH}Button3`]: '下一頁' }));
    pages.push(...more.filter(Boolean));

    const seen = new Set();
    const rows = [];
    for (const html of pages) {
      for (const r of parseRateRows(html)) {
        const k = `${r.date}|${r.code}|${r.brokerRaw}|${r.newTarget}|${r.newRating}`;
        if (seen.has(k)) continue;
        seen.add(k);
        if (r.name && !nameCache.has(r.code)) nameCache.set(r.code, r.name);
        rows.push(r);
      }
    }
    rows.sort((a, b) => b.date.localeCompare(a.date) || a.code.localeCompare(b.code));
    return {
      updatedAt: Date.now(),
      from: fmtDate(start),
      to: fmtDate(end),
      totalPages,
      fetchedPages: pages.length,
      source: '鉅亨網 國外法人(QFII)個股評等統計',
      rows,
    };
  });
}

// ---------------------------------------------------------------- HTTP 伺服器
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const CODE_RE = /^[0-9A-Z]{4,6}$/;

async function handleApi(url, res) {
  const p = url.pathname;
  if (p === '/api/quotes') {
    const codes = (url.searchParams.get('codes') || '').toUpperCase().split(',').map((s) => s.trim()).filter((c) => CODE_RE.test(c)).slice(0, 60);
    if (!codes.length) return sendJson(res, 400, { error: '請提供股票代號' });
    const key = `quotes:${[...codes].sort().join(',')}`;
    const data = await cached(key, 5000, () => getQuotes(codes));
    return sendJson(res, 200, { updatedAt: Date.now(), quotes: data });
  }
  if (p === '/api/chart') {
    const code = (url.searchParams.get('code') || '').toUpperCase();
    if (!CODE_RE.test(code)) return sendJson(res, 400, { error: '股票代號格式錯誤' });
    return sendJson(res, 200, await getChart(code, url.searchParams.get('range') || '6mo'));
  }
  if (p === '/api/indices') {
    const data = await cached('indices', 10000, getIndices);
    return sendJson(res, 200, { indices: data });
  }
  if (p === '/api/targets') {
    const days = Math.max(7, Math.min(365, Number(url.searchParams.get('days')) || 90));
    const data = await getTargets(days);
    const code = (url.searchParams.get('code') || '').toUpperCase();
    if (code) return sendJson(res, 200, { ...data, rows: data.rows.filter((r) => r.code === code) });
    return sendJson(res, 200, data);
  }
  if (p === '/api/search') {
    const q = (url.searchParams.get('q') || '').trim().toUpperCase();
    if (!q) return sendJson(res, 200, { results: [] });
    const list = new Map(await loadStockList());
    for (const [code, name] of nameCache) if (!list.has(code)) list.set(code, { code, name, market: marketHint.get(code) || 'otc' });
    // 排序：代號/名稱完全相符 > 開頭相符 > 包含；同級以代號長度、代號排序
    const rank = (s) => {
      const n = s.name.toUpperCase();
      if (s.code === q || n === q) return 0;
      if (s.code.startsWith(q) || n.startsWith(q)) return 1;
      if (n.includes(q)) return 2;
      return -1;
    };
    const results = [...list.values()]
      .map((s) => ({ s, r: rank(s) }))
      .filter((x) => x.r >= 0)
      .sort((a, b) => a.r - b.r || a.s.code.length - b.s.code.length || a.s.code.localeCompare(b.s.code))
      .slice(0, 20)
      .map((x) => x.s);
    return sendJson(res, 200, { results });
  }
  return sendJson(res, 404, { error: 'Not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(url, res);
    let file = path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
    if (!file || file.endsWith('/') || file.endsWith('\\')) file = path.join(file, 'index.html');
    const full = path.join(PUBLIC_DIR, file);
    if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
    fs.readFile(full, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
      res.end(buf);
    });
  } catch (e) {
    console.error('[api]', url.pathname, e.message);
    sendJson(res, 502, { error: `資料來源暫時無法取得：${e.message}` });
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`台股看盤已啟動：http://localhost:${PORT}`));
  loadStockList().catch(() => {});
  getTargets(90).catch(() => {}); // 預先載入法人目標價（順便取得上櫃股中文名稱）
}

module.exports = { parseRateRows, toZh, RATING_ZH, BROKER_ZH };
