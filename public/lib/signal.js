// 做T参考信号引擎（纯函数，无网络依赖，便于测试与复盘）
//
// 做T前提：A股 T+1，当日买入的股票不能当日卖出。
//   - 正T（低吸）：先买入 N 股，等反弹后从底仓卖出 N 股，底仓数量不变，赚取差价。
//   - 反T（高抛）：先从底仓卖出 N 股，等回落后再买回 N 股，底仓数量不变，赚取差价。
// 所有信号仅为基于规则计算的参考，不构成投资建议，不保证盈利。

export const DEFAULTS = {
  commissionRate: 0.00025, // 佣金 万分之2.5，买卖双向
  minCommission: 5, // 单笔最低佣金 5 元
  stampDutyRate: 0.0005, // 印花税 0.05%，仅卖出
  transferFeeRate: 0.00001, // 过户费 0.001%，沪市买卖双向
  minProfitPct: 0.003, // 扣费后目标净利下限：价格的 0.3%
  zThreshold: 1.5, // 相对分时均价的偏离阈值（标准差倍数）
  sigmaFloorPct: 0.001, // 波动率下限（防止横盘时 1 分钱抖动触发）
};

// 只在这些时段生成新信号：避开开盘前几分钟剧烈波动，14:40 后不开新仓以免来不及收回
export const SIGNAL_WINDOWS = [
  ['09:35', '11:25'],
  ['13:05', '14:40'],
];

// 每个方向单日最多提示次数，避免震荡行情里频繁进出
export const MAX_SIGNALS_PER_SIDE = 3;
export const COOLDOWN_MIN = 15; // 同方向两次信号最短间隔
export const COOLDOWN_IMPROVE = 0.02; // 或价格比上次更优 2 分钱以上
export const EXPIRY_TIME = '14:55'; // 仍未到目标的信号在尾盘标记过期

const TICK = 0.01;
export const round2 = (p) => Math.round((p + Number.EPSILON) * 100) / 100;
export const floor2 = (p) => Math.floor((p + Number.EPSILON) * 100) / 100;
export const ceil2 = (p) => Math.ceil((p - Number.EPSILON) * 100) / 100;

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

export function inSignalWindow(timeHHMM) {
  const t = toMinutes(timeHHMM);
  return SIGNAL_WINDOWS.some(([a, b]) => t >= toMinutes(a) && t <= toMinutes(b));
}

export function normalizeConfig(raw = {}) {
  return {
    lotSize: Number(raw.lotSize || 0),
    position: Number(raw.position || 0),
    costPrice: Number(raw.costPrice || 0),
    commissionRate:
      raw.commissionRate != null && raw.commissionRate !== '' && Number.isFinite(Number(raw.commissionRate))
        ? Number(raw.commissionRate)
        : DEFAULTS.commissionRate,
    minCommission:
      raw.minCommission != null && raw.minCommission !== '' && Number.isFinite(Number(raw.minCommission))
        ? Number(raw.minCommission)
        : DEFAULTS.minCommission,
    stampDutyRate: DEFAULTS.stampDutyRate,
    transferFeeRate: DEFAULTS.transferFeeRate,
    minProfitPct: DEFAULTS.minProfitPct,
  };
}

export function validateConfig(cfg) {
  const errors = [];
  if (!Number.isFinite(cfg.lotSize) || cfg.lotSize <= 0) {
    errors.push('请填写每次做T股数');
  } else if (!Number.isInteger(cfg.lotSize) || cfg.lotSize % 100 !== 0) {
    errors.push('每次做T股数需为100股的整数倍');
  }
  if (cfg.position && cfg.lotSize > cfg.position) {
    errors.push('每次做T股数不能大于持仓股数（做T需要底仓）');
  }
  if (cfg.minCommission < 0 || cfg.commissionRate < 0 || cfg.commissionRate > 0.003) {
    errors.push('佣金参数不合理，请检查');
  }
  return errors;
}

// 单边费用
export function buyFee(amount, cfg) {
  return Math.max(amount * cfg.commissionRate, cfg.minCommission) + amount * cfg.transferFeeRate;
}

export function sellFee(amount, cfg) {
  return (
    Math.max(amount * cfg.commissionRate, cfg.minCommission) +
    amount * cfg.stampDutyRate +
    amount * cfg.transferFeeRate
  );
}

