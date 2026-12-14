import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  normalizeConfig,
  validateConfig,
  roundTripFees,
  evaluatePoint,
  scanDay,
  simulate,
  evaluate,
  SIGNAL_WINDOWS,
} from '../public/lib/signal.js';
import { getMarketStatus } from '../public/lib/market.js';
import { parseEastmoneyTrends } from '../public/lib/parse.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function baseQuote(over = {}) {
  return {
    code: '600601',
    name: '方正科技',
    price: 9.0,
    preClose: 9.0,
    open: 9.0,
    high: 9.1,
    low: 8.9,
    volume: 100000,
    amount: 9.0 * 100000 * 100,
    avgPrice: 9.0,
    change: 0,
    changePct: 0,
    limitUp: 9.9,
    limitDown: 8.1,
    dataTime: '2026-12-14 10:00:00',
    dataDate: '2026-12-14',
    source: 'test',
    ...over,
  };
}

function flatBars(n, timeStartMin = 570) {
  return Array.from({ length: n }, (_, i) => {
    const m = timeStartMin + i;
    return {
      date: '2026-12-14',
      time: `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`,
      open: 9.0,
      close: 9.0,
      high: 9.0,
      low: 9.0,
      vol: 1000,
      amount: 900000,
      avg: 9.0,
    };
  });
}

test('费用计算：1000 股与 100 股的最低佣金摊薄差异', () => {
  const cfg = normalizeConfig({ lotSize: 1000 });
  const f1000 = roundTripFees(9.0, 9.0, 1000, cfg);
  // 买入佣金 max(9000*0.00025, 5)=5，卖出佣金 5，印花税 9000*0.0005=4.5，过户费 0.09*2
  assert.ok(Math.abs(f1000.buyFee - (5 + 0.09)) < 1e-9);
  assert.ok(Math.abs(f1000.sellFee - (5 + 4.5 + 0.09)) < 1e-9);
  assert.ok(Math.abs(f1000.perShare - 0.01468) < 1e-9);

  const f100 = roundTripFees(9.0, 9.0, 100, cfg);
  // 100 股成交额 900，佣金仍为最低 5+5，费用摊到每股超过 0.1 元
  assert.ok(f100.perShare > 0.1);
  assert.ok(f100.perShare > f1000.perShare * 7);
});

test('参数校验：做T股数必须为 100 的正整数倍且不超过持仓', () => {
  assert.deepEqual(validateConfig(normalizeConfig({})), ['请填写每次做T股数']);
  assert.ok(validateConfig(normalizeConfig({ lotSize: 150 }))[0].includes('100股的整数倍'));
  assert.ok(validateConfig(normalizeConfig({ lotSize: 2000, position: 1000 }))[0].includes('不能大于持仓'));
  assert.deepEqual(validateConfig(normalizeConfig({ lotSize: 1000, position: 2000 })), []);
});

test('低吸信号：偏离达标 + 止跌企稳 + 扣费后净利达标才触发', () => {
  const cfg = normalizeConfig({ lotSize: 1000 });
  const recent = flatBars(10);
  const res = evaluatePoint({
    price: 8.95,
    vwap: 9.0,
    time: '10:00',
    todayHigh: 9.02,
    todayLow: 8.94,
    prevClose: 8.94,
    recent,
    quote: baseQuote(),
    cfg,
  });
  assert.ok(res.candidate, '应触发低吸信号');
  assert.equal(res.candidate.side, 'buy');
  assert.equal(res.candidate.target, 9.0);
  assert.equal(res.candidate.stop, 8.93);
  assert.ok(res.candidate.netPerShare > 0);
  assert.ok(res.candidate.netTotal > 0);
  assert.ok(res.candidate.netPerShare >= 0.003 * 8.95);
});

test('费用门槛：100 股时同样价差覆盖不了费用，不发信号；1000 股可发', () => {
  const args = {
    price: 8.95,
    vwap: 9.0,
    time: '10:00',
    todayHigh: 9.02,
    todayLow: 8.94,
    prevClose: 8.94,
    recent: flatBars(10),
    quote: baseQuote(),
  };
  const r1000 = evaluatePoint({ ...args, cfg: normalizeConfig({ lotSize: 1000 }) });
  const r100 = evaluatePoint({ ...args, cfg: normalizeConfig({ lotSize: 100 }) });
  assert.ok(r1000.candidate);
  assert.equal(r100.candidate, null, '100 股费用约 0.116 元/股，0.05 价差不够');
  assert.ok(r100.suppressedReason.includes('扣费后净利'));
});

