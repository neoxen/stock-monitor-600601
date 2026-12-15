// 公开行情接口返回解析（纯函数，浏览器与 Node 共用，无 Buffer 依赖）
// 支持沪市 600601 与深市 002475，按返回里的证券代码定位对应行

import { round2 } from './signal.js';

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

function fmtDateTime(raw) {
  // "20261214161452" -> "2026-12-14 16:14:52"
  if (!/^\d{14}$/.test(raw)) return '';
  return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)} ${raw.slice(8, 10)}:${raw.slice(10, 12)}:${raw.slice(12, 14)}`;
}

function marketOfCode(code) {
  return String(code).startsWith('6') ? 'sh' : 'sz';
}

// ---------- 实时报价 ----------

export function parseTencentQuote(text, expectedCode) {
  const matches = [...text.matchAll(/v_(\w+)="([^"]*)"/g)];
  if (matches.length === 0) throw new Error('腾讯行情返回格式异常');
  const match =
    (expectedCode && matches.find((m) => m[1].slice(2) === String(expectedCode))) || (!expectedCode ? matches[0] : null);
  if (!match) throw new Error(`腾讯行情未返回 ${expectedCode}`);
  const symbol = match[1];
  const market = symbol.slice(0, 2) === 'sh' ? 'sh' : 'sz';
  const code = symbol.slice(2);
  const a = match[2].split('~');
  if (a.length < 52) throw new Error('腾讯行情字段不足');
  const price = num(a[3]);
  const preClose = num(a[4]);
  if (!(price > 0) || !(preClose > 0)) throw new Error('腾讯行情无有效价格（可能停牌）');
  const parts = (a[35] || '').split('/');
  const amount = num(parts[2]) || num(a[37]) * 10000;
  const volumeHands = num(a[6]);
  const dataTime = fmtDateTime(a[30] || '');
  const bids = [];
  const asks = [];
  for (let i = 0; i < 5; i++) {
    bids.push({ price: num(a[9 + i * 2]), volume: num(a[10 + i * 2]) });
    asks.push({ price: num(a[19 + i * 2]), volume: num(a[20 + i * 2]) });
  }
  const avgPrice = num(a[51]) || (volumeHands > 0 ? amount / (volumeHands * 100) : 0);
  return {
    code,
    symbol,
    market,
    name: a[1] || getStockName(code),
    price,
    preClose,
    open: num(a[5]),
    high: num(a[33]),
    low: num(a[34]),
    volume: volumeHands, // 手
    amount, // 元
    avgPrice, // 均价
    change: num(a[31]),
    changePct: num(a[32]),
    turnover: num(a[38]),
    volumeRatio: num(a[49]),
    amplitude: num(a[43]),
    limitUp: num(a[47]) || round2(preClose * 1.1),
    limitDown: num(a[48]) || round2(preClose * 0.9),
    bids,
    asks,
    dataTime,
    dataDate: dataTime.slice(0, 10),
    source: '腾讯行情',
  };
}

export function parseEastmoneyQuote(json) {
  const d = json?.data;
  if (!d || !d.f57) throw new Error('东财行情无数据');
  const scale = 100; // 价格为分为单位
  const code = String(d.f57);
  const market = marketOfCode(code);
  const price = num(d.f43) / scale;
  const preClose = num(d.f60) / scale;
  if (!(price > 0) || !(preClose > 0)) throw new Error('东财行情无有效价格');
  const volumeHands = num(d.f47);
  const amount = num(d.f48);
  const avgPrice = volumeHands > 0 ? amount / (volumeHands * 100) : 0;
  const ts = num(d.f86);
  // f86 是交易所行情时间戳（秒），转北京时间
  const dt = ts ? new Date((ts + 8 * 3600) * 1000).toISOString().replace('T', ' ').slice(0, 19) : '';
  return {
    code,
    symbol: `${market}${code}`,
    market,
    name: d.f58 || getStockName(code),
    price,
    preClose,
    open: num(d.f46) / scale,
    high: num(d.f44) / scale,
    low: num(d.f45) / scale,
    volume: volumeHands,
    amount,
    avgPrice,
    change: num(d.f169) / scale,
    changePct: num(d.f170) / 100,
    turnover: num(d.f168),
    volumeRatio: num(d.f50),
    amplitude: num(d.f171),
    limitUp: round2(preClose * 1.1),
    limitDown: round2(preClose * 0.9),
    bids: [],
    asks: [],
    dataTime: dt,
    dataDate: dt.slice(0, 10),
    source: '东方财富行情',
  };
}

export function parseSinaQuote(text, expectedCode) {
  const matches = [...text.matchAll(/hq_str_(\w+)="([^"]*)"/g)];
  if (matches.length === 0) throw new Error('新浪行情返回格式异常');
  const match =
    (expectedCode && matches.find((m) => m[1].slice(2) === String(expectedCode))) || (!expectedCode ? matches[0] : null);
  if (!match) throw new Error(`新浪行情未返回 ${expectedCode}`);
  const symbol = match[1];
  const market = symbol.slice(0, 2) === 'sh' ? 'sh' : 'sz';
  const code = symbol.slice(2);
  const a = match[2].split(',');
  if (a.length < 32) throw new Error('新浪行情字段不足');
  const price = num(a[3]);
  const preClose = num(a[2]);
  if (!(price > 0) || !(preClose > 0)) throw new Error('新浪行情无有效价格');
  const volumeShares = num(a[8]);
  const amount = num(a[9]);
  const dt = `${a[30]} ${a[31]}`;
  return {
    code,
    symbol,
    market,
    name: a[0] || getStockName(code),
    price,
    preClose,
    open: num(a[1]),
    high: num(a[4]),
    low: num(a[5]),
    volume: volumeShares / 100,
    amount,
    avgPrice: volumeShares > 0 ? amount / volumeShares : 0,
    change: round2(price - preClose),
    changePct: Number((((price - preClose) / preClose) * 100).toFixed(2)),
    turnover: 0,
    volumeRatio: 0,
    amplitude: Number((((num(a[4]) - num(a[5])) / preClose) * 100).toFixed(2)),
    limitUp: round2(preClose * 1.1),
    limitDown: round2(preClose * 0.9),
    bids: [],
    asks: [],
    dataTime: dt,
    dataDate: dt.slice(0, 10),
    source: '新浪行情',
  };
}

// ---------- 分时数据 ----------

export function parseEastmoneyTrends(json) {
  const d = json?.data;
  if (!d || !Array.isArray(d.trends) || d.trends.length === 0) throw new Error('东财分时无数据');
  const code = d.code ? String(d.code) : '';
  const market = marketOfCode(code);
  const raw = d.trends.map((line) => {
    const [ts, open, close, high, low, vol, amount, avg] = line.split(',');
    return {
      date: ts.slice(0, 10),
      time: ts.slice(11, 16),
      open: num(open),
      close: num(close),
      high: num(high),
      low: num(low),
      vol: num(vol),
      amount: num(amount),
      avg: num(avg),
    };
  });
  const date = raw[raw.length - 1].date;
  // 只保留连续竞价时段 09:30–15:00，去掉 9:15–9:29 集合竞价行和 13:00 的无成交占位行
  const series = raw.filter(
    (b) => b.date === date && b.time >= '09:30' && b.time <= '15:00' && !(b.time === '13:00' && b.vol === 0)
  );
  if (series.length === 0) throw new Error('东财分时无连续竞价数据');
  return {
    code,
    symbol: `${market}${code}`,
    date,
    preClose: num(d.preClose),
    series,
    source: '东方财富分时',
  };
}

export function parseTencentMinute(json, expectedSymbol) {
  const data = json?.data || {};
  const symbol =
    (expectedSymbol && data[expectedSymbol] ? expectedSymbol : null) || Object.keys(data).find((k) => /^(sh|sz)\d{6}$/.test(k));
  if (!symbol) throw new Error('腾讯分时无数据');
  const node = data[symbol];
  const rawDate = node?.data?.date;
  const rows = node?.data?.data;
  if (!rawDate || !Array.isArray(rows) || rows.length === 0) throw new Error('腾讯分时无数据');
  const code = symbol.slice(2);
  const date = `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`;
  const series = [];
  let prevVol = 0;
  let prevAmount = 0;
  for (const line of rows) {
    const [hm, priceStr, cumVolStr, cumAmountStr] = line.split(' ');
    const time = `${hm.slice(0, 2)}:${hm.slice(2, 4)}`;
    if (time < '09:30' || time > '15:00') continue;
    const cumVol = num(cumVolStr);
    const cumAmount = num(cumAmountStr);
    const price = num(priceStr);
    // 腾讯分时为累计成交量/额，差分得到每分钟量
    const vol = Math.max(0, cumVol - prevVol);
    const amount = Math.max(0, cumAmount - prevAmount);
    prevVol = cumVol;
    prevAmount = cumAmount;
    if (!(price > 0)) continue;
    if (time === '13:00' && vol === 0) continue;
    series.push({
      date,
      time,
      open: price,
      close: price,
      high: price,
      low: price,
      vol,
      amount,
      avg: cumVol > 0 ? cumAmount / (cumVol * 100) : price,
    });
  }
  if (series.length === 0) throw new Error('腾讯分时无有效数据');
  const preClose = num(node?.qt?.[symbol]?.[4]);
  return { code, symbol, date, preClose, series, source: '腾讯分时' };
}

function getStockName(code) {
  // 避免与 stocks.js 循环依赖，简单的名称兜底
  return code === '600601' ? '方正科技' : code === '002475' ? '立讯精密' : code;
}