// 一买一卖的总费用
export function roundTripFees(buyPrice, sellPrice, lots, cfg) {
  const buyAmount = buyPrice * lots;
  const sellAmount = sellPrice * lots;
  const b = buyFee(buyAmount, cfg);
  const s = sellFee(sellAmount, cfg);
  const total = b + s;
  return {
    buyAmount,
    sellAmount,
    buyFee: b,
    sellFee: s,
    total,
    perShare: total / lots,
  };
}

function stdev(arr) {
  if (arr.length < 2) return 0;
  const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
  const v = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / (arr.length - 1);
  return Math.sqrt(v);
}

/**
 * 在某个评估点（分时K线或最新实时价）上计算指标与候选信号。
 * 只负责“这一刻是否满足触发条件”，是否已有持仓/冷却由 simulate 处理。
 */
export function evaluatePoint({ price, vwap, time, todayHigh, todayLow, prevClose, recent, quote, cfg }) {
  const base = { metrics: null, candidate: null, suppressedReason: null };
  if (!(price > 0) || !(vwap > 0)) return base;

  const devs = recent.filter((b) => b.avg > 0 && b.close > 0).slice(-30).map((b) => b.close - b.avg);
  const dev = price - vwap;
  const devPct = (dev / vwap) * 100;
  const rawSigma = stdev(devs);
  // 波动率下限：至少 2 分钱或价格的 0.1%，避免成交清淡时噪声触发
  const sigma = Math.max(rawSigma, Math.max(2 * TICK, price * DEFAULTS.sigmaFloorPct));
  const z = dev / sigma;

  const limitUp = quote?.limitUp > 0 ? quote.limitUp : round2(quote?.preClose * 1.1);
  const limitDown = quote?.limitDown > 0 ? quote.limitDown : round2(quote?.preClose * 0.9);

  const feeRef = roundTripFees(price, price, cfg.lotSize, cfg);
  const feesPerShare = feeRef.perShare;
  const minProfitPerShare = price * cfg.minProfitPct;

  const metrics = {
    price,
    vwap: round2(vwap),
    vwapRaw: vwap,
    dev: round2(dev),
    devPct: Number(devPct.toFixed(2)),
    sigma: Number(sigma.toFixed(4)),
    z: Number(z.toFixed(2)),
    todayHigh,
    todayLow,
    prevClose: prevClose ?? null,
    feesPerShare: Number(feesPerShare.toFixed(4)),
    minProfitPerShare: Number(minProfitPerShare.toFixed(4)),
    minMovePerShare: Number((feesPerShare + minProfitPerShare).toFixed(4)),
    // 观察价：既要偏离 1.5σ，又要价差足以覆盖费用+最低净利
    watchBuy: floor2(vwap - Math.max(DEFAULTS.zThreshold * sigma, feesPerShare + minProfitPerShare)),
    watchSell: ceil2(vwap + Math.max(DEFAULTS.zThreshold * sigma, feesPerShare + minProfitPerShare)),
    limitUp,
    limitDown,
    nearLimitUp: limitUp > 0 && price >= limitUp - 0.02,
    nearLimitDown: limitDown > 0 && price <= limitDown + 0.02,
  };

  if (!inSignalWindow(time)) return { metrics, candidate: null, suppressedReason: null };

  if (z <= -DEFAULTS.zThreshold) {
    // 低吸（正T）：价格显著低于分时均价，且已从日内低点回升 1 分钱企稳，不再创新低
    if (price <= limitDown + 0.02) return { metrics, candidate: null, suppressedReason: '价格接近跌停，不抄底' };
    const stabilized = price >= todayLow + TICK - 1e-9 && (prevClose == null || price >= prevClose - 1e-9);
    const target = round2(vwap);
    if (!stabilized) {
      return { metrics, candidate: null, suppressedReason: '尚未止跌企稳（未从今日低点回升 1 分钱或仍在创新低）' };
    }
    if (target - price < 2 * TICK - 1e-9) {
      return { metrics, candidate: null, suppressedReason: '距分时均价的目标空间不足 2 分钱' };
    }
    const fees = roundTripFees(price, target, cfg.lotSize, cfg);
    const spread = target - price;
    const netPerShare = spread - fees.perShare;
    if (netPerShare < cfg.minProfitPct * price - 1e-9) {
      return {
        metrics,
        candidate: null,
        suppressedReason: `到均价的目标价差 ${spread.toFixed(2)} 元/股扣费后净利 ${netPerShare.toFixed(4)} 元/股，低于最低要求 ${(cfg.minProfitPct * price).toFixed(4)} 元/股`,
      };
    }
    const stop = Math.max(round2(todayLow - TICK), limitDown);
    const reasons = [
      `当前价 ${price.toFixed(2)} 低于分时均价 ${metrics.vwap}，偏离 ${metrics.devPct.toFixed(2)}%（${Math.abs(z).toFixed(1)}σ，达到 ${DEFAULTS.zThreshold}σ 阈值）`,
      `已从今日低点 ${todayLow.toFixed(2)} 回升企稳（不低于前一根分时价）`,
      `反弹目标看分时均价 ${target.toFixed(2)}，价差 ${spread.toFixed(2)} 元/股`,
      `一买一卖费用约 ${fees.total.toFixed(2)} 元（${fees.perShare.toFixed(4)} 元/股），扣费后净赚约 ${(netPerShare * cfg.lotSize).toFixed(2)} 元（${netPerShare.toFixed(3)} 元/股）`,
    ];
    if (cfg.lotSize <= 200) reasons.push('提示：每次做T股数较少，最低佣金摊薄后成本偏高');
    return {
      metrics,
      candidate: buildSignal({ side: 'buy', time, price, target, stop, fees, netPerShare, reasons, cfg }),
      suppressedReason: null,
    };
  }

  if (z >= DEFAULTS.zThreshold) {
    // 高抛（反T）：价格显著高于分时均价，且已从日内高点回落 1 分钱滞涨
    if (price >= limitUp - 0.02) return { metrics, candidate: null, suppressedReason: '价格接近涨停，不追高' };
    const stalled = todayHigh - price >= TICK - 1e-9 && (prevClose == null || price <= prevClose + 1e-9);
    const target = round2(vwap);
    if (!stalled) {
      return { metrics, candidate: null, suppressedReason: '尚未滞涨回落（未从今日高点回落 1 分钱或仍在创新高）' };
    }
    if (price - target < 2 * TICK - 1e-9) {
      return { metrics, candidate: null, suppressedReason: '距分时均价的目标空间不足 2 分钱' };
    }
    const fees = roundTripFees(target, price, cfg.lotSize, cfg);
    const spread = price - target;
    const netPerShare = spread - fees.perShare;
    if (netPerShare < cfg.minProfitPct * price - 1e-9) {
      return {
        metrics,
        candidate: null,
        suppressedReason: `到均价的目标价差 ${spread.toFixed(2)} 元/股扣费后净利 ${netPerShare.toFixed(4)} 元/股，低于最低要求 ${(cfg.minProfitPct * price).toFixed(4)} 元/股`,
      };
    }
    const stop = Math.min(round2(todayHigh + TICK), limitUp);
    const reasons = [
      `当前价 ${price.toFixed(2)} 高于分时均价 ${metrics.vwap}，偏离 +${metrics.devPct.toFixed(2)}%（+${z.toFixed(1)}σ，达到 ${DEFAULTS.zThreshold}σ 阈值）`,
      `已从今日高点 ${todayHigh.toFixed(2)} 回落滞涨（不高于前一根分时价）`,
      `回补目标看分时均价 ${target.toFixed(2)}，价差 ${spread.toFixed(2)} 元/股`,
      `一卖一买费用约 ${fees.total.toFixed(2)} 元（${fees.perShare.toFixed(4)} 元/股），扣费后净赚约 ${(netPerShare * cfg.lotSize).toFixed(2)} 元（${netPerShare.toFixed(3)} 元/股）`,
    ];
    if (cfg.lotSize <= 200) reasons.push('提示：每次做T股数较少，最低佣金摊薄后成本偏高');
    return {
      metrics,
      candidate: buildSignal({ side: 'sell', time, price, target, stop, fees, netPerShare, reasons, cfg }),
      suppressedReason: null,
    };
  }

  return { metrics, candidate: null, suppressedReason: null };
}

