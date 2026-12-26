/* 可配置股票代码的做T盯盘前端：默认 600601 + 002475，其余代码由用户配置 */
import { buildStaticSnapshot } from './live-data.js';
import {
  DEFAULT_CODES,
  MAX_STOCKS,
  resolveStock,
  parseCodeList,
  describeInvalidCode,
} from './lib/stocks.js';

(function () {
  'use strict';

  const STORAGE_KEY = 'dt600601.settings.v3';
  const LEGACY_V2_KEY = 'dt600601.settings.v2';
  const LEGACY_KEY = 'dt600601.settings.v1';
  const ALERTS_SEEN_KEY = 'dt600601.alerts.seen.v1';
  let BASE_TITLE = document.title;

  const params = new URLSearchParams(location.search);
  // GitHub Pages / 任何纯静态托管：没有 Node 服务，由浏览器直接取行情。
  // 本地也可以用 ?static=1 强制走静态模式做验证。
  const STATIC_MODE =
    params.get('static') === '1' ||
    location.protocol === 'file:' ||
    /(^|\.)github\.io$/i.test(location.hostname);
  const $ = (id) => document.getElementById(id);

  const state = {
    data: null,
    timer: null,
    fetchError: null,
    seenAlerts: loadSeenAlerts(),
    audioCtx: null,
    titleTimer: null,
    panels: new Map(), // code -> 元素引用
    draftCodes: [], // 设置表单里正在编辑的盯盘股票列表（点保存后才生效）
    names: new Map(), // code -> 行情返回的股票名称
    ro: null,
  };
  let settings = readSettings();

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

  // ---------- 参数存取（v2 多股；自动迁移 v1 单股） ----------
  function str(v) {
    return v == null ? '' : String(v);
  }

  function emptyStockSettings() {
    return { lot: '', position: '', cost: '' };
  }

  function normalizeCodes(list) {
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      const c = String(item ?? '').trim();
      if (resolveStock(c) && !out.includes(c) && out.length < MAX_STOCKS) out.push(c);
    }
    return out.length ? out : [...DEFAULT_CODES];
  }

  function normalizeSettings(raw = {}) {
    const out = {
      commRate: str(raw.commRate) || '2.5',
      minComm: str(raw.minComm) || '5',
      sound: raw.sound !== false,
      alertsOn: raw.alertsOn === true,
      codes: normalizeCodes(raw.codes),
      stocks: {},
    };
    // 保留所有历史填写过的股票参数（包括暂时移除出盯盘列表的股票），重新加回来不用重填
    for (const [code, s] of Object.entries(raw.stocks && typeof raw.stocks === 'object' ? raw.stocks : {})) {
      if (!resolveStock(code)) continue;
      out.stocks[code] = {
        lot: str(s?.lot),
        position: str(s?.position),
        cost: str(s?.cost),
      };
    }
    for (const code of out.codes) {
      if (!out.stocks[code]) out.stocks[code] = emptyStockSettings();
    }
    return out;
  }

  function readSettings() {
    let saved = null;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch {
      saved = null;
    }
    if (!saved) {
      try {
        const v2Raw = localStorage.getItem(LEGACY_V2_KEY);
        if (v2Raw) {
          // v2 双股版：股票列表固定为 600601 + 002475，参数原样带入 v3
          saved = JSON.parse(v2Raw);
        }
      } catch {
        saved = null;
      }
    }
    if (!saved) {
      try {
        const legacyRaw = localStorage.getItem(LEGACY_KEY);
        if (legacyRaw) {
          const legacy = JSON.parse(legacyRaw);
          saved = {
            commRate: legacy.commRate,
            minComm: legacy.minComm,
            stocks: {
              600601: { lot: legacy.lot, position: legacy.position, cost: legacy.cost },
            },
          };
        }
      } catch {
        saved = null;
      }
    }
    return normalizeSettings(saved || {});
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      /* 隐私模式下可能写不进去，页面仍可用 */
    }
  }

  // ---------- 提醒去重 ----------
  function todayKey() {
    const now = new Date();
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    return p;
  }

  function loadSeenAlerts() {
    try {
      const raw = sessionStorage.getItem(ALERTS_SEEN_KEY);
      const obj = raw ? JSON.parse(raw) : null;
      if (obj && obj.date === todayKey() && Array.isArray(obj.keys)) return new Set(obj.keys);
    } catch {
      /* ignore */
    }
    return new Set();
  }

  function persistSeenAlerts() {
    try {
      sessionStorage.setItem(
        ALERTS_SEEN_KEY,
        JSON.stringify({ date: todayKey(), keys: [...state.seenAlerts].slice(-200) })
      );
    } catch {
      /* ignore */
    }
  }

  // ---------- 面板骨架 ----------
  function buildPanels(codes) {
    const grid = $('stockGrid');
    grid.dataset.count = String(codes.length);
    grid.innerHTML = codes.map((code) => {
      const stock = resolveStock(code) || { code, name: code, board: '' };
      return `
      <article class="stock-panel" data-panel="${stock.code}">
        <div class="panel-head">
          <div>
            <h2 class="stock-name"><span data-f="name">${esc(state.names.get(stock.code) || '…')}</span><span class="code">${stock.code}</span></h2>
            <div class="panel-sub">
              <span class="board-tag">${esc(stock.board)}</span>
              <span class="pill mini" data-f="statusPill"><i class="dot"></i><span data-f="statusLabel">加载中</span></span>
            </div>
          </div>
          <div class="panel-price">
            <b data-f="price">--</b>
            <span data-f="change">--</span>
          </div>
        </div>
        <div class="panel-meta">
          <span>行情时间 <b data-f="quoteTime">--</b></span>
          <span>分时 <b data-f="intradayNote">--</b></span>
          <span>来源 <b data-f="source">--</b></span>
        </div>
        <div class="panel-warn hidden" data-f="warn"></div>
        <div class="rec-card rec-none" data-f="rec"></div>
        <div class="chart-wrap">
          <canvas data-f="chart"></canvas>
          <div class="chart-empty" data-f="chartEmpty">加载分时…</div>
          <div class="chart-tip hidden" data-f="tip"></div>
        </div>
        <div class="levels-row" data-f="levels"></div>
        <details class="panel-details">
          <summary>详细数据与今日信号</summary>
          <div class="stats-grid" data-f="stats"></div>
          <div class="signals-list" data-f="signals"></div>
          <p class="signals-note" data-f="signalsNote"></p>
        </details>
      </article>`;
    }).join('');

    state.panels.clear();
    for (const code of codes) {
      const panel = grid.querySelector(`[data-panel="${code}"]`);
      if (!panel) continue;
      const f = {};
      panel.querySelectorAll('[data-f]').forEach((el) => {
        f[el.dataset.f] = el;
      });
      const refs = { stock: resolveStock(code) || { code, name: code }, panel, f, lastItem: null, chart: null };
      bindChartHover(refs);
      state.panels.set(code, refs);
      if (state.ro) state.ro.observe(f.chart.parentElement);
    }
  }

  function stockSettingHtml(code) {
    const name = state.names.get(code);
    return `
      <div class="stock-setting" data-setting="${code}">
        <h3>${name ? esc(name) : ''}<span>${code}</span></h3>
        <div class="fields">
          <label class="field">
            <span>每次做T股数<em>必填</em></span>
            <input data-k="lot" type="number" min="0" step="100" inputmode="numeric" placeholder="如 1000" />
          </label>
          <label class="field">
            <span>当前底仓股数</span>
            <input data-k="position" type="number" min="0" step="100" inputmode="numeric" placeholder="选填" />
          </label>
          <label class="field">
            <span>成本价（元）</span>
            <input data-k="cost" type="number" min="0" step="0.01" inputmode="decimal" placeholder="选填" />
          </label>
        </div>
        <p class="fee-hint" data-f-hint="fee">填写股数后显示每次做T的往返费用</p>
      </div>`;
  }

  function renderCodeChips() {
    const el = $('codeChips');
    if (!el) return;
    const onlyOne = state.draftCodes.length <= 1;
    el.innerHTML = state.draftCodes
      .map((code) => {
        const name = state.names.get(code);
        return `<span class="code-chip">${name ? `<b>${esc(name)}</b>` : ''}${code}<button type="button" data-remove="${code}" aria-label="移除 ${code}" title="${
          onlyOne ? '至少保留一只盯盘股票' : '从盯盘列表移除'
        }" ${onlyOne ? 'disabled' : ''}>×</button></span>`;
      })
      .join('');
  }

  // 把一份设置填入整个表单（费率、股票列表、各股票参数）
  function fillSettingsForm(s) {
    $('inCommRate').value = s.commRate;
    $('inMinComm').value = s.minComm;
    $('inSound').checked = s.sound;
    state.draftCodes = [...s.codes];
    renderCodeChips();
    $('stockSettings').innerHTML = state.draftCodes.map(stockSettingHtml).join('');
    for (const code of state.draftCodes) {
      const box = document.querySelector(`[data-setting="${code}"]`);
      if (!box) continue;
      const one = s.stocks[code] || emptyStockSettings();
      box.querySelectorAll('[data-k]').forEach((input) => {
        input.value = one[input.dataset.k] ?? '';
      });
    }
  }

  function buildSettingsInputs() {
    fillSettingsForm(settings);
  }

  // 从表单读出当前设置（含正在编辑的盯盘列表与各股票参数）
  function settingsFromInputs() {
    const next = normalizeSettings(settings);
    next.commRate = $('inCommRate').value.trim();
    next.minComm = $('inMinComm').value.trim();
    next.sound = $('inSound').checked;
    next.alertsOn = settings.alertsOn;
    next.codes = [...state.draftCodes];
    for (const code of state.draftCodes) {
      const box = document.querySelector(`[data-setting="${code}"]`);
      const s = { ...emptyStockSettings(), ...(next.stocks[code] || {}) };
      if (box) {
        box.querySelectorAll('[data-k]').forEach((input) => {
          s[input.dataset.k] = input.value.trim();
        });
      }
      next.stocks[code] = s;
    }
    return next;
  }

  function validateSettings(s) {
    const numOk = (v) => v === '' || (Number.isFinite(Number(v)) && Number(v) >= 0);
    if (!numOk(s.commRate) || s.commRate === '') return '佣金费率需为不小于 0 的数字';
    if (!numOk(s.minComm)) return '最低佣金需为不小于 0 的数字';
    if (!s.codes || s.codes.length === 0) return '至少需要一只盯盘股票';
    if (s.codes.length > MAX_STOCKS) return `最多同时盯盘 ${MAX_STOCKS} 只股票`;
    for (const code of s.codes) {
      if (!resolveStock(code)) return describeInvalidCode(code);
    }
    for (const code of s.codes) {
      const label = state.names.get(code) ? `${state.names.get(code)} ${code}` : code;
      const v = s.stocks[code] || emptyStockSettings();
      if (v.lot !== '') {
        if (!/^\d+$/.test(v.lot) || Number(v.lot) % 100 !== 0 || Number(v.lot) <= 0) {
          return `${label}：每次做T股数需为 100 的正整数倍`;
        }
      }
      if (v.position !== '') {
        if (!/^\d+$/.test(v.position) || Number(v.position) <= 0) {
          return `${label}：底仓股数需为正整数`;
        }
        if (v.lot !== '' && Number(v.lot) > Number(v.position)) {
          return `${label}：每次做T股数不能大于底仓股数（做T需要底仓）`;
        }
      }
      if (v.cost !== '' && !(Number(v.cost) >= 0 && Number.isFinite(Number(v.cost)))) {
        return `${label}：成本价需为不小于 0 的数字`;
      }
    }
    return null;
  }

  // ---------- 顶部状态 ----------
  function setGlobalPill(code, label) {
    $('statusPill').className = `pill pill-${code}`;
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

  function renderGlobalStatus(data) {
    const items = data.stocks || [];
    const okItems = items.filter((x) => x.ok);
    const failCount = items.length - okItems.length;
    if (okItems.length === 0) {
      setGlobalPill('error', '行情连接失败');
      return;
    }
    if (failCount > 0) {
      setGlobalPill('stale', `${failCount} 只行情异常`);
      return;
    }
    const trading = okItems.filter((x) => x.evaluation?.tradable);
    if (trading.length === items.length) setGlobalPill('trading', `交易中 · ${items.length} 只监测`);
    else if (trading.length > 0) setGlobalPill('trading', `部分交易中（${trading.length}/${items.length}）`);
    else {
      const first = okItems[0].evaluation || {};
      setGlobalPill(first.status === 'stale' ? 'stale' : first.status || 'closed', first.statusLabel || '休市');
    }
  }

  // ---------- 主渲染 ----------
  function render(data) {
    state.data = data;
    state.fetchError = null;
    $('fetchTime').textContent = data.fetchedAtShanghai || '--';
    $('modeLabel').textContent =
      data.mode === 'static' ? '静态版 · 浏览器直连腾讯行情' : '本机服务 · 腾讯/东财行情';

    const items = data.stocks || [];
    const failed = items.filter((x) => !x.ok);
    if (failed.length === items.length) {
      showBanner(`全部行情获取失败：${esc(failed[0]?.error || '网络异常')}。未使用任何模拟数据，将自动重试。`, 'error');
    } else if (failed.length > 0) {
      showBanner(
        `${failed.map((x) => `${x.name || x.code}：${x.error || '行情获取失败'}`).join('；')}。该股票暂停信号展示，正在自动重试。`,
        'warn'
      );
    } else {
      showBanner('');
    }

    for (const item of items) {
      if (item.ok && item.name && item.name !== item.code) state.names.set(item.code, item.name);
      const refs = state.panels.get(item.code);
      if (refs) renderPanel(refs, item);
    }
    refreshStockNames();
    renderGlobalStatus(data);
    updateFeeHints();
    fireAlerts(data);
  }

  function renderPanel(refs, item) {
    const { f, panel } = refs;
    refs.lastItem = item;
    panel.classList.remove('has-error');

    if (!item.ok) {
      panel.classList.add('has-error');
      f.name.textContent = item.name || item.code;
      f.statusPill.className = 'pill mini pill-error';
      f.statusLabel.textContent = '行情异常';
      f.price.textContent = '--';
      f.price.className = 'flat';
      f.change.textContent = '暂停信号';
      f.change.className = 'muted';
      f.quoteTime.textContent = '--';
      f.intradayNote.textContent = '--';
      f.source.textContent = '--';
      f.warn.classList.remove('hidden');
      f.warn.textContent = item.error || '实时行情获取失败，正在自动重试';
      f.rec.className = 'rec-card rec-warn';
      f.rec.innerHTML = `
        <div class="rec-head"><span class="rec-badge">行情异常</span></div>
        <div class="rec-title">暂停该股票的信号展示</div>
        <p class="rec-message">${esc(item.error || '实时行情获取失败')}</p>
        <p class="rec-footnote">页面不会用模拟数据代替实时行情；恢复后自动继续。已触发过的提醒不会重复。</p>`;
      f.levels.innerHTML = '';
      f.stats.innerHTML = '';
      f.signals.innerHTML = '';
      f.signalsNote.textContent = '';
      f.chartEmpty.classList.remove('hidden');
      f.chartEmpty.textContent = '行情异常，分时暂不可用';
      f.tip.classList.add('hidden');
      refs.chart = null;
      clearCanvas(f.chart);
      return;
    }

    const { quote, evaluation: ev } = item;
    f.name.textContent = item.name || item.code;
    f.statusPill.className = `pill mini pill-${ev.tradable ? 'trading' : ev.status === 'stale' ? 'stale' : ev.status}`;
    f.statusLabel.textContent = ev.statusLabel || '--';
    f.statusPill.title = ev.statusDetail || '';

    f.price.textContent = fmt(quote.price);
    f.price.className = clsBySign(quote.change);
    f.change.textContent = `${signed(quote.change)}（${signed(quote.changePct)}%）`;
    f.change.className = clsBySign(quote.changePct);
    f.quoteTime.textContent = quote.dataTime || '--';
    f.intradayNote.textContent = item.intraday ? `${item.intraday.series.length} 个分时点` : '不可用';
    f.source.textContent = quote.source || '--';

    if (item.warnings && item.warnings.length) {
      f.warn.classList.remove('hidden');
      f.warn.textContent = item.warnings.join('；');
    } else {
      f.warn.classList.add('hidden');
      f.warn.textContent = '';
    }

    renderRecommendation(f.rec, ev);
    renderLevels(f.levels, ev);
    renderStats(f.stats, quote, ev);
    renderSignals(f.signals, f.signalsNote, ev);
    drawChart(refs);
  }

  function renderRecommendation(el, ev) {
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
    el.className = `rec-card ${cls}`;

    if (isExit) {
      const s = rec.signal;
      const wasBuy = s.side === 'buy';
      el.innerHTML = `
        <div class="rec-head"><span class="rec-badge">${badge}</span></div>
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
      el.innerHTML = `
        <div class="rec-head"><span class="rec-badge">${badge}</span></div>
        <div class="rec-title">${esc(rec.title)}${ongoing}</div>
        <div class="signal-grid">
          <div class="signal-cell highlight"><span>${isBuy ? '低吸参考价' : '高抛参考价'}</span><b>${fmt(s.price)}</b><small>触发时间 ${esc(s.time)}</small></div>
          <div class="signal-cell"><span>${isBuy ? '反弹卖出目标' : '回落买回目标'}</span><b>${fmt(s.target)}</b><small>分时均价附近</small></div>
          <div class="signal-cell"><span>${isBuy ? '止损参考（跌破离场）' : '止损参考（涨破回补）'}</span><b>${fmt(s.stop)}</b><small>${isBuy ? '今日低点下方 1 分' : '今日高点上方 1 分'}</small></div>
          <div class="signal-cell"><span>预计净利（扣费后）</span><b>¥${fmt(s.netTotal)}</b><small>${fmt(s.netPerShare, 3)} 元/股 × ${s.lotSize} 股</small></div>
          <div class="signal-cell"><span>做T数量</span><b>${s.lotSize}</b><small>股 · 往返费用 ¥${fmt(s.fees.total)}</small></div>
        </div>
        <p class="rec-message">${esc(rec.message)}</p>
        <ul class="reasons">${(s.reasons || []).map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
        <p class="rec-footnote">参考信号，不构成投资建议，不保证盈利；${isBuy ? '价格跌破止损参考视为信号失效' : '价格涨破止损参考视为信号失效'}，请结合盘面自行判断。</p>`;
      return;
    }

    const hint = rec.hint
      ? `<div class="rec-hint">${esc(rec.hint.note || '')}${
          rec.hint.watchBuy != null ? '<br>具体观察价见下方价位条。' : ''
        }</div>`
      : '';
    el.innerHTML = `
      <div class="rec-head"><span class="rec-badge">${badge}</span></div>
      <div class="rec-title">${esc(rec.title || '')}</div>
      <p class="rec-message">${esc(rec.message || '')}</p>
      ${hint}
      <p class="rec-footnote">信号仅基于实时行情按固定规则计算，是参考不是保证。${ev.tradable ? '' : '当前不在可生成实时信号的交易状态。'}</p>`;
  }

  function renderLevels(el, ev) {
    const lv = ev.levels || {};
    const m = ev.metrics;
    const cells = [
      { label: '低吸观察', value: lv.watchBuy != null ? fmt(lv.watchBuy) : '--', cls: 'chip-buy' },
      { label: '高抛观察', value: lv.watchSell != null ? fmt(lv.watchSell) : '--', cls: 'chip-sell' },
      { label: '分时均价', value: lv.vwap != null ? fmt(lv.vwap) : '--' },
      { label: '偏离均价', value: m ? `${signed(m.devPct)}%（${signed(m.z, 1)}σ）` : '--' },
      { label: '今日高/低', value: `${fmt(lv.high)} / ${fmt(lv.low)}` },
      { label: '涨停/跌停', value: `${fmt(lv.limitUp)} / ${fmt(lv.limitDown)}` },
    ];
    el.innerHTML = cells
      .map((c) => `<span class="chip ${c.cls || ''}">${c.label}<b>${c.value}</b></span>`)
      .join('');
  }

  function renderStats(el, quote, ev) {
    const cost = ev.costInfo;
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
    ];
    if (cost) {
      cells.push({ label: '底仓市值', value: `¥${fmt(cost.marketValue)}` });
      cells.push({ label: '浮动盈亏', value: `¥${signed(cost.floatingPnl)}（${signed(cost.floatingPct)}%）`, cls: clsBySign(cost.floatingPnl) });
      if (cost.tNetProfit != null) {
        cells.push({ label: '一次T净赚估算', value: `¥${fmt(cost.tNetProfit)}`, cls: 'up' });
        cells.push({ label: '摊薄后成本', value: `${fmt(cost.newCostPrice, 3)} 元` });
      }
    }
    el.innerHTML = cells.map((c) => `<div class="stat"><span>${c.label}</span><b class="${c.cls || ''}">${c.value}</b></div>`).join('');
  }

  function renderSignals(listEl, noteEl, ev) {
    noteEl.textContent = ev.signalNote || '';
    const list = ev.signals || [];
    if (list.length === 0) {
      listEl.innerHTML = `<p class="placeholder">${
        ev.configErrors && ev.configErrors.length ? '填写参数后显示信号记录' : '当日暂未触发信号（条件未满足不发信号）'
      }</p>`;
      return;
    }
    listEl.innerHTML = list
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
            <span>参考 <b>${fmt(s.price)}</b></span>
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

  function refreshStockNames() {
    const items = state.data?.stocks || [];
    if (items.length) {
      const line = items.map((x) => `${x.name || x.code} ${x.code}`).join(' · ');
      $('subTitle').textContent = line;
      BASE_TITLE = `做T盯盘 · ${line}`;
      if (!state.titleTimer) document.title = BASE_TITLE;
    }
    renderCodeChips();
    for (const code of state.draftCodes) {
      const box = document.querySelector(`[data-setting="${code}"]`);
      const h3 = box?.querySelector('h3');
      const name = state.names.get(code);
      if (h3 && name && h3.textContent !== `${name}${code}`) h3.innerHTML = `${esc(name)}<span>${code}</span>`;
    }
  }

  function updateFeeHints() {
    for (const code of state.draftCodes) {
      const box = document.querySelector(`[data-setting="${code}"]`);
      if (!box) continue;
      const hint = box.querySelector('[data-f-hint="fee"]');
      const item = (state.data?.stocks || []).find((x) => x.code === code);
      const fee = item?.ok ? item.evaluation?.feeInfo : null;
      if (fee) {
        hint.textContent = `每次 ${fee.lotSize} 股：一买一卖约 ¥${fmt(fee.roundTripTotal)}（${fmt(fee.perShare, 4)} 元/股，约股价的 ${fmt(fee.breakEvenPct)}%），信号要求扣费后仍有 ≥0.3% 净利。`;
      } else {
        hint.textContent = item && item.ok
          ? '填写「每次做T股数」（100 的整数倍）后计算往返费用'
          : '填写股数后显示每次做T的往返费用';
      }
    }
  }

  // ---------- 分时图（Canvas 手绘，每只股票独立实例） ----------
  function timeToIndex(t) {
    const [h, m] = t.split(':').map(Number);
    const mins = h * 60 + m;
    if (mins <= 690) return Math.max(0, mins - 570);
    return 120 + Math.min(120, Math.max(0, mins - 780));
  }

  function clearCanvas(canvas) {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * dpr));
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * dpr));
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
  }

  function drawChart(refs) {
    const { f } = refs;
    const item = refs.lastItem;
    if (!item || !item.ok) return;
    const wrap = f.chart.parentElement;
    const dpr = window.devicePixelRatio || 1;
    const W = wrap.clientWidth;
    const H = wrap.clientHeight;
    if (W <= 0 || H <= 0) return;
    f.chart.width = Math.round(W * dpr);
    f.chart.height = Math.round(H * dpr);
    const ctx = f.chart.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const srcSeries = item.intraday ? item.intraday.series : [];
    const ev = item.evaluation;
    const quote = item.quote;
    if (!srcSeries.length) {
      f.chartEmpty.classList.remove('hidden');
      f.chartEmpty.textContent = '分时数据暂不可用，信号仍按实时价计算';
      refs.chart = null;
      return;
    }
    f.chartEmpty.classList.add('hidden');

    const points = srcSeries.map((b) => ({
      time: b.time,
      price: b.close,
      avg: b.avg,
      high: b.high,
      low: b.low,
      vol: b.vol,
    }));
    const qTime = (quote.dataTime || '').slice(11, 16);
    const qVwap = ev.levels && ev.levels.vwapRaw ? ev.levels.vwapRaw : quote.avgPrice;
    if (quote.dataDate === item.intraday.date && qTime >= '09:30' && qTime <= '15:00') {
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

    refs.chart = { points, padL, plotW, priceH, padT, volH, gapV, axisH, W, H, xOf, yOf, lo, hi };

    ctx.font = '11px -apple-system, "PingFang SC", sans-serif';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 4; i++) {
      const y = padT + (priceH * i) / 4;
      const val = hi - ((hi - lo) * i) / 4;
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

    const last = points[points.length - 1];
    const lx = xOf(timeToIndex(last.time));
    const ly = yOf(last.price);
    ctx.beginPath();
    ctx.arc(lx, ly, 3.4, 0, Math.PI * 2);
    ctx.fillStyle = quote.change >= 0 ? '#f0544f' : '#21b573';
    ctx.fill();

    const volTop = padT + priceH + gapV + axisH - 6;
    let maxVol = 0;
    for (const p of points) maxVol = Math.max(maxVol, p.vol || 0);
    if (maxVol > 0) {
      const barW = Math.max(1, plotW / 240 - 0.4);
      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        if (!p.vol) continue;
        const prev = i > 0 ? points[i - 1].price : quote.preClose;
        const h = Math.max(1, (p.vol / maxVol) * (volH - 6));
        const x = xOf(timeToIndex(p.time));
        ctx.fillStyle = p.price >= prev ? 'rgba(240, 84, 79, 0.55)' : 'rgba(33, 181, 115, 0.55)';
        ctx.fillRect(x - barW / 2, volTop - h, barW, h);
      }
    }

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

  // 图表悬停提示（每只股票独立）
  function bindChartHover(refs) {
    const { f } = refs;
    f.chart.addEventListener('mousemove', (e) => {
      const c = refs.chart;
      if (!c) {
        f.tip.classList.add('hidden');
        return;
      }
      const rect = f.chart.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const idx = Math.round(((mx - c.padL) / c.plotW) * 240);
      if (idx < 0 || idx > 240) {
        f.tip.classList.add('hidden');
        drawChart(refs);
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
        f.tip.classList.add('hidden');
        return;
      }
      drawChart(refs);
      const c2 = refs.chart;
      const ctx = f.chart.getContext('2d');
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
      f.tip.innerHTML = `<b>${esc(best.time)}</b><br>价格 <b>${fmt(best.price)}</b><br>均价 <b>${fmt(best.avg)}</b>${best.vol ? `<br>成交量 <b>${Math.round(best.vol)}</b> 手` : ''}`;
      f.tip.classList.remove('hidden');
      const tipW = f.tip.offsetWidth;
      const left = x + 12 + tipW > c2.W ? x - tipW - 12 : x + 12;
      f.tip.style.left = `${Math.max(4, left)}px`;
      f.tip.style.top = `${Math.max(4, Math.min(y - 30, c2.H - 96))}px`;
    });
    f.chart.addEventListener('mouseleave', () => {
      f.tip.classList.add('hidden');
      drawChart(refs);
    });
  }

  // ---------- 提醒 ----------
  const ALERT_ACTIONS = {
    buy: { label: '低吸买点参考', toast: 'buy' },
    sell: { label: '高抛卖点参考', toast: 'sell' },
    take_profit: { label: '已到目标：卖出底仓完成正T', toast: 'exit' },
    buyback: { label: '已到目标：买回完成反T', toast: 'exit' },
  };

  function unlockAudio() {
    if (state.audioCtx) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) state.audioCtx = new Ctx();
    } catch {
      state.audioCtx = null;
    }
  }

  function beep() {
    const ctx = state.audioCtx;
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const now = ctx.currentTime;
    [880, 660].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + i * 0.18);
      gain.gain.exponentialRampToValueAtTime(0.16, now + i * 0.18 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.18 + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + i * 0.18);
      osc.stop(now + i * 0.18 + 0.18);
    });
  }

  function showToast({ code, name, action, message, signal }) {
    const meta = ALERT_ACTIONS[action];
    if (!meta) return;
    const box = $('alertToast');
    const item = document.createElement('div');
    item.className = `toast-item ${meta.toast}`;
    item.innerHTML = `
      <button type="button" class="tx" aria-label="关闭">×</button>
      <div class="tt">${esc(name)} ${code} · ${esc(meta.label)}</div>
      <div class="tb">${esc(message || '')}${
        signal ? `<br>参考价 ${fmt(signal.price ?? signal.exitPrice)} · 目标 ${fmt(signal.target)} · ${signal.lotSize} 股` : ''
      }</div>`;
    item.querySelector('.tx').addEventListener('click', () => item.remove());
    box.prepend(item);
    while (box.children.length > 3) box.lastElementChild.remove();
    setTimeout(() => item.remove(), 20000);
  }

  function flashTitle({ code, name, action }) {
    const meta = ALERT_ACTIONS[action];
    if (!meta) return;
    const short = action === 'buy' ? '低吸买点' : action === 'sell' ? '高抛卖点' : '到目标价';
    document.title = `【${name} ${short}】${BASE_TITLE}`;
    clearTimeout(state.titleTimer);
    state.titleTimer = setTimeout(() => {
      document.title = BASE_TITLE;
      state.titleTimer = null;
    }, 30000);
  }

  function flashPanel(code) {
    const refs = state.panels.get(code);
    if (!refs) return;
    refs.panel.classList.add('alerting');
    setTimeout(() => refs.panel.classList.remove('alerting'), 6000);
  }

  function notifyDesktop({ code, name, action, message, signal }) {
    if (!settings.alertsOn) return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const meta = ALERT_ACTIONS[action];
    try {
      const n = new Notification(`${name} ${code} · ${meta.label}`, {
        body: `${message || ''}${signal ? `\n参考价 ${fmt(signal.price ?? signal.exitPrice)}，目标 ${fmt(signal.target)}` : ''}`,
        tag: `dt-${code}-${action}-${signal?.time || ''}`,
        renotify: false,
        silent: !settings.sound,
      });
      n.onclick = () => window.focus();
    } catch {
      /* 某些浏览器仅允许通过 Service Worker 发通知 */
    }
  }

  function fireAlerts(data) {
    for (const item of data.stocks || []) {
      if (!item.ok) continue;
      const ev = item.evaluation;
      if (!ev || !ev.tradable) continue;
      const rec = ev.recommendation || {};
      const meta = ALERT_ACTIONS[rec.action];
      if (!meta) continue;
      const s = rec.signal;
      if (!s) continue;
      const key = `${item.code}|${item.quote.dataDate}|${rec.action}|${s.side}|${s.time}|${s.price}`;
      if (state.seenAlerts.has(key)) continue;
      state.seenAlerts.add(key);
      persistSeenAlerts();

      const payload = {
        code: item.code,
        name: item.name || item.code,
        action: rec.action,
        message: rec.message || rec.title || '',
        signal: s,
      };
      showToast(payload);
      flashPanel(item.code);
      flashTitle(payload);
      if (settings.alertsOn) {
        if (settings.sound) beep();
        if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
        notifyDesktop(payload);
      }
    }
  }

  function updateAlertBtn() {
    const btn = $('alertBtn');
    btn.classList.toggle('on', settings.alertsOn);
    const denied = 'Notification' in window && Notification.permission === 'denied';
    btn.classList.toggle('denied', denied && settings.alertsOn);
    btn.textContent = settings.alertsOn
      ? denied
        ? '🔔 页面提醒已开（系统通知被拒）'
        : '🔔 提醒已开启'
      : '🔔 开启提醒';
  }

  async function toggleAlerts() {
    settings.alertsOn = !settings.alertsOn;
    unlockAudio();
    if (state.audioCtx?.state === 'suspended') state.audioCtx.resume().catch(() => {});
    saveSettings();
    updateAlertBtn();
    if (settings.alertsOn) beep();
    // 系统通知权限单独申请：即使浏览器不弹窗或用户不响应，页面内提醒也已生效
    if (settings.alertsOn && 'Notification' in window && Notification.permission === 'default') {
      try {
        await Notification.requestPermission();
      } catch {
        /* ignore */
      }
      updateAlertBtn();
    }
  }

  // ---------- 轮询 ----------
  function nextInterval() {
    if (state.fetchError) return 5000;
    const items = state.data?.stocks || [];
    if (items.length === 0) return 5000;
    if (items.some((x) => !x.ok)) return 5000;
    const evs = items.map((x) => x.evaluation).filter(Boolean);
    if (evs.some((ev) => ev.tradable)) return 3000;
    if (evs.some((ev) => ev.status === 'preopen' || ev.status === 'lunch')) return 15000;
    if (evs.some((ev) => ev.status === 'stale')) return 5000;
    return 60000;
  }

  function schedule(delay = nextInterval()) {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      if (document.hidden) {
        schedule(10000);
        return;
      }
      fetchSnapshot();
    }, delay);
  }

  function buildRequestBody() {
    return {
      stocks: settings.codes.map((code) => {
        const s = settings.stocks[code] || {};
        return {
          code,
          lotSize: s.lot === '' ? undefined : Number(s.lot),
          position: s.position === '' ? undefined : Number(s.position),
          costPrice: s.cost === '' ? undefined : Number(s.cost),
        };
      }),
      commissionRate: settings.commRate === '' ? undefined : Number(settings.commRate) / 10000,
      minCommission: settings.minComm === '' ? undefined : Number(settings.minComm),
    };
  }

  async function fetchSnapshot() {
    clearTimeout(state.timer);
    try {
      let data;
      if (STATIC_MODE) {
        data = await buildStaticSnapshot(settings);
      } else {
        const res = await fetch('/api/snapshot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildRequestBody()),
          cache: 'no-store',
        });
        data = await res.json().catch(() => ({ ok: false, error: `服务返回异常（HTTP ${res.status}）` }));
        if (!res.ok && !data.error) data.error = `HTTP ${res.status}`;
        if (!data.ok && !data.stocks) throw new Error(data.error || `HTTP ${res.status}`);
      }
      render(data);
      state.fetchError = null;
    } catch (err) {
      state.fetchError = err;
      renderFetchError(err);
    } finally {
      schedule();
    }
  }

  function renderFetchError(err) {
    const msg = err && err.message ? err.message : '网络异常';
    setGlobalPill('error', '行情连接失败');
    $('modeLabel').textContent = STATIC_MODE ? '静态版 · 行情直连失败' : '本机服务连接失败';
    showBanner(`行情获取失败：${esc(msg)}。页面未使用任何模拟数据，将自动重试。`, 'error');
    for (const refs of state.panels.values()) {
      refs.f.statusPill.className = 'pill mini pill-error';
      refs.f.statusLabel.textContent = '连接失败';
      refs.f.warn.classList.remove('hidden');
      refs.f.warn.textContent = '行情请求失败，正在自动重试';
      refs.f.chartEmpty.classList.remove('hidden');
      refs.f.chartEmpty.textContent = '行情连接中断';
      refs.f.tip.classList.add('hidden');
    }
  }

  // ---------- 初始化 ----------
  function addCodesFromInput() {
    const input = $('inAddCode');
    const msg = $('codeMsg');
    const { valid, invalid } = parseCodeList(input.value);
    if (invalid.length) {
      msg.textContent = invalid.map(describeInvalidCode).join('；');
      return;
    }
    if (!valid.length) {
      msg.textContent = '请输入 6 位股票代码，如 600519（用逗号或空格可一次加多只）';
      return;
    }
    const next = settingsFromInputs();
    const added = [];
    const existed = [];
    for (const c of valid) {
      if (state.draftCodes.includes(c)) {
        existed.push(c);
      } else if (state.draftCodes.length >= MAX_STOCKS) {
        msg.textContent = `最多同时盯盘 ${MAX_STOCKS} 只股票，${c} 未添加`;
        break;
      } else {
        state.draftCodes.push(c);
        added.push(c);
      }
    }
    input.value = '';
    fillSettingsForm({ ...next, codes: [...state.draftCodes] });
    const parts = [];
    if (added.length) parts.push(`已添加 ${added.join('、')}`);
    if (existed.length) parts.push(`${existed.join('、')} 已在列表中`);
    if (added.length) parts.push('填好股数后点「保存并刷新」开始盯盘');
    if (parts.length) msg.textContent = parts.join('；');
  }

  function removeCode(code) {
    if (state.draftCodes.length <= 1) {
      $('codeMsg').textContent = '至少保留一只盯盘股票';
      return;
    }
    const next = settingsFromInputs();
    const codes = state.draftCodes.filter((c) => c !== code);
    // 移除的股票参数保留在 next.stocks 里，之后加回来不用重填
    state.draftCodes = codes;
    fillSettingsForm({ ...next, codes });
    $('codeMsg').textContent = `已移除 ${code}，点「保存并刷新」生效（参数仍保留，重新加回不用重填）`;
  }

  async function copyConfigLink() {
    const next = settingsFromInputs();
    const msg = $('codeMsg');
    const problem = validateSettings({ ...next, codes: state.draftCodes.length ? state.draftCodes : next.codes });
    if (problem) {
      msg.textContent = problem;
      return;
    }
    const url = `${location.origin}${location.pathname}?codes=${state.draftCodes.join(',')}`;
    try {
      await navigator.clipboard.writeText(url);
      msg.textContent = '已复制配置链接：在其他设备打开即按这组股票盯盘（参数仍需在新设备重填）';
    } catch {
      msg.textContent = `复制失败，请手动复制：${url}`;
    }
  }

  function init() {
    // 网址带 ?codes=600519,300750 时，按网址里的股票列表盯盘并写入本机设置
    let urlCodeNote = '';
    const urlCodes = params.get('codes');
    if (urlCodes != null && urlCodes.trim()) {
      const { valid, invalid } = parseCodeList(urlCodes);
      if (valid.length) {
        settings = normalizeSettings({ ...settings, codes: valid.slice(0, MAX_STOCKS) });
        saveSettings();
      }
      if (invalid.length) urlCodeNote = `网址里的 codes 参数有无法识别的代码已忽略：${invalid.join('、')}`;
    }

    state.ro = window.ResizeObserver
      ? new ResizeObserver(() => {
          if (state.raf) cancelAnimationFrame(state.raf);
          state.raf = requestAnimationFrame(() => {
            for (const refs of state.panels.values()) {
              if (refs.lastItem?.ok) drawChart(refs);
            }
          });
        })
      : null;

    buildPanels(settings.codes);
    buildSettingsInputs();
    updateAlertBtn();
    if (urlCodeNote) $('codeMsg').textContent = urlCodeNote;

    // 第一次打开若参数来自旧版，写回 v3，后续不再重复迁移
    saveSettings();

    $('alertBtn').addEventListener('click', toggleAlerts);
    $('addCodeBtn').addEventListener('click', addCodesFromInput);
    $('inAddCode').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addCodesFromInput();
      }
    });
    $('copyLinkBtn').addEventListener('click', copyConfigLink);
    $('codeChips').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-remove]');
      if (btn && !btn.disabled) removeCode(btn.dataset.remove);
    });

    $('settingsForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const next = settingsFromInputs();
      const problem = validateSettings(next);
      const msg = $('settingsMsg');
      if (problem) {
        msg.textContent = problem;
        return;
      }
      const codesChanged = next.codes.join(',') !== settings.codes.join(',');
      settings = normalizeSettings(next);
      saveSettings();
      if (codesChanged) {
        buildPanels(settings.codes);
        refreshStockNames();
      }
      $('codeMsg').textContent = '';
      msg.textContent = '已保存，正在刷新';
      setTimeout(() => {
        if (msg.textContent === '已保存，正在刷新') msg.textContent = '';
      }, 2500);
      fetchSnapshot();
    });

    if (!state.ro) {
      window.addEventListener('resize', () => {
        for (const refs of state.panels.values()) if (refs.lastItem?.ok) drawChart(refs);
      });
    }

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) fetchSnapshot();
    });

    fetchSnapshot();
  }

  init();
})();
