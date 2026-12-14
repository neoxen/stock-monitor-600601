// 用实时接口或保存的分时夹具回放信号引擎，核对规则输出
// 用法：node test/replay.js [--fixture] [lotSize]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchQuote, fetchIntraday } from '../lib/upstream.js';
import { parseEastmoneyTrends } from '../public/lib/parse.js';
import { getMarketStatus, shanghaiParts } from '../public/lib/market.js';
import { evaluate } from '../public/lib/signal.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const useFixture = args.includes('--fixture');
const lotArg = Number(args.find((a) => /^\d+$/.test(a)) || 1000);
const rawConfig = { lotSize: lotArg, position: lotArg * 2, costPrice: 8.8 };

let quote;
let intraday;
if (useFixture) {
  quote = {
    code: '600601', name: '方正科技', price: 8.88, preClose: 8.79, open: 8.9, high: 9.02, low: 8.73,
    volume: 1296952, amount: 1152177346, avgPrice: 8.88, change: 0.09, changePct: 1.02,
    limitUp: 9.67, limitDown: 7.91, dataTime: '2026-12-14 15:00:03', dataDate: '2026-12-14', source: '夹具',
  };
  intraday = parseEastmoneyTrends(
    JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/em-trends-600601-2026-12-14.json'), 'utf8'))
  );
} else {
  quote = await fetchQuote();
  intraday = await fetchIntraday();
}
const nowDate = new Date();
const nowP = shanghaiParts(nowDate);
const status = getMarketStatus({ quoteDate: quote.dataDate, quoteTime: quote.dataTime.slice(11), now: nowDate });
const ev = evaluate({ quote, intraday, status, rawConfig, now: { date: nowP.date, time: nowP.time } });

console.log(`行情：${quote.name} ${quote.code} 最新 ${quote.price} 涨跌 ${quote.change} (${quote.changePct}%) 时间 ${quote.dataTime} 来源 ${quote.source}`);
console.log(`分时：${intraday.date} ${intraday.series.length} 根 来源 ${intraday.source}`);
console.log(`状态：${status.label} — ${status.detail}`);
console.log(`当前建议：[${ev.recommendation.action}] ${ev.recommendation.title}`);
if (ev.recommendation.message) console.log(`  ${ev.recommendation.message}`);
if (ev.recommendation.signal) {
  const s = ev.recommendation.signal;
  console.log(`  ${s.strategy} 参考价 ${s.price} 目标 ${s.target} 止损 ${s.stop} 预计净利 ¥${s.netTotal}（${s.lotSize} 股，费用 ¥${s.fees.total.toFixed(2)}）`);
}
console.log(`指标：均价 ${ev.levels.vwapRaw} 偏离 ${ev.metrics?.devPct}% (${ev.metrics?.z}σ) 低吸观察价 ${ev.levels.watchBuy} 高抛观察价 ${ev.levels.watchSell}`);
console.log(`今日信号（${ev.signals.length}）：`);
for (const s of ev.signals) {
  console.log(`  ${s.time} ${s.side === 'buy' ? '买' : '卖'} ${s.strategy} 价 ${s.price} -> 目标 ${s.target} 止损 ${s.stop} 净利 ¥${s.netTotal}`);
}