function buildSignal({ side, time, price, target, stop, fees, netPerShare, reasons, cfg }) {
  const isBuy = side === 'buy';
  const signal = {
    side,
    // 正T：先买后卖底仓；反T：先卖底仓后买回
    strategy: isBuy ? '正T（低吸后高抛底仓）' : '反T（高抛底仓后低吸买回）',
    actionLabel: isBuy ? '买入参考' : '卖出参考',
    time,
    price: round2(price),
    target,
    stop,
    spreadPerShare: round2(isBuy ? target - price : price - target),
    fees,
    netPerShare: Number(netPerShare.toFixed(4)),
    netTotal: Number((netPerShare * cfg.lotSize).toFixed(2)),
    lotSize: cfg.lotSize,
    outcome: 'active', // active 跟踪中 / target 已达目标 / stop 已触止损 / expired 收盘未达目标
    exitTime: null,
    exitPrice: null,
    reasons,
  };
  if (isBuy) {
    signal.howTo = `先以约 ${signal.price.toFixed(2)} 元买入 ${cfg.lotSize} 股，待反弹到 ${target.toFixed(2)} 元附近时，从底仓卖出同样 ${cfg.lotSize} 股（当日买入的股份不能当日卖出）`;
  } else {
    signal.howTo = `先以约 ${signal.price.toFixed(2)} 元从底仓卖出 ${cfg.lotSize} 股，待回落到 ${target.toFixed(2)} 元附近再买回 ${cfg.lotSize} 股`;
  }
  return signal;
}