test('低吸不抄底：创日内新低或仍在下跌时不触发', () => {
  const cfg = normalizeConfig({ lotSize: 1000 });
  // 当前价等于日内最低（没有回升 1 分钱）
  const atLow = evaluatePoint({
    price: 8.94,
    vwap: 9.0,
    time: '10:00',
    todayHigh: 9.02,
    todayLow: 8.94,
    prevClose: 8.95,
    recent: flatBars(10),
    quote: baseQuote(),
    cfg,
  });
  assert.equal(atLow.candidate, null);

  // 从低点回升 1 分，但仍低于前一根分时价（下跌途中）
  const falling = evaluatePoint({
    price: 8.96,
    vwap: 9.0,
    time: '10:00',
    todayHigh: 9.02,
    todayLow: 8.95,
    prevClose: 8.97,
    recent: flatBars(10),
    quote: baseQuote(),
    cfg,
  });
  assert.equal(falling.candidate, null);
});

test('高抛信号：偏离达标 + 滞涨回落 + 扣费后净利达标才触发', () => {
  const cfg = normalizeConfig({ lotSize: 1000 });
  const res = evaluatePoint({
    price: 9.05,
    vwap: 9.0,
    time: '10:30',
    todayHigh: 9.06,
    todayLow: 8.98,
    prevClose: 9.06,
    recent: flatBars(10),
    quote: baseQuote({ high: 9.06 }),
    cfg,
  });
  assert.ok(res.candidate, '应触发高抛信号');
  assert.equal(res.candidate.side, 'sell');
  assert.equal(res.candidate.target, 9.0);
  assert.equal(res.candidate.stop, 9.07);
  assert.ok(res.candidate.netPerShare > 0);

  // 仍在创新高（没有回落 1 分）不触发
  const rising = evaluatePoint({
    price: 9.05,
    vwap: 9.0,
    time: '10:30',
    todayHigh: 9.05,
    todayLow: 8.98,
    prevClose: 9.04,
    recent: flatBars(10),
    quote: baseQuote(),
    cfg,
  });
  assert.equal(rising.candidate, null);
});

test('时间窗口与涨跌停附近不发信号', () => {
  const cfg = normalizeConfig({ lotSize: 1000 });
  const mk = (over) =>
    evaluatePoint({
      price: 8.95,
      vwap: 9.0,
      time: '10:00',
      todayHigh: 9.02,
      todayLow: 8.94,
      prevClose: 8.94,
      recent: flatBars(10),
      quote: baseQuote(),
      cfg,
      ...over,
    });
  assert.ok(mk({}).candidate);
  assert.equal(mk({ time: '09:32' }).candidate, null);
  assert.equal(mk({ time: '14:45' }).candidate, null);
  assert.equal(mk({ time: '12:00' }).candidate, null);
  assert.ok(mk({ time: '13:10' }).candidate);

  // 跌停附近不抄底
  const nearLimitDown = mk({ price: 8.12, vwap: 8.8, todayLow: 8.11, prevClose: 8.11 });
  assert.equal(nearLimitDown.candidate, null);
});

test('信号生命周期：持仓中不重复发；达目标后可再发但有 15 分钟冷却', () => {
  const cfg = normalizeConfig({ lotSize: 1000 });
  const bars = flatBars(9).map((b) => ({ ...b, high: 9.01 }));
  const push = (time, close, high, low) => {
    const m = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
    bars.push({
      date: '2026-12-14',
      time,
      open: close,
      close,
      high,
      low,
      vol: 1000,
      amount: close * 100000,
      avg: 9.0,
    });
  };
  // 09:39 起拉到 9.05 并滞涨（09:40 触发第一个高抛信号）
  for (let m = 579; m <= 581; m++) push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`, 9.05, 9.09, 9.04);
  // 09:42 回落到目标 9.00，完成反T
  push('09:42', 9.00, 9.01, 9.00);
  // 之后再次冲高到 9.05：09:46 满足条件但在冷却期内；直到 09:55 间隔满 15 分钟才再次提示
  for (let m = 583; m <= 600; m++) push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`, 9.05, 9.09, 9.04);

  const sim = simulate(bars, baseQuote(), cfg);
  assert.equal(sim.signals.length, 2, `实际 ${sim.signals.map((s) => s.time + s.side).join(',')}`);
  assert.equal(sim.signals[0].time, '09:40');
  assert.equal(sim.signals[0].outcome, 'target');
  assert.equal(sim.signals[0].exitTime, '09:42');
  assert.equal(sim.signals[1].time, '09:55');
  assert.equal(sim.signals[1].side, 'sell');
  assert.equal(sim.signals[1].outcome, 'active');
});

