// 方正科技（600601）本地盯盘服务：静态页面 + 行情代理 + 做T参考信号
// 启动：node server.js   默认 http://127.0.0.1:5178

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchQuote, fetchIntraday, createCache } from './lib/upstream.js';
import { getMarketStatus, shanghaiParts } from './public/lib/market.js';
import { evaluate } from './public/lib/signal.js';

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
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function numberParam(searchParams, name) {
  const v = searchParams.get(name);
  if (v == null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

async function handleSnapshot(url, res) {
  const sp = url.searchParams;
  const fetchedAt = new Date();
  const warnings = [];

  let quote;
  try {
    quote = await cached('quote', 1500, fetchQuote);
  } catch (e) {
    sendJson(res, 502, {
      ok: false,
      error: e.message || '实时行情获取失败',
      fetchedAt: fetchedAt.toISOString(),
      fetchedAtShanghai: shanghaiParts(fetchedAt).time,
    });
    return;
  }

  let intraday = null;
  try {
    intraday = await cached('intraday', 8000, fetchIntraday);
  } catch (e) {
    warnings.push(e.message || '分时数据获取失败');
  }

  // 行情日期与分时日期不一致时丢弃分时（例如节假日/跨日盘前）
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

  const commRateRaw = numberParam(sp, 'commRate'); // 万分之几，如 2.5
  const rawConfig = {
    lotSize: numberParam(sp, 'lot'),
    position: numberParam(sp, 'position'),
    costPrice: numberParam(sp, 'cost'),
    commissionRate: commRateRaw == null ? undefined : commRateRaw / 10000,
    minCommission: numberParam(sp, 'minComm'),
  };

  const evaluation = evaluate({
    quote,
    intraday,
    status,
    rawConfig,
    now: { date: now.date, time: now.time },
  });

  sendJson(res, 200, {
    ok: true,
    fetchedAt: fetchedAt.toISOString(),
    fetchedAtShanghai: `${now.date} ${now.time}`,
    nowShanghai: { date: now.date, time: now.time },
    warnings,
    quote,
    intraday: intraday
      ? { date: intraday.date, preClose: intraday.preClose, source: intraday.source, series: intraday.series }
      : null,
    evaluation,
  });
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
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      await handleSnapshot(url, res);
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
  console.log(`方正科技（600601）盯盘页面已启动：http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log('按 Ctrl+C 停止服务');
});