function gapMinutes(t1, t2) {
  return toMinutes(t2) - toMinutes(t1);
}

function lastOfSide(signals, side) {
  for (let i = signals.length - 1; i >= 0; i--) if (signals[i].side === side) return signals[i];
  return null;
}

function isCooldownBlocked(signals, cand) {
  const last = lastOfSide(signals, cand.side);
  if (!last) return false;
  const gap = gapMinutes(last.time, cand.time);
  if (gap < 0 || gap >= COOLDOWN_MIN) return false;
  const improved =
    cand.side === 'buy'
      ? cand.price <= last.price - COOLDOWN_IMPROVE + 1e-9
      : cand.price >= last.price + COOLDOWN_IMPROVE - 1e-9;
  return !improved;
}

// 用一根K线的高低价检查持仓信号是否触及目标或止损（保守起见先判止损）
function applyBarToActive(active, bar) {
  if (active.side === 'buy') {
    if (bar.low <= active.stop + 1e-9) {
      return { outcome: 'stop', exitTime: bar.time, exitPrice: active.stop };
    }
    if (bar.high >= active.target - 1e-9) {
      return { outcome: 'target', exitTime: bar.time, exitPrice: active.target };
    }
  } else {
    if (bar.high >= active.stop - 1e-9) {
      return { outcome: 'stop', exitTime: bar.time, exitPrice: active.stop };
    }
    if (bar.low <= active.target + 1e-9) {
      return { outcome: 'target', exitTime: bar.time, exitPrice: active.target };
    }
  }
  return null;
}

/**
 * 回放分时数据并维护信号生命周期：
 * 同一时间只有一个跟踪中的信号；触止损后该方向需等价格回到均价另一侧才允许再次提示；
 * 同方向 15 分钟冷却；单方向每天最多 MAX_SIGNALS_PER_SIDE 次。
 * 返回 { signals, active, blocked, counts, lastClosed }（信号对象会被原地更新 outcome）。
 */
export function simulate(bars, quote, cfg, { minBars = 8 } = {}) {
  cfg = cfg || normalizeConfig({ lotSize: 1000 });
  const signals = [];
  let active = null;
  let lastClosed = null;
  const blocked = { buy: false, sell: false };
  const counts = { buy: 0, sell: 0 };
  let dayHigh = 0;
  let dayLow = Infinity;

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    dayHigh = Math.max(dayHigh, b.high || b.close);
    dayLow = Math.min(dayLow, b.low || b.close);

    // 1. 先处理已跟踪信号的止盈/止损
    if (active) {
      const closed = applyBarToActive(active, b);
      if (closed) {
        active.outcome = closed.outcome;
        active.exitTime = closed.exitTime;
        active.exitPrice = closed.exitPrice;
        lastClosed = active;
        if (closed.outcome === 'stop') blocked[active.side] = true;
        active = null;
      } else if (b.time >= EXPIRY_TIME) {
        active.outcome = 'expired';
        active.exitTime = b.time;
        active.exitPrice = b.close;
        lastClosed = active;
        active = null;
      }
    }

    // 2. 止损后等待价格回到均价另一侧“解禁”
    if (blocked.buy && b.close > b.avg) blocked.buy = false;
    if (blocked.sell && b.close < b.avg) blocked.sell = false;

    if (i + 1 < minBars || active) continue;

    const prevClose = i > 0 ? bars[i - 1].close : null;
    const { candidate } = evaluatePoint({
      price: b.close,
      vwap: b.avg,
      time: b.time,
      todayHigh: dayHigh,
      todayLow: dayLow,
      prevClose,
      recent: bars.slice(Math.max(0, i - 29), i + 1),
      quote,
      cfg,
    });
    if (!candidate) continue;
    if (blocked[candidate.side]) continue;
    if (counts[candidate.side] >= MAX_SIGNALS_PER_SIDE) continue;
    if (isCooldownBlocked(signals, candidate)) continue;

    counts[candidate.side] += 1;
    signals.push(candidate);
    active = candidate;
  }

  return { signals, active, blocked, counts, lastClosed, dayHigh, dayLow };
}

