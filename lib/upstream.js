// 本机服务端行情适配器：负责请求、GBK 解码、缓存与降级（支持多只股票）
// 实时报价：腾讯 qt.gtimg.cn（主）→ 东方财富 push2（备）→ 新浪 hq.sinajs.cn（备，需 Referer）
// 分时数据：东方财富 trends2（主）→ 腾讯 minute（备）
// 解析逻辑在 public/lib/parse.js，与浏览器静态版共用

import { getStock, marketSecid } from '../public/lib/stocks.js';
import {
  parseTencentQuote,
  parseEastmoneyQuote,
  parseSinaQuote,
  parseEastmoneyTrends,
  parseTencentMinute,
} from '../public/lib/parse.js';

async function fetchText(url, { headers = {}, timeoutMs = 6000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36',
        ...headers,
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    return new TextDecoder('gbk').decode(buf);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, { headers = {}, timeoutMs = 6000 } = {}) {
  const text = await fetchText(url, { headers, timeoutMs });
  return JSON.parse(text);
}

export { parseTencentQuote, parseEastmoneyQuote, parseSinaQuote, parseEastmoneyTrends, parseTencentMinute };

export async function fetchQuote(code) {
  const stock = getStock(code);
  if (!stock) throw new Error(`不支持的股票代码：${code}`);
  const errors = [];
  try {
    const text = await fetchText(`https://qt.gtimg.cn/q=${stock.symbol}`, { headers: { Referer: 'https://gu.qq.com/' } });
    return parseTencentQuote(text, code);
  } catch (e) {
    errors.push(`腾讯: ${e.message}`);
  }
  try {
    const fields = 'f43,f44,f45,f46,f47,f48,f50,f57,f58,f60,f86,f168,f169,f170,f171';
    const json = await fetchJson(`https://push2.eastmoney.com/api/qt/stock/get?secid=${marketSecid(code)}&fields=${fields}`, {
      headers: { Referer: 'https://quote.eastmoney.com/' },
    });
    return parseEastmoneyQuote(json);
  } catch (e) {
    errors.push(`东财: ${e.message}`);
  }
  try {
    const text = await fetchText(`https://hq.sinajs.cn/list=${stock.symbol}`, {
      headers: { Referer: 'https://finance.sina.com.cn/' },
    });
    return parseSinaQuote(text, code);
  } catch (e) {
    errors.push(`新浪: ${e.message}`);
  }
  throw new Error(`实时行情全部获取失败（${errors.join('；')}）`);
}

export async function fetchIntraday(code) {
  const stock = getStock(code);
  if (!stock) throw new Error(`不支持的股票代码：${code}`);
  const errors = [];
  try {
    const fields1 = 'f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13';
    const fields2 = 'f51,f52,f53,f54,f55,f56,f57,f58';
    const json = await fetchJson(
      `https://push2.eastmoney.com/api/qt/stock/trends2/get?secid=${marketSecid(code)}&fields1=${fields1}&fields2=${fields2}&ndays=1`,
      { headers: { Referer: 'https://quote.eastmoney.com/' } }
    );
    return parseEastmoneyTrends(json);
  } catch (e) {
    errors.push(`东财: ${e.message}`);
  }
  try {
    const json = await fetchJson(`https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${stock.symbol}`);
    return parseTencentMinute(json, stock.symbol);
  } catch (e) {
    errors.push(`腾讯: ${e.message}`);
  }
  throw new Error(`分时数据获取失败（${errors.join('；')}）`);
}

// 简单缓存，避免前端轮询把上游打爆；失败结果只缓存 1.5 秒
export function createCache() {
  const store = new Map();
  return async function cached(key, ttlMs, fn) {
    const hit = store.get(key);
    const now = Date.now();
    if (hit && now - hit.at < (hit.error ? 1500 : ttlMs)) {
      if (hit.error) throw hit.error;
      return hit.value;
    }
    try {
      const value = await fn();
      store.set(key, { at: now, value });
      return value;
    } catch (error) {
      store.set(key, { at: now, error });
      throw error;
    }
  };
}
