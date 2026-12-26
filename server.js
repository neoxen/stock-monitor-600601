// 可配置股票代码的做T盯盘本地服务：静态页面 + 行情代理 + 做T参考信号
// 启动：node server.js   默认 http://127.0.0.1:5178

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchQuote, fetchIntraday, createCache } from './lib/upstream.js';
import { getMarketStatus, shanghaiParts } from './public/lib/market.js';
import { evaluate } from './public/lib/signal.js';
import { DEFAULT_CODES, MAX_STOCKS, resolveStock, normalizeCode } from './public/lib/stocks.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 5178);
const HOST = process.env.HOST || '127.0.0.1';

const cached = createCache();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function numberOrUndefined(v) {
  if (v == null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

async function readJsonBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function normalizeRequest(raw) {
  const list = Array.isArray(raw.stocks) ? raw.stocks : [];
  const requested = [];
  const seen = new Set();
  for (const item of list) {
    const code = normalizeCode(item?.code);
    if (seen.has(code)) continue;
    seen.add(code);
    const stock = resolveStock(code);
    if (!stock) {
      requested.push({ code: code || String(item?.code || ''), invalid: true });
      continue;
    }
    if (requested.filter((x) => !x.invalid).length >= MAX_STOCKS) continue;
    requested.push({
      code,
      rawConfig: {
        lotSize: numberOrUndefined(item.lotSize),
        position: numberOrUndefined(item.position),
        costPrice: numberOrUndefined(item.costPrice),
      },
    });
  }
  if (requested.length === 0) {
    for (const code of DEFAULT_CODES) requested.push({ code, rawConfig: {} });
  }
  return {
    requested,
    globalConfig: {
      commissionRate: numberOrUndefined(raw.commissionRate),
      minCommission: numberOrUndefined(raw.minCommission),
    },
  };
}

async function buildStockResult(code, rawConfig, globalConfig, nowParts, invalid = false) {
  const stock = invalid ? null : resolveStock(code);
  if (!stock) {
    return {
      code,
      symbol: '',
      name: code,
      ok: false,
      error: `不支持的股票代码：${code || '（空）'}（仅支持沪深 A 股 6 位代码）`,
    };
  }
  const warnings = [];
  let quote;
  try {
    quote = await cached(`quote:${code}`, 1500, () => fetchQuote(code));
  } catch (e) {
    return {
      code,
      symbol: stock.symbol,
      name: stock.name,
      ok: false,
      error: e.message || '实时行情获取失败',
    };
  }

  let intraday = null;
  try {
    intraday = await cached(`intraday:${code}`, 8000, () => fetchIntraday(code));
  } catch (e) {
    warnings.push(e.message || '分时数据获取失败');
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
    rawConfig: { ...rawConfig, ...globalConfig },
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

async function handleSnapshot(req, res, url) {
  const fetchedAt = new Date();
  const nowParts = shanghaiParts(fetchedAt);
  let raw = {};
  try {
    if (req.method === 'POST') {
      raw = await readJsonBody(req);
    } else {
      const codes = (url.searchParams.get('codes') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      raw = { stocks: codes.map((code) => ({ code })) };
    }
  } catch (e) {
    sendJson(res, 400, { ok: false, error: `请求参数错误：${e.message}` });
    return;
  }

  const { requested, globalConfig } = normalizeRequest(raw);
  const stocks = await Promise.all(
    requested.map((item) => buildStockResult(item.code, item.rawConfig || {}, globalConfig, nowParts, item.invalid))
  );

  const anyOk = stocks.some((s) => s.ok);
  const payload = {
    ok: anyOk,
    mode: 'server',
    fetchedAt: fetchedAt.toISOString(),
    fetchedAtShanghai: `${nowParts.date} ${nowParts.time}`,
    nowShanghai: { date: nowParts.date, time: nowParts.time },
    stocks,
  };
  if (!anyOk) payload.error = '所有股票的实时行情都获取失败，请检查网络后重试';
  sendJson(res, 200, payload);
}

async function serveStatic(pathname, res) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  try {
    rel = decodeURIComponent(rel);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 未找到');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname === '/api/snapshot') {
      if (req.method !== 'GET' && req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      await handleSnapshot(req, res, url);
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      sendJson(res, 404, { ok: false, error: 'Not Found' });
      return;
    }
    await serveStatic(url.pathname, res);
  } catch (e) {
    console.error('[server] 未处理错误:', e);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: '服务器内部错误' });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`盯盘页面已启动：http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`默认盯盘标的：${DEFAULT_CODES.join('、')}；实际盯盘股票由页面配置（添加/删除代码或网址加 ?codes=600519,300750）决定`);
  console.log('按 Ctrl+C 停止服务');
});