// 兼容旧测试：只返回当日信号列表
export function scanDay(bars, quote, cfg, opts) {
  return simulate(bars, quote, cfg, opts).signals;
}

/**
 * 综合评估：返回市场状态、当前操作建议、今日信号列表和关键价位。
 */
export function evaluate({ quote, intraday, status, rawConfig, now }) {
  const cfg = normalizeConfig(rawConfig);
  const configErrors = validateConfig(cfg);

  const series = (intraday?.series || []).filter((b) => b.date === quote.dataDate);
  const lastBar = series[series.length - 1] || null;

  // 分时均价：优先用实时成交额/成交量精确计算，其次行情接口给的均价，再其次分时最后一根均价
  let vwap = 0;
  if (quote.amount > 0 && quote.volume > 0) {
    vwap = quote.amount / (quote.volume * 100);
  } else if (quote.avgPrice > 0) {
    vwap = quote.avgPrice;
  } else if (lastBar?.avg > 0) {
    vwap = lastBar.avg;
  }

  const todayHigh = Math.max(quote.high || 0, ...series.map((b) => b.high || b.close));
  const todayLow = Math.min(quote.low || Infinity, ...series.map((b) => b.low || b.close));
  const price = quote.price;

  const validCfg = configErrors.length === 0;
  const baseFees = validCfg ? roundTripFees(price, price, cfg.lotSize, cfg) : null;

  // 回放当日分时，得到状态机
  let sim = series.length > 0 && validCfg
    ? simulate(series, quote, cfg)
    : { signals: [], active: null, blocked: { buy: false, sell: false }, counts: { buy: 0, sell: 0 }, lastClosed: null, dayHigh: quote.high, dayLow: quote.low };

  const quoteTimeHHMM = (quote.dataTime || '').slice(11, 16) || now.time.slice(0, 5);
  let signals = sim.signals;
  let active = sim.active;
  let lastClosed = sim.lastClosed;

  // 实时价（最新 tick）再推进一步状态机
  let metrics = null;
  let candidate = null;
  let suppressedReason = null;
  let exitAlert = null;

  if (series.length > 0 && vwap > 0 && validCfg) {
    // 用实时 tick 更新当日高低（可能已超出最后一根分时K线）
    const liveHigh = Math.max(todayHigh, quote.high || 0, price);
    const liveLow = Math.min(todayLow, quote.low || Infinity, price);
    // 实时价若已进入新的一分钟，前一根是最后一根分时K线；否则是倒数第二根
    let livePrevClose = null;
    if (lastBar && quoteTimeHHMM > lastBar.time) livePrevClose = lastBar.close;
    else if (series.length >= 2) livePrevClose = series[series.length - 2].close;
    const { metrics: m, candidate: c, suppressedReason: sr } = evaluatePoint({
      price,
      vwap,
      time: quoteTimeHHMM,
      todayHigh: liveHigh,
      todayLow: liveLow,
      prevClose: livePrevClose,
      recent: series.slice(-30),
      quote,
      cfg,
    });
    // 若最后一根K线与实时价时间相同，指标直接以实时价为准即可
    metrics = m;
    suppressedReason = sr;

    // 止损后回到均价另一侧解禁
    if (sim.blocked.buy && price > vwap) sim.blocked.buy = false;
    if (sim.blocked.sell && price < vwap) sim.blocked.sell = false;

    if (active) {
      // 实时价触及目标或止损
      const hitTarget = active.side === 'buy' ? price >= active.target - 1e-9 : price <= active.target + 1e-9;
      const hitStop = active.side === 'buy' ? price <= active.stop + 1e-9 : price >= active.stop - 1e-9;
      if (hitStop) {
        active.outcome = 'stop';
        active.exitTime = quoteTimeHHMM;
        active.exitPrice = price;
        lastClosed = active;
        sim.blocked[active.side] = true;
        active = null;
      } else if (hitTarget) {
        active.outcome = 'target';
        active.exitTime = quoteTimeHHMM;
        active.exitPrice = price;
        lastClosed = active;
        exitAlert = active;
        active = null;
      } else if (quoteTimeHHMM >= EXPIRY_TIME) {
        active.outcome = 'expired';
        active.exitTime = quoteTimeHHMM;
        active.exitPrice = price;
        lastClosed = active;
        active = null;
      }
      // 注意：最后一根分时K线可能已经收进触发点，时间相同且未触目标/止损时继续跟踪即可
    }

    if (active) {
      active.ongoing = true;
    } else {
      // 没有跟踪中的信号：看实时价是否触发新信号（同一时刻只处理一个信号周期）
      const timeMatchesLastBar = lastBar && quoteTimeHHMM === lastBar.time;
      // 如果回放已经把最后一根K线的信号建立了，active 不会为空，这里不会重复
      if (!exitAlert && c && !sim.blocked[c.side] && sim.counts[c.side] < MAX_SIGNALS_PER_SIDE && !isCooldownBlocked(signals, c)) {
        // 若刚在最后一根分时K线同一分钟触发过，直接沿用
        if (timeMatchesLastBar && lastClosed && lastClosed.time === quoteTimeHHMM) {
          // 不会走到这里（active 会存在或已平仓）
        } else {
          countsInc(sim.counts, c.side);
          signals = [...signals, c];
          active = c;
          candidate = c;
        }
      }
    }
  }

  // 最近 3 分钟内刚达目标价，且现价仍在目标附近：给“止盈/回补”提示
  if (!active && !exitAlert && lastClosed && lastClosed.outcome === 'target' && lastClosed.exitTime) {
    const gap = gapMinutes(lastClosed.exitTime, quoteTimeHHMM);
    const nearTarget =
      lastClosed.side === 'buy' ? price >= lastClosed.target - TICK - 1e-9 : price <= lastClosed.target + TICK + 1e-9;
    if (gap >= 0 && gap <= 3 && nearTarget) exitAlert = lastClosed;
  }

  // 指标 & 关键价位（即使休市/未配置也展示）
  if (!metrics && vwap > 0) {
    metrics = {
      price,
      vwap: round2(vwap),
      vwapRaw: vwap,
      dev: round2(price - vwap),
      devPct: Number((((price - vwap) / vwap) * 100).toFixed(2)),
      sigma: null,
      z: null,
      todayHigh,
      todayLow,
      prevClose: null,
      feesPerShare: baseFees ? Number(baseFees.perShare.toFixed(4)) : null,
      minProfitPerShare: Number((price * cfg.minProfitPct).toFixed(4)),
      minMovePerShare: baseFees ? Number((baseFees.perShare + price * cfg.minProfitPct).toFixed(4)) : null,
      watchBuy: null,
      watchSell: null,
      limitUp: quote.limitUp,
      limitDown: quote.limitDown,
      nearLimitUp: false,
      nearLimitDown: false,
    };
  }

  let feeInfo = null;
  if (baseFees) {
    feeInfo = {
      lotSize: cfg.lotSize,
      roundTripTotal: Number(baseFees.total.toFixed(2)),
      perShare: Number(baseFees.perShare.toFixed(4)),
      breakEvenPct: Number(((baseFees.perShare / price) * 100).toFixed(2)),
      commissionRate: cfg.commissionRate,
      minCommission: cfg.minCommission,
      stampDutyRate: cfg.stampDutyRate,
      transferFeeRate: cfg.transferFeeRate,
    };
  }

  const costInfo = buildCostInfo({ cfg, active, lastClosed, quote });
  const levels = {
    preClose: quote.preClose,
    open: quote.open,
    high: todayHigh || quote.high,
    low: todayLow || quote.low,
    vwap: vwap > 0 ? round2(vwap) : null,
    vwapRaw: vwap > 0 ? Number(vwap.toFixed(4)) : null,
    limitUp: quote.limitUp,
    limitDown: quote.limitDown,
    watchBuy: metrics?.watchBuy ?? null,
    watchSell: metrics?.watchSell ?? null,
  };

  const publicSignals = signals.map((s) => ({ ...s, historical: !status.tradable }));
  const base = {
    status: status.code,
    statusLabel: status.label,
    statusDetail: status.detail,
    tradable: status.tradable,
    metrics,
    levels,
    feeInfo,
    costInfo,
    signals: publicSignals,
    signalNote: status.tradable ? '今日盘中按规则已触发的信号' : '以下为按本页规则对当日分时数据的回放，仅供核对规则，不是实时建议',
    configErrors,
  };

  if (configErrors.length > 0) {
    return {
      ...base,
      recommendation: {
        action: 'need_config',
        title: '请先完善参数',
        message: configErrors.join('；'),
      },
    };
  }

  if (series.length === 0 || !(vwap > 0)) {
    return {
      ...base,
      recommendation: {
        action: 'wait',
        title: status.tradable ? '分时数据不足，暂不生成信号' : status.label,
        message: status.tradable ? '正在等待分时数据，稍后自动刷新' : status.detail,
      },
    };
  }

  if (!status.tradable) {
    return {
      ...base,
      recommendation: {
        action: 'none',
        title: `${status.label}，不生成实时信号`,
        message: status.detail,
        hint: buildWaitHint(metrics),
      },
    };
  }

  if (exitAlert) {
    return {
      ...base,
      recommendation: buildExitRecommendation({ sig: exitAlert, price, cfg }),
    };
  }

  if (active) {
    const s = { ...active };
    return {
      ...base,
      recommendation: {
        action: active.side === 'buy' ? 'buy' : 'sell',
        title: `${active.actionLabel}（${active.strategy}）`,
        signal: s,
        message: buildActiveMessage({ sig: active, price, quoteTimeHHMM }),
      },
    };
  }

  if (candidate) {
    return {
      ...base,
      recommendation: {
        action: candidate.side === 'buy' ? 'buy' : 'sell',
        title: `${candidate.actionLabel}（${candidate.strategy}）`,
        signal: candidate,
        message: candidate.howTo,
      },
    };
  }

  return {
    ...base,
    recommendation: {
      action: 'wait',
      title: '观望，暂未到做T参考点',
      message: buildWaitMessage({ metrics, cfg, suppressedReason, time: quoteTimeHHMM, blocked: sim.blocked, counts: sim.counts }),
      suppressedReason,
      hint: buildWaitHint(metrics),
    },
  };
}

