// GitHub Pages 静态模式的数据层：浏览器直接请求公开行情接口（已实测支持跨域）
// 与本地服务端返回相同的 snapshot 结构，页面渲染逻辑完全复用

import { parseTencentQuote, parseTencentMinute } from './lib/parse.js';
import { getMarketStatus, shanghaiParts } from './lib/market.js';
import { evaluate } from './lib/signal.js';

const TENCENT_SYMBOL = 'sh600601';

const quoteCache = { at: 0, value: null, error: null };
const intradayCache = { at: 0, value: null, error: null };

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

async function cachedFetch(container, ttlMs, fn) {
  const now = Date.now();
  if (container.value && container.at && now - container.at < ttlMs) return container.value;
  if (container.error && now - container.at < 1500) throw container.error;
  try {
    const value = await fn();
    container.at = now;
    container.value = value;
    container.error = null;
    return value;
  } catch (error) {
    container.at = now;
    container.error = error;
    throw error;
  }
}

async function fetchStaticQuote() {
  // 腾讯行情带 Access-Control-Allow-Origin: *，但响应是 GBK 编码
  const text = await fetchWithTimeout(`https://qt.gtimg.cn/q=${TENCENT_SYMBOL}`, { encoding: 'gbk' });
  const quote = parseTencentQuote(text);
  quote.source = '腾讯行情（浏览器直连）';
  return quote;
}

async function fetchStaticIntraday() {
  const json = JSON.parse(await fetchWithTimeout(`https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${TENCENT_SYMBOL}`));
  const intraday = parseTencentMinute(json);
  intraday.source = '腾讯分时（浏览器直连）';
  return intraday;
}

function toRawConfig(settings = {}) {
  const num = (v) => {
    if (v == null || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const commRate = num(settings.commRate);
  return {
    lotSize: num(settings.lot),
    position: num(settings.position),
    costPrice: num(settings.cost),
    commissionRate: commRate == null ? undefined : commRate / 10000,
    minCommission: num(settings.minComm),
  };
}

export async function buildStaticSnapshot(settings) {
  const fetchedAt = new Date();
  const warnings = [];

  const quote = await cachedFetch(quoteCache, 1500, fetchStaticQuote);

  let intraday = null;
  try {
    intraday = await cachedFetch(intradayCache, 8000, fetchStaticIntraday);
  } catch (e) {
    warnings.push(`分时数据获取失败：${e.message}`);
  }
  if (intraday && intraday.date !== quote.dataDate) {
    warnings.push(`分时日期（${intraday.date}）与实时行情日期（${quote.dataDate}）不一致，暂不使用旧分时`);
    intraday = null;
  }

  const now = shanghaiParts(fetchedAt);
  const status = getMarketStatus({
    quoteDate: quote.dataDate,
    quoteTime: quote.dataTime.slice(11),
    now: fetchedAt,
  });
  const evaluation = evaluate({
    quote,
    intraday,
    status,
    rawConfig: toRawConfig(settings),
    now: { date: now.date, time: now.time },
  });

  return {
    ok: true,
    mode: 'static',
    fetchedAt: fetchedAt.toISOString(),
    fetchedAtShanghai: `${now.date} ${now.time}`,
    nowShanghai: { date: now.date, time: now.time },
    warnings,
    quote,
    intraday: intraday
      ? { date: intraday.date, preClose: intraday.preClose, source: intraday.source, series: intraday.series }
      : null,
    evaluation,
  };
}
