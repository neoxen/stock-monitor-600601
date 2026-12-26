// GitHub Pages 静态模式的数据层：浏览器直接请求公开行情接口（已实测支持跨域）
// 与本地服务端返回相同的 snapshot 结构，页面渲染逻辑完全复用

import { parseTencentQuote, parseTencentMinute } from './lib/parse.js';
import { getMarketStatus, shanghaiParts } from './lib/market.js';
import { evaluate } from './lib/signal.js';
import { DEFAULT_CODES, MAX_STOCKS, resolveStock, normalizeCode } from './lib/stocks.js';

const quoteCache = new Map();
const intradayCache = new Map();

function cacheSlot(map, code) {
  if (!map.has(code)) map.set(code, { at: 0, value: null, error: null });
  return map.get(code);
}

async function fetchWithTimeout(url, { timeoutMs = 8000, encoding = 'utf-8', cache } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: cache || 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    return new TextDecoder(encoding).decode(buf);
  } finally {
    clearTimeout(timer);
  }
}

async function cachedFetch(slot, ttlMs, fn) {
  const now = Date.now();
  if (slot.value && slot.at && now - slot.at < ttlMs) return slot.value;
  if (slot.error && now - slot.at < 1500) throw slot.error;
  try {
    const value = await fn();
    slot.at = now;
    slot.value = value;
    slot.error = null;
    return value;
  } catch (error) {
    slot.at = now;
    slot.error = error;
    throw error;
  }
}

async function fetchStaticQuote(code) {
  const stock = resolveStock(code);
  if (!stock) throw new Error(`不支持的股票代码：${code}`);
  // 腾讯行情带 Access-Control-Allow-Origin: *，但响应是 GBK 编码
  const text = await fetchWithTimeout(`https://qt.gtimg.cn/q=${stock.symbol}`, { encoding: 'gbk' });
  const quote = parseTencentQuote(text, code);
  quote.source = '腾讯行情（浏览器直连）';
  return quote;
}

async function fetchStaticIntraday(code) {
  const stock = resolveStock(code);
  if (!stock) throw new Error(`不支持的股票代码：${code}`);
  const json = JSON.parse(await fetchWithTimeout(`https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${stock.symbol}`));
  const intraday = parseTencentMinute(json, stock.symbol);
  intraday.source = '腾讯分时（浏览器直连）';
  return intraday;
}

function toRawConfig(stockSettings = {}) {
  const num = (v) => {
    if (v == null || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  return {
    lotSize: num(stockSettings.lot),
    position: num(stockSettings.position),
    costPrice: num(stockSettings.cost),
  };
}

async function buildStockResult(code, stockSettings, globalConfig, nowParts) {
  const stock = resolveStock(code);
  if (!stock) {
    return { code, symbol: '', name: code, ok: false, error: `不支持的股票代码：${code}（仅支持沪深 A 股 6 位代码）` };
  }
  const warnings = [];
  let quote;
  try {
    quote = await cachedFetch(cacheSlot(quoteCache, code), 1500, () => fetchStaticQuote(code));
  } catch (e) {
    return { code, symbol: stock.symbol, name: stock.name, ok: false, error: e.message || '实时行情获取失败' };
  }

  let intraday = null;
  try {
    intraday = await cachedFetch(cacheSlot(intradayCache, code), 8000, () => fetchStaticIntraday(code));
  } catch (e) {
    warnings.push(`分时数据获取失败：${e.message}`);
  }
  if (intraday && intraday.date !== quote.dataDate) {
    warnings.push(`分时日期（${intraday.date}）与实时行情日期（${quote.dataDate}）不一致，暂不使用旧分时`);
    intraday = null;
  }

  const status = getMarketStatus({
    quoteDate: quote.dataDate,
    quoteTime: quote.dataTime.slice(11),
    now: new Date(),
  });
  const evaluation = evaluate({
    quote,
    intraday,
    status,
    rawConfig: { ...toRawConfig(stockSettings), ...globalConfig },
    now: { date: nowParts.date, time: nowParts.time },
  });

  return {
    code,
    symbol: stock.symbol,
    name: quote.name || stock.name,
    ok: true,
    warnings,
    quote,
    intraday: intraday
      ? { date: intraday.date, preClose: intraday.preClose, source: intraday.source, series: intraday.series }
      : null,
    evaluation,
  };
}

export async function buildStaticSnapshot(settings = {}) {
  const fetchedAt = new Date();
  const now = shanghaiParts(fetchedAt);
  const commRate = settings.commRate;
  const globalConfig = {
    commissionRate: commRate == null || commRate === '' ? undefined : Number(commRate) / 10000,
    minCommission: settings.minComm == null || settings.minComm === '' ? undefined : Number(settings.minComm),
  };
  const rawCodes = Array.isArray(settings.codes) && settings.codes.length ? settings.codes : DEFAULT_CODES;
  const codes = [];
  for (const c of rawCodes) {
    const code = normalizeCode(c);
    if (!codes.includes(code) && codes.length < MAX_STOCKS) codes.push(code);
  }
  if (codes.length === 0) codes.push(...DEFAULT_CODES);
  const stocks = await Promise.all(
    codes.map((code) =>
      buildStockResult(code, settings.stocks?.[code] || {}, globalConfig, { date: now.date, time: now.time })
    )
  );
  const anyOk = stocks.some((s) => s.ok);
  return {
    ok: anyOk,
    mode: 'static',
    fetchedAt: fetchedAt.toISOString(),
    fetchedAtShanghai: `${now.date} ${now.time}`,
    nowShanghai: { date: now.date, time: now.time },
    stocks,
    ...(anyOk ? {} : { error: '所有股票的实时行情都获取失败，请检查网络后重试' }),
  };
}