function countsInc(counts, side) {
  counts[side] = (counts[side] || 0) + 1;
}

function buildActiveMessage({ sig, price, quoteTimeHHMM }) {
  const parts = [];
  if (sig.side === 'buy') {
    if (price <= sig.price + 0.02) {
      parts.push(sig.howTo + '。');
    } else {
      parts.push(`此前 ${sig.time} 在 ${sig.price.toFixed(2)} 元出现低吸信号，当前价 ${price.toFixed(2)} 已高于参考价，不宜追高，等待回落到 ${sig.price.toFixed(2)} 元附近再考虑。`);
    }
    parts.push(`目标 ${sig.target.toFixed(2)} 元，止损参考 ${sig.stop.toFixed(2)} 元。`);
  } else {
    if (price >= sig.price - 0.02) {
      parts.push(sig.howTo + '。');
    } else {
      parts.push(`此前 ${sig.time} 在 ${sig.price.toFixed(2)} 元出现高抛信号，当前价 ${price.toFixed(2)} 已低于参考价，不宜追卖，等待反弹到 ${sig.price.toFixed(2)} 元附近再考虑。`);
    }
    parts.push(`回补目标 ${sig.target.toFixed(2)} 元，止损参考 ${sig.stop.toFixed(2)} 元（涨破则回补）。`);
  }
  if (quoteTimeHHMM >= '14:45') {
    parts.push('临近收盘，若未达目标请在 15:00 前自行决定是否平仓，避免做T变加仓/减仓。');
  }
  return parts.join('');
}