test('触止损后同方向锁住，直到价格回到均价的另一侧', () => {
  const cfg = normalizeConfig({ lotSize: 1000 });
  const bars = flatBars(9).map((b) => ({ ...b, high: 9.01 }));
  // 09:39–09:40 触发低吸信号：价 8.95，目标 9.00，止损 8.93（此前 low 8.94）
  bars.push({ date: '2026-12-14', time: '09:39', open: 8.95, close: 8.95, high: 8.96, low: 8.94, vol: 1000, amount: 895000, avg: 9.0 });
  bars.push({ date: '2026-12-14', time: '09:40', open: 8.95, close: 8.95, high: 8.96, low: 8.94, vol: 1000, amount: 895000, avg: 9.0 });
  // 跌破止损 8.93
  bars.push({ date: '2026-12-14', time: '09:41', open: 8.94, close: 8.92, high: 8.95, low: 8.91, vol: 1000, amount: 892000, avg: 9.0 });
  // 继续在均价下方震荡，即使偏离达标（8.95 反弹）也不再发信号
  bars.push({ date: '2026-12-14', time: '09:42', open: 8.92, close: 8.95, high: 8.96, low: 8.92, vol: 1000, amount: 895000, avg: 9.0 });
  bars.push({ date: '2026-12-14', time: '10:20', open: 8.95, close: 8.95, high: 8.96, low: 8.94, vol: 1000, amount: 895000, avg: 9.0 });
  const sim = simulate(bars, baseQuote(), cfg);
  assert.equal(sim.signals.length, 1);
  assert.equal(sim.signals[0].outcome, 'stop');
  assert.equal(sim.blocked.buy, true);
});

test('真实分时夹具（2026-12-14 方正科技）回放：信号全部在窗口内且扣费后为正', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/em-trends-600601-2026-12-14.json'), 'utf8'));
  const intraday = parseEastmoneyTrends(raw);
  assert.equal(intraday.date, '2026-12-14');
  assert.ok(intraday.series.length > 200);
  assert.equal(intraday.series[0].time, '09:30');
  assert.equal(intraday.series[intraday.series.length - 1].time, '15:00');
  assert.ok(intraday.series.every((b) => b.time >= '09:30' && b.time <= '15:00'));

  const quote = baseQuote({
    price: 8.88,
    preClose: 8.79,
    open: 8.9,
    high: 9.02,
    low: 8.73,
    volume: 1296952,
    amount: 1152177346,
    avgPrice: 8.88,
    change: 0.09,
    changePct: 1.02,
    limitUp: 9.67,
    limitDown: 7.91,
    dataTime: '2026-12-14 15:00:03',
    dataDate: '2026-12-14',
  });
  const cfg = normalizeConfig({ lotSize: 1000 });
  const signals = scanDay(intraday.series, quote, cfg);
  const windows = SIGNAL_WINDOWS;
  for (const s of signals) {
    assert.ok(['buy', 'sell'].includes(s.side));
    assert.ok(windows.some(([a, b]) => s.time >= a && s.time <= b), `信号时间 ${s.time} 应在窗口内`);
    assert.ok(s.netTotal > 0, '扣费后净利必须为正');
    assert.ok(s.fees.total > 0);
    if (s.side === 'buy') assert.ok(s.target > s.price);
    else assert.ok(s.target < s.price);
  }
  console.log(`[真实分时回放] 当日触发 ${signals.length} 个信号：`, signals.map((s) => `${s.time} ${s.side} ${s.price}->${s.target} 净利¥${s.netTotal}`).join(' | ') || '无');
});

test('市场状态：交易中 / 滞后 / 午休 / 收盘 / 周末 / 跨日', () => {
  const mk = (iso, quoteDate, quoteTime) =>
    getMarketStatus({ quoteDate, quoteTime, now: new Date(iso) });
  assert.equal(mk('2026-12-14T10:00:00+08:00', '2026-12-14', '09:59:45').code, 'trading');
  assert.equal(mk('2026-12-14T10:00:00+08:00', '2026-12-14', '09:50:00').code, 'stale');
  assert.equal(mk('2026-12-14T12:00:00+08:00', '2026-12-14', '11:30:00').code, 'lunch');
  assert.equal(mk('2026-12-14T15:30:00+08:00', '2026-12-14', '15:00:03').code, 'closed');
  assert.equal(mk('2026-12-14T09:20:00+08:00', '2026-12-14', '09:20:00').code, 'preopen');
  assert.equal(mk('2026-12-19T10:00:00+08:00', '2026-12-18', '15:00:03').code, 'closed');
  assert.equal(mk('2026-12-15T09:40:00+08:00', '2026-12-14', '15:00:03').code, 'closed');
});

