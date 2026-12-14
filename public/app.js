/* 方正科技 600601 做T盯盘前端 */
import { buildStaticSnapshot } from './live-data.js';

(function () {
  'use strict';

  const STORAGE_KEY = 'dt600601.settings.v1';
  const params = new URLSearchParams(location.search);
  // GitHub Pages / 任何纯静态托管：没有 Node 服务，由浏览器直接取行情。
  // 本地也可以用 ?static=1 强制走静态模式做验证。
  const STATIC_MODE =
    params.get('static') === '1' ||
    location.protocol === 'file:' ||
    /(^|\.)github\.io$/i.test(location.hostname);
  const $ = (id) => document.getElementById(id);

  const state = {
    lastGood: null,
    lastError: null,
    timer: null,
    chart: null,
  };

  // ---------- 工具 ----------
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const fmt = (n, d = 2) => (n == null || !Number.isFinite(Number(n)) ? '--' : Number(n).toFixed(d));
  const signed = (n, d = 2) => {
    if (n == null || !Number.isFinite(Number(n))) return '--';
    const v = Number(n);
    return `${v > 0 ? '+' : ''}${v.toFixed(d)}`;
  };
  const clsBySign = (n) => (n > 0 ? 'up' : n < 0 ? 'down' : 'flat');

  function fmtVol(hands) {
    if (!hands) return '--';
    if (hands >= 10000) return `${(hands / 10000).toFixed(2)} 万手`;
    return `${Math.round(hands)} 手`;
  }
  function fmtAmount(yuan) {
    if (!yuan) return '--';
    if (yuan >= 1e8) return `${(yuan / 1e8).toFixed(2)} 亿`;
    if (yuan >= 1e4) return `${(yuan / 1e4).toFixed(0)} 万`;
    return `${yuan.toFixed(0)} 元`;
  }
  const pad2 = (n) => String(n).padStart(2, '0');

  // ---------- 参数存取 ----------
  function readSettings() {
    const raw = localStorage.getItem(STORAGE_KEY);
    let saved = {};
    try {
      saved = raw ? JSON.parse(raw) : {};
    } catch {
      saved = {};
    }
    return {
      lot: saved.lot ?? '',
      position: saved.position ?? '',
      cost: saved.cost ?? '',
      commRate: saved.commRate ?? '2.5',
      minComm: saved.minComm ?? '5',
    };
  }

  function applySettingsToInputs(s) {
    $('inLot').value = s.lot;
    $('inPosition').value = s.position;
    $('inCost').value = s.cost;
    $('inCommRate').value = s.commRate;
    $('inMinComm').value = s.minComm;
  }

  function settingsFromInputs() {
    return {
      lot: $('inLot').value.trim(),
      position: $('inPosition').value.trim(),
      cost: $('inCost').value.trim(),
      commRate: $('inCommRate').value.trim(),
      minComm: $('inMinComm').value.trim(),
    };
  }

  function buildQuery(s) {
    const q = new URLSearchParams();
    if (s.lot !== '') q.set('lot', s.lot);
    if (s.position !== '') q.set('position', s.position);
    if (s.cost !== '') q.set('cost', s.cost);
    if (s.commRate !== '') q.set('commRate', s.commRate);
    if (s.minComm !== '') q.set('minComm', s.minComm);
    return q.toString();
  }

  // ---------- 顶部状态 ----------
  function setPill(code, label) {
    const pill = $('statusPill');
    pill.className = `pill pill-${code}`;
    $('statusLabel').textContent = label;
  }

  function showBanner(text, kind = 'error') {
    const el = $('banner');
    if (!text) {
      el.className = 'banner hidden';
      el.textContent = '';
      return;
    }
    el.className = `banner ${kind === 'warn' ? 'warn' : ''}`;
    el.textContent = text;
  }

  // ---------- 渲染主流程 ----------
  function render(data) {
    state.lastGood = data;
    state.lastError = null;
    const { quote, evaluation: ev } = data;

    const statusCode = ev.tradable ? 'trading' : ev.status === 'stale' ? 'stale' : ev.status;
    setPill(statusCode, ev.statusLabel);
    $('statusDetail').textContent = ev.statusDetail;
    $('quoteTime').textContent = quote.dataTime || '--';
    $('fetchTime').textContent = data.fetchedAtShanghai || '--';

    // 价格
    const priceEl = $('price');
    priceEl.textContent = fmt(quote.price);
    priceEl.className = `price ${clsBySign(quote.change)}`;
    $('change').textContent = signed(quote.change);
    $('change').className = `change ${clsBySign(quote.change)}`;
    $('changePct').textContent = `${signed(quote.changePct)}%`;
    $('changePct').className = `pct ${clsBySign(quote.changePct)}`;
    $('qOpen').textContent = fmt(quote.open);
    $('qPreClose').textContent = fmt(quote.preClose);
    $('qHigh').textContent = fmt(quote.high);
    $('qLow').textContent = fmt(quote.low);
    $('qSource').textContent = quote.source;
    $('quoteTime').textContent = quote.dataTime || '--';
    document.querySelector('.quote-card').classList.remove('stale-data');

    if (data.warnings && data.warnings.length) showBanner(data.warnings.join('；'), 'warn');
    else showBanner('');

    renderRecommendation(ev);
    renderLevels(ev);
    renderStats(quote, ev);
    renderCost(ev);
    renderSignals(ev);
    renderChart(data);
  }

  function renderError(err) {
    state.lastError = err;
    const msg = err && err.message ? err.message : '网络异常';
    setPill('error', '行情连接失败');
    $('statusDetail').textContent = '实时行情中断，已暂停信号展示';
    showBanner(`行情获取失败：${msg}。页面未使用任何模拟数据，将自动重试。`, 'error');
    document.querySelector('.quote-card').classList.add('stale-data');

    const card = $('recCard');
    card.className = 'card rec-card rec-warn';
    $('recBadge').textContent = '行情异常';
    $('recBody').innerHTML = `
      <div class="rec-title">行情连接失败，暂停信号展示</div>
      <p class="rec-message">${esc(msg)}</p>
      <p class="rec-footnote">${state.lastGood ? `下方仍保留上次成功获取的数据（行情时间 ${esc(state.lastGood.quote.dataTime)}），已过期，不能作为当前交易依据。` : '尚未成功获取到行情。'}正在自动重试…</p>`;
  }

  function renderRecommendation(ev) {
    const card = $('recCard');
    const rec = ev.recommendation || {};
    const action = rec.action || 'wait';
    const isExit = action === 'take_profit' || action === 'buyback';
    const cls =
      action === 'buy' || action === 'buyback' ? 'rec-buy' :
      action === 'sell' || action === 'take_profit' ? 'rec-sell' :
      action === 'wait' ? 'rec-wait' :
      action === 'none' ? 'rec-none' : 'rec-warn';
    const badge =
      action === 'buy' ? '买点参考' :
      action === 'sell' ? '卖点参考' :
      action === 'take_profit' ? '止盈参考（正T）' :
      action === 'buyback' ? '回补参考（反T）' :
      action === 'wait' ? '观望' :
      action === 'need_config' ? '待完善参数' : ev.statusLabel || '提示';
    card.className = `card rec-card ${cls}`;
    $('recBadge').textContent = badge;

    if (isExit) {
      const s = rec.signal;
      const wasBuy = s.side === 'buy';
      $('recBody').innerHTML = `
        <div class="rec-title">${esc(rec.title)}</div>
        <div class="signal-grid">
          <div class="signal-cell highlight"><span>操作参考价</span><b>${fmt(s.exitPrice)}</b><small>当前价附近</small></div>
          <div class="signal-cell"><span>此前信号</span><b>${fmt(s.price)}</b><small>${wasBuy ? '低吸' : '高抛'} ${esc(s.time)}</small></div>
          <div class="signal-cell"><span>目标价</span><b>${fmt(s.target)}</b><small>${wasBuy ? '反弹卖出目标' : '回落买回目标'}</small></div>
          <div class="signal-cell"><span>预计净利（扣费后）</span><b>¥${fmt(s.netTotal)}</b><small>${fmt(s.netPerShare, 3)} 元/股 × ${s.lotSize} 股</small></div>
          <div class="signal-cell"><span>数量</span><b>${s.lotSize}</b><small>股</small></div>
        </div>
        <p class="rec-message">${esc(rec.message)}</p>
        <p class="rec-footnote">参考信号，不构成投资建议，不保证盈利；实际成交价与费用以券商为准。</p>`;
      return;
    }

    if (action === 'buy' || action === 'sell') {
      const s = rec.signal;
      const isBuy = action === 'buy';
      const ongoing = s.ongoing ? '<span class="ongoing-tag">持续中</span>' : '';
      $('recBody').innerHTML = `
        <div class="rec-title">${esc(rec.title)}${ongoing}</div>
        <div class="signal-grid">
          <div class="signal-cell highlight"><span>${isBuy ? '低吸参考价' : '高抛参考价'}</span><b>${fmt(s.price)}</b><small>触发时间 ${esc(s.time)}</small></div>
          <div class="signal-cell"><span>${isBuy ? '反弹卖出目标' : '回落买回目标'}</span><b>${fmt(s.target)}</b><small>分时均价附近</small></div>
          <div class="signal-cell"><span>${isBuy ? '止损参考（跌破离场）' : '止损参考（涨破回补）'}</span><b>${fmt(s.stop)}</b><small>${isBuy ? '今日低点下方 1 分' : '今日高点上方 1 分'}</small></div>
          <div class="signal-cell"><span>预计净利（扣费后）</span><b>¥${fmt(s.netTotal)}</b><small>${fmt(s.netPerShare, 3)} 元/股 × ${s.lotSize} 股</small></div>
          <div class="signal-cell"><span>做T数量</span><b>${s.lotSize}</b><small>股（一小单：${fmt(s.fees.total)} 元）</small></div>
        </div>
        <p class="rec-message">${esc(rec.message)}</p>
        <ul class="reasons">${(s.reasons || []).map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
        <p class="rec-footnote">参考信号，不构成投资建议，不保证盈利；${isBuy ? '若价格跌破止损参考则视为信号失效' : '若价格涨破止损参考则视为信号失效'}，请结合盘面自行判断。</p>`;
      return;
    }

    const hint = rec.hint
      ? `<div class="rec-hint">${esc(rec.hint.note || '')}${
          rec.hint.watchBuy != null
            ? `<br>低吸观察价 <b class="up">${fmt(rec.hint.watchBuy)}</b> · 高抛观察价 <b class="down">${fmt(rec.hint.watchSell)}</b> · 需覆盖价差约 <b>${fmt(rec.hint.minMovePerShare, 3)}</b> 元/股`
            : ''
        }</div>`
      : '';
    $('recBody').innerHTML = `
      <div class="rec-title">${esc(rec.title || '')}</div>
      <p class="rec-message">${esc(rec.message || '')}</p>
      ${hint}
      <p class="rec-footnote">信号仅基于实时行情按固定规则计算，是参考不是保证。${ev.tradable ? '' : '当前不在可生成实时信号的交易状态。'}</p>`;
  }

  function renderLevels(ev) {
    const lv = ev.levels || {};
    const m = ev.metrics;
    const cells = [
      { label: '低吸观察价', value: lv.watchBuy != null ? fmt(lv.watchBuy) : '--', accent: true },
      { label: '高抛观察价', value: lv.watchSell != null ? fmt(lv.watchSell) : '--', accent: true },
      { label: '分时均价', value: lv.vwap != null ? fmt(lv.vwap) : '--' },
      { label: '相对均价偏离', value: m ? `${signed(m.devPct)}%（${signed(m.z, 1)}σ）` : '--' },
      { label: '今日最高', value: fmt(lv.high) },
      { label: '今日最低', value: fmt(lv.low) },
      { label: '涨停参考', value: fmt(lv.limitUp), cls: 'up' },
      { label: '跌停参考', value: fmt(lv.limitDown), cls: 'down' },
    ];
    $('levelsGrid').innerHTML = cells
      .map((c) => `<div class="kv ${c.accent ? 'accent' : ''}"><span>${c.label}</span><b class="${c.cls || ''}">${c.value}</b></div>`)
      .join('');

    const fee = ev.feeInfo;
    if (fee) {
      const needTicks = Math.ceil((fee.perShare - 1e-9) / 0.01);
      $('feeLine').innerHTML = `每次做T <b>${fee.lotSize}</b> 股：一买一卖总费用约 <b>¥${fmt(fee.roundTripTotal)}</b>，折合 <b>${fmt(fee.perShare, 4)}</b> 元/股（约股价的 ${fmt(fee.breakEvenPct)}%，至少 ${needTicks} 个价位才保本）。<br>信号规则要求扣费后仍有 ≥0.3% 净利才提示。`;
    } else {
      $('feeLine').textContent = '填写「每次做T股数」后计算手续费与保本价差。';
    }
  }

  function renderStats(quote, ev) {
    const cells = [
      { label: '今开', value: fmt(quote.open) },
      { label: '昨收', value: fmt(quote.preClose) },
      { label: '最高', value: fmt(quote.high), cls: 'up' },
      { label: '最低', value: fmt(quote.low), cls: 'down' },
      { label: '成交量', value: fmtVol(quote.volume) },
      { label: '成交额', value: fmtAmount(quote.amount) },
      { label: '换手率', value: quote.turnover ? `${fmt(quote.turnover)}%` : '--' },
      { label: '量比', value: quote.volumeRatio ? fmt(quote.volumeRatio) : '--' },
      { label: '振幅', value: quote.amplitude ? `${fmt(quote.amplitude)}%` : '--' },
      { label: '分时均价', value: ev.levels && ev.levels.vwap != null ? fmt(ev.levels.vwap) : '--' },
    ];
    $('statsGrid').innerHTML = cells
      .map((c) => `<div class="kv"><span>${c.label}</span><b class="${c.cls || ''}">${c.value}</b></div>`)
      .join('');
  }

  function renderCost(ev) {
    const c = ev.costInfo;
    const card = $('costCard');
    if (!c) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');
    const cells = [
      { label: '持仓股数', value: `${c.position} 股` },
      { label: '成本价', value: `${fmt(c.costPrice)} 元` },
      { label: '当前市值', value: `¥${fmt(c.marketValue)}` },
      { label: '浮动盈亏', value: `¥${signed(c.floatingPnl)}（${signed(c.floatingPct)}%）`, cls: clsBySign(c.floatingPnl) },
    ];
    if (c.tNetProfit != null) {
      cells.push({ label: '一次做T净赚估算', value: `¥${fmt(c.tNetProfit)}`, cls: 'up' });
      cells.push({ label: '摊薄后成本估算', value: `${fmt(c.newCostPrice, 3)} 元` });
    }
    $('costBody').innerHTML =
      cells.map((x) => `<div class="kv"><span>${x.label}</span><b class="${x.cls || ''}">${x.value}</b></div>`).join('') +
      (c.note ? `<p class="hint" style="grid-column:1/-1;margin:2px 0 0">${esc(c.note)}</p>` : '');
  }

  function renderSignals(ev) {
    $('signalsTitle').textContent = ev.tradable ? '今日已触发信号' : '信号规则回放（非实时）';
    $('signalsNote').textContent = ev.signalNote || '';
    const list = ev.signals || [];
    if (list.length === 0) {
      $('signalsList').innerHTML = `<p class="placeholder">${
        ev.configErrors && ev.configErrors.length ? '填写参数后显示信号记录' : '当日暂未触发信号（条件未满足不发信号）'
      }</p>`;
      return;
    }
    $('signalsList').innerHTML = list
      .slice()
      .reverse()
      .map((s) => {
        const isBuy = s.side === 'buy';
        const outcomeText =
          s.outcome === 'active' ? '跟踪中' :
          s.outcome === 'target' ? `${s.exitTime || ''} 已达目标` :
          s.outcome === 'stop' ? `${s.exitTime || ''} 已触止损` :
          s.outcome === 'expired' ? `${s.exitTime || ''} 未达目标` : '';
        return `<div class="signal-item ${s.side}">
          <span class="tag">${isBuy ? '买点' : '卖点'}</span>
          <div class="si-main">
            <span>${esc(s.time)}</span>
            <span>参考价 <b>${fmt(s.price)}</b></span>
            <span>目标 <b>${fmt(s.target)}</b></span>
            <span>止损 <b>${fmt(s.stop)}</b></span>
            <span>净利 <b>¥${fmt(s.netTotal)}</b></span>
            ${outcomeText ? `<span class="outcome outcome-${s.outcome}">${esc(outcomeText)}</span>` : ''}
          </div>
          <div class="si-sub">${esc(s.strategy)} · ${s.lotSize} 股 · 价差 ${fmt(s.spreadPerShare)} 元/股 · 扣费后 ${fmt(s.netPerShare, 3)} 元/股</div>
        </div>`;
      })
      .join('');
  }

  // ---------- 分时图（Canvas 手绘，无外部依赖） ----------
  function timeToIndex(t) {
    const [h, m] = t.split(':').map(Number);
    const mins = h * 60 + m;
    if (mins <= 690) return Math.max(0, mins - 570);
    return 120 + Math.min(120, Math.max(0, mins - 780));
  }

  function renderChart(data) {
    const wrap = document.querySelector('.chart-wrap');
    const canvas = $('chart');
    const empty = $('chartEmpty');
    const dpr = window.devicePixelRatio || 1;
    const W = wrap.clientWidth;
    const H = wrap.clientHeight;
    if (W <= 0 || H <= 0) return;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const srcSeries = data.intraday ? data.intraday.series : [];
    const ev = data.evaluation;
    const quote = data.quote;
    if (!srcSeries.length) {
      empty.classList.remove('hidden');
      state.chart = null;
      return;
    }
    empty.classList.add('hidden');

    // 构造绘制点：分时K线 + 最新实时价（若比最后一根K线更新）
    const points = srcSeries.map((b) => ({
      time: b.time,
      price: b.close,
      avg: b.avg,
      high: b.high,
      low: b.low,
      vol: b.vol,
      prevClose: b.close,
    }));
    const qTime = (quote.dataTime || '').slice(11, 16);
    const qVwap = ev.levels && ev.levels.vwapRaw ? ev.levels.vwapRaw : quote.avgPrice;
    if (quote.dataDate === data.intraday.date && qTime >= '09:30' && qTime <= '15:00') {
      const last = points[points.length - 1];
      if (qTime > last.time) {
        points.push({ time: qTime, price: quote.price, avg: qVwap, high: quote.price, low: quote.price, vol: 0, isTick: true });
      } else if (qTime === last.time) {
        last.price = quote.price;
        last.avg = qVwap || last.avg;
        last.high = Math.max(last.high, quote.price);
        last.low = Math.min(last.low, quote.price);
      }
    }

    // 价格范围
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of points) {
      lo = Math.min(lo, p.price, p.avg || p.price, p.low || p.price);
      hi = Math.max(hi, p.price, p.avg || p.price, p.high || p.price);
    }
    if (quote.preClose > 0) {
      lo = Math.min(lo, quote.preClose);
      hi = Math.max(hi, quote.preClose);
    }
    const signals = (ev.signals || []).slice();
    if (ev.recommendation && ev.recommendation.signal) {
      const s = ev.recommendation.signal;
      if (!signals.some((x) => x.time === s.time && x.side === s.side && x.price === s.price)) signals.push(s);
    }
    for (const s of signals) {
      hi = Math.max(hi, s.price, s.target);
      lo = Math.min(lo, s.price, s.target);
    }
    const pad = Math.max((hi - lo) * 0.1, 0.03);
    lo -= pad;
    hi += pad;

    const padL = 6;
    const padR = 56;
    const padT = 14;
    const axisH = 22;
    const volH = 46;
    const gapV = 8;
    const priceH = H - padT - axisH - volH - gapV;
    const plotW = W - padL - padR;
    const xOf = (idx) => padL + (idx / 240) * plotW;
    const yOf = (p) => padT + ((hi - p) / (hi - lo)) * priceH;

    state.chart = { points, padL, plotW, priceH, padT, volH, gapV, axisH, W, H, xOf, yOf, lo, hi };

    // 网格与价格刻度
    ctx.font = '11px -apple-system, "PingFang SC", sans-serif';
    ctx.textBaseline = 'middle';
    const gridLines = 4;
    for (let i = 0; i <= gridLines; i++) {
      const y = padT + (priceH * i) / gridLines;
      const val = hi - ((hi - lo) * i) / gridLines;
      ctx.strokeStyle = 'rgba(255,255,255,0.06)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, y + 0.5);
      ctx.lineTo(padL + plotW, y + 0.5);
      ctx.stroke();
      ctx.fillStyle = '#7f90a6';
      ctx.textAlign = 'left';
      ctx.fillText(val.toFixed(2), padL + plotW + 8, y);
    }

    // 时间刻度
    const ticks = [
      { idx: 0, label: '09:30' },
      { idx: 60, label: '10:30' },
      { idx: 120, label: '11:30/13:00' },
      { idx: 180, label: '14:00' },
      { idx: 240, label: '15:00' },
    ];
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const t of ticks) {
      const x = xOf(t.idx);
      ctx.strokeStyle = 'rgba(255,255,255,0.05)';
      ctx.beginPath();
      ctx.moveTo(x + 0.5, padT);
      ctx.lineTo(x + 0.5, padT + priceH);
      ctx.stroke();
      ctx.fillStyle = '#7f90a6';
      ctx.fillText(t.label, Math.min(Math.max(x, padL + 24), padL + plotW - 24), padT + priceH + 7);
    }

    // 昨收线
    if (quote.preClose > 0) {
      const y = yOf(quote.preClose);
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(140, 160, 188, 0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      ctx.restore();
    }

    // 价格线下渐变填充
    ctx.beginPath();
    points.forEach((p, i) => {
      const x = xOf(timeToIndex(p.time));
      const y = yOf(p.price);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    const lastX = xOf(timeToIndex(points[points.length - 1].time));
    ctx.lineTo(lastX, padT + priceH);
    ctx.lineTo(xOf(timeToIndex(points[0].time)), padT + priceH);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, padT, 0, padT + priceH);
    grad.addColorStop(0, 'rgba(232, 238, 247, 0.14)');
    grad.addColorStop(1, 'rgba(232, 238, 247, 0.01)');
    ctx.fillStyle = grad;
    ctx.fill();

    // 分时均价线
    ctx.beginPath();
    points.forEach((p, i) => {
      const x = xOf(timeToIndex(p.time));
      const y = yOf(p.avg || p.price);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = '#f0b90b';
    ctx.lineWidth = 1.3;
    ctx.stroke();

    // 价格线
    ctx.beginPath();
    points.forEach((p, i) => {
      const x = xOf(timeToIndex(p.time));
      const y = yOf(p.price);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = '#e8eef7';
    ctx.lineWidth = 1.7;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // 最新价圆点
    const last = points[points.length - 1];
    const lx = xOf(timeToIndex(last.time));
    const ly = yOf(last.price);
    ctx.beginPath();
    ctx.arc(lx, ly, 3.4, 0, Math.PI * 2);
    ctx.fillStyle = quote.change >= 0 ? '#f0544f' : '#21b573';
    ctx.fill();

    // 成交量
    const volTop = padT + priceH + gapV + axisH - 6;
    let maxVol = 0;
    for (const p of points) maxVol = Math.max(maxVol, p.vol || 0);
    if (maxVol > 0) {
      const barW = Math.max(1, plotW / 240 - 0.4);
      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        if (!p.vol) continue;
        const prev = i > 0 ? points[i - 1].price : quote.preClose;
        const h = Math.max(1, ((p.vol / maxVol) * (volH - 6)));
        const x = xOf(timeToIndex(p.time));
        ctx.fillStyle = p.price >= prev ? 'rgba(240, 84, 79, 0.55)' : 'rgba(33, 181, 115, 0.55)';
        ctx.fillRect(x - barW / 2, volTop - h, barW, h);
      }
    }

    // 信号标记
    for (const s of signals) {
      const x = xOf(timeToIndex(s.time));
      const y = yOf(s.price);
      const isBuy = s.side === 'buy';
      const color = isBuy ? '#f0544f' : '#21b573';
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = '#0c1117';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      const label = isBuy ? '买' : '卖';
      const ly2 = isBuy ? Math.min(y + 18, padT + priceH - 10) : Math.max(y - 18, padT + 10);
      ctx.font = 'bold 11px -apple-system, "PingFang SC", sans-serif';
      const tw = ctx.measureText(label).width + 8;
      const tx = Math.min(Math.max(x - tw / 2, padL), padL + plotW - tw);
      ctx.fillStyle = color;
      roundRect(ctx, tx, ly2 - 9, tw, 18, 5);
      ctx.fill();
      ctx.fillStyle = '#0b1016';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, tx + tw / 2, ly2);
    }
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  // 图表悬停提示
  function bindChartHover() {
    const canvas = $('chart');
    const tip = $('chartTip');
    canvas.addEventListener('mousemove', (e) => {
      const c = state.chart;
      if (!c) {
        tip.classList.add('hidden');
        return;
      }
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const idx = Math.round(((mx - c.padL) / c.plotW) * 240);
      if (idx < 0 || idx > 240) {
        tip.classList.add('hidden');
        renderChart(state.lastGood);
        return;
      }
      let best = null;
      let bestDist = Infinity;
      for (const p of c.points) {
        const d = Math.abs(timeToIndex(p.time) - idx);
        if (d < bestDist) {
          bestDist = d;
          best = p;
        }
      }
      if (!best || bestDist > 6) {
        tip.classList.add('hidden');
        return;
      }
      renderChart(state.lastGood);
      // 重绘后叠加十字线
      const c2 = state.chart;
      const ctx = canvas.getContext('2d');
      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const x = c2.xOf(timeToIndex(best.time));
      const y = c2.yOf(best.price);
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(255,255,255,0.28)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x + 0.5, c2.padT);
      ctx.lineTo(x + 0.5, c2.padT + c2.priceH);
      ctx.moveTo(c2.padL, y + 0.5);
      ctx.lineTo(c2.padL + c2.plotW, y + 0.5);
      ctx.stroke();
      ctx.restore();
      ctx.beginPath();
      ctx.arc(x, y, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      tip.innerHTML = `<b>${esc(best.time)}</b><br>价格 <b>${fmt(best.price)}</b><br>均价 <b>${fmt(best.avg)}</b>${best.vol ? `<br>成交量 <b>${Math.round(best.vol)}</b> 手` : ''}`;
      tip.classList.remove('hidden');
      const tipW = tip.offsetWidth;
      const left = x + 12 + tipW > c2.W ? x - tipW - 12 : x + 12;
      tip.style.left = `${Math.max(4, left)}px`;
      tip.style.top = `${Math.max(4, Math.min(y - 30, c2.H - 96))}px`;
    });
    canvas.addEventListener('mouseleave', () => {
      tip.classList.add('hidden');
      if (state.lastGood) renderChart(state.lastGood);
    });
  }

  // ---------- 轮询 ----------
  function nextInterval() {
    if (state.lastError) return 5000;
    const ev = state.lastGood && state.lastGood.evaluation;
    if (!ev) return 5000;
    if (ev.tradable) return 3000;
    if (ev.status === 'preopen' || ev.status === 'lunch') return 15000;
    if (ev.status === 'stale') return 5000;
    return 60000;
  }

  function schedule() {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      if (document.hidden) {
        schedule();
        return;
      }
      fetchSnapshot();
    }, nextInterval());
  }

  async function fetchSnapshot() {
    clearTimeout(state.timer);
    const s = readSettings();
    try {
      if (STATIC_MODE) {
        render(await buildStaticSnapshot(s));
        return;
      }
      const res = await fetch(`/api/snapshot?${buildQuery(s)}`, { cache: 'no-store' });
      const data = await res.json().catch(() => ({ ok: false, error: `服务返回异常（HTTP ${res.status}）` }));
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      render(data);
    } catch (err) {
      renderError(err);
    } finally {
      schedule();
    }
  }

  // ---------- 初始化 ----------
  function init() {
    const saved = readSettings();
    applySettingsToInputs(saved);

    $('settingsForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const next = settingsFromInputs();
      if (next.lot !== '' && (!/^\d+$/.test(next.lot) || Number(next.lot) % 100 !== 0)) {
        $('settingsMsg').textContent = '做T股数需为 100 的整数倍';
        return;
      }
      for (const [key, label] of [['position', '持仓股数'], ['cost', '成本价'], ['commRate', '佣金费率'], ['minComm', '最低佣金']]) {
        if (next[key] !== '' && !(Number(next[key]) >= 0)) {
          $('settingsMsg').textContent = `${label}需为不小于 0 的数字`;
          return;
        }
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      $('settingsMsg').textContent = '已保存';
      setTimeout(() => {
        if ($('settingsMsg').textContent === '已保存') $('settingsMsg').textContent = '';
      }, 2500);
      fetchSnapshot();
    });

    bindChartHover();
    if (window.ResizeObserver) {
      let raf = null;
      const ro = new ResizeObserver(() => {
        if (raf) cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => {
          if (state.lastGood) renderChart(state.lastGood);
        });
      });
      ro.observe(document.querySelector('.chart-wrap'));
    } else {
      window.addEventListener('resize', () => state.lastGood && renderChart(state.lastGood));
    }

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) fetchSnapshot();
    });

    fetchSnapshot();
  }

  init();
})();