function buildExitRecommendation({ sig, price, cfg }) {
  const isBuy = sig.side === 'buy';
  const sigCopy = { ...sig, exitPrice: price };
  if (isBuy) {
    return {
      action: 'take_profit',
      title: '已到反弹目标价，卖出底仓完成正T',
      signal: sigCopy,
      message: `此前 ${sig.time} 在 ${sig.price.toFixed(2)} 元低吸的 ${sig.lotSize} 股，现价 ${price.toFixed(2)} 已到目标 ${sig.target.toFixed(2)} 元附近：从底仓卖出同样 ${sig.lotSize} 股即可完成正T，预计扣费后净赚约 ¥${Number((sig.netPerShare * sig.lotSize).toFixed(2))} 元。若继续看涨，也可只卖出做T部分。`,
    };
  }
  return {
    action: 'buyback',
    title: '已回落到目标价，买回完成反T',
    signal: sigCopy,
    message: `此前 ${sig.time} 在 ${sig.price.toFixed(2)} 元高抛的 ${sig.lotSize} 股，现价 ${price.toFixed(2)} 已回落到目标 ${sig.target.toFixed(2)} 元附近：买回同样 ${sig.lotSize} 股即可完成反T，预计扣费后净赚约 ¥${Number((sig.netPerShare * sig.lotSize).toFixed(2))} 元。`,
  };
}