test('evaluate 盘中实时路径：信号跟踪中 → 到目标止盈提示 → 触止损锁住', () => {
  const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const series = [];
  for (let m = 570; m <= 595; m++) {
    series.push({ date: '2026-12-14', time: hm(m), open: 9.0, close: 9.0, high: 9.01, low: 8.99, vol: 1000, amount: 900000, avg: 9.0 });
  }
  series.push({ date: '2026-12-14', time: '09:56', open: 9.0, close: 8.98, high: 8.99, low: 8.97, vol: 1000, amount: 898000, avg: 8.999 });
  series.push({ date: '2026-12-14', time: '09:57', open: 8.98, close: 8.96, high: 8.98, low: 8.95, vol: 1000, amount: 896000, avg: 8.998 });
  series.push({ date: '2026-12-14', time: '09:58', open: 8.96, close: 8.95, high: 8.96, low: 8.94, vol: 1000, amount: 895000, avg: 8.997 });
  series.push({ date: '2026-12-14', time: '09:59', open: 8.95, close: 8.95, high: 8.96, low: 8.94, vol: 1000, amount: 895000, avg: 8.996 });
  const intraday = { date: '2026-12-14', series };
  const now = new Date('2026-12-14T10:00:05+08:00');
  const mkQuote = (price) =>
    baseQuote({
      price,
      open: 9.0,
      high: 9.0,
      low: 8.94,
      volume: 100000,
      amount: 8.99 * 100000 * 100, // 均价 8.99
      avgPrice: 8.99,
      dataTime: '2026-12-14 10:00:00',
      limitUp: 9.9,
      limitDown: 8.1,
    });
  const run = (price) => {
    const quote = mkQuote(price);
    const status = getMarketStatus({ quoteDate: quote.dataDate, quoteTime: '10:00:00', now });
    return evaluate({ quote, intraday, status, rawConfig: { lotSize: 1000 }, now: { date: '2026-12-14', time: '10:00:00' } });
  };

  // 1) 信号触发后仍在跟踪中
  const holding = run(8.95);
  assert.equal(holding.status, 'trading');
  assert.equal(holding.recommendation.action, 'buy');
  assert.equal(holding.recommendation.signal.ongoing, true);
  assert.equal(holding.signals.length, 1);
  assert.equal(holding.signals[0].time, '09:59');
  assert.equal(holding.signals[0].price, 8.95);
  assert.equal(holding.signals[0].target, 9.0);
  assert.equal(holding.signals[0].stop, 8.93);

  // 2) 现价触及目标 9.00 → 止盈提示（卖出底仓完成正T）
  const targetHit = run(9.0);
  assert.equal(targetHit.recommendation.action, 'take_profit');
  assert.ok(targetHit.recommendation.title.includes('卖出底仓'));
  assert.equal(targetHit.recommendation.signal.exitPrice, 9.0);
  assert.equal(targetHit.signals[0].outcome, 'target');

  // 3) 现价跌破止损 8.93 → 信号止损，且低吸方向被锁住不重复提示
  const stopped = run(8.9);
  assert.equal(stopped.recommendation.action, 'wait');
  assert.equal(stopped.signals[0].outcome, 'stop');
  assert.ok(stopped.recommendation.message.includes('止损') || stopped.recommendation.message.includes('均价'));
});

test('evaluate：休市时不给实时买卖建议，只给历史回放；缺参数时提示填写', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/em-trends-600601-2026-12-14.json'), 'utf8'));
  const intraday = parseEastmoneyTrends(raw);
  const quote = baseQuote({
    price: 8.88,
    preClose: 8.79,
    open: 8.9,
    high: 9.02,
    low: 8.73,
    volume: 1296952,
    amount: 1152177346,
    avgPrice: 8.88,
    limitUp: 9.67,
    limitDown: 7.91,
    dataTime: '2026-12-14 15:00:03',
    dataDate: '2026-12-14',
  });
  const now = new Date('2026-12-14T23:05:00+08:00');
  const status = getMarketStatus({ quoteDate: quote.dataDate, quoteTime: '15:00:03', now });

  const missing = evaluate({ quote, intraday, status, rawConfig: {}, now: { date: '2026-12-14', time: '23:05:00' } });
  assert.equal(missing.recommendation.action, 'need_config');
  assert.ok(missing.configErrors.length > 0);

  const closed = evaluate({
    quote,
    intraday,
    status,
    rawConfig: { lotSize: 1000 },
    now: { date: '2026-12-14', time: '23:05:00' },
  });
  assert.equal(closed.recommendation.action, 'none');
  assert.equal(closed.status, 'closed');
  assert.ok(closed.signals.every((s) => s.historical === true));
  assert.equal(closed.levels.vwap, 8.88);
  assert.ok(closed.feeInfo && closed.feeInfo.roundTripTotal > 0);
  assert.ok(closed.levels.watchBuy < closed.levels.vwap);
  assert.ok(closed.levels.watchSell > closed.levels.vwap);
});