function buildWaitHint(metrics) {
  if (!metrics || metrics.watchBuy == null) return null;
  return {
    watchBuy: metrics.watchBuy,
    watchSell: metrics.watchSell,
    minMovePerShare: metrics.minMovePerShare,
    note: `做T价差需覆盖约 ${metrics.minMovePerShare.toFixed(3)} 元/股（一买一卖费用 + 最低净利），且偏离分时均价达到 1.5σ`,
  };
}

function buildWaitMessage({ metrics, suppressedReason, time, blocked, counts }) {
  if (!metrics) return '等待更多分时数据';
  if (blocked && blocked.buy && blocked.sell) {
    return '此前信号已触发止损，当前等待价格重新站回分时均价再评估，不重复抄底/追高。';
  }
  if (time > EXPIRY_TIME || time < '09:35' || (time > '11:25' && time < '13:05') || time > '14:40') {
    if (time > '14:40' && time <= '15:00') return '已过 14:40，尾盘不再提示新做T信号。';
    if (time > '11:25' && time < '13:05') return '午间休市，13:05 后恢复监测。';
    if (time < '09:35') return '开盘前 5 分钟波动较大，9:35 后开始给出信号。';
  }
  const z = metrics.z;
  const thr = DEFAULTS.zThreshold;
  if (blocked && blocked.buy && z <= -thr) {
    return `价格低于均价 ${Math.abs(z).toFixed(1)}σ，但此前低吸信号已止损，需等价格重新站回分时均价 ${metrics.vwap.toFixed(2)} 元上方才再次评估。`;
  }
  if (blocked && blocked.sell && z >= thr) {
    return `价格高于均价 ${z.toFixed(1)}σ，但此前高抛信号已止损，需等价格回落到分时均价 ${metrics.vwap.toFixed(2)} 元下方才再次评估。`;
  }
  if (suppressedReason) return `偏离已达阈值，但${suppressedReason}，暂不提示。`;
  if (z > -thr && z < thr) {
    const sideNotes = [];
    if (counts && counts.buy >= MAX_SIGNALS_PER_SIDE) sideNotes.push('低吸');
    if (counts && counts.sell >= MAX_SIGNALS_PER_SIDE) sideNotes.push('高抛');
    return `当前价 ${metrics.price.toFixed(2)} 距分时均价 ${metrics.vwap.toFixed(2)} ${metrics.dev >= 0 ? '+' : ''}${metrics.devPct.toFixed(2)}%（${z.toFixed(1)}σ），偏离不足 ${thr}σ，不在做T参考区。低吸观察价 ${metrics.watchBuy.toFixed(2)}，高抛观察价 ${metrics.watchSell.toFixed(2)}。${sideNotes.length ? `今日${sideNotes.join('、')}信号已达上限。` : ''}`;
  }
  if (z <= -thr) return '价格低于均价但尚未出现止跌企稳（需从今日低点回升 1 分钱且不再创新低），不抄底。';
  return '价格高于均价但尚未出现滞涨回落（需从今日高点回落 1 分钱且不再创新高），不追高。';
}

function buildCostInfo({ cfg, active, lastClosed, quote }) {
  if (!(cfg.position > 0) || !(cfg.costPrice > 0)) return null;
  const base = {
    position: cfg.position,
    costPrice: cfg.costPrice,
    marketValue: Number((cfg.position * quote.price).toFixed(2)),
    floatingPnl: Number(((quote.price - cfg.costPrice) * cfg.position).toFixed(2)),
    floatingPct: Number((((quote.price - cfg.costPrice) / cfg.costPrice) * 100).toFixed(2)),
  };
  const ref = active || lastClosed;
  if (!ref) return base;
  const netProfit = ref.netPerShare * cfg.lotSize;
  const newCost = (cfg.position * cfg.costPrice - netProfit) / cfg.position;
  return {
    ...base,
    tNetProfit: Number(netProfit.toFixed(2)),
    newCostPrice: Number(newCost.toFixed(3)),
    note: active
      ? '按当前跟踪中信号的目标价完成一次做T后的估算'
      : '按今日最近一次已完成信号的目标价估算，非实际成交',
  };
}
