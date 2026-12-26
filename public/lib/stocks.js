// 盯盘标的解析（浏览器与 Node 共用）：按 6 位代码识别沪深 A 股市场、板块与行情符号
// 不再固定股票清单，默认盯盘 600601 + 002475，其余代码由用户配置

export const DEFAULT_CODES = ['600601', '002475'];
export const MAX_STOCKS = 8;

// 6 位 A 股代码段 → 交易所与板块
const BOARD_RULES = [
  { re: /^(600|601|603|605)\d{3}$/, market: 'sh', board: '沪市主板' },
  { re: /^(688|689)\d{3}$/, market: 'sh', board: '科创板' },
  { re: /^(000|001|002|003|004)\d{3}$/, market: 'sz', board: '深市主板' },
  { re: /^(300|301)\d{3}$/, market: 'sz', board: '创业板' },
];

export function normalizeCode(input) {
  return String(input ?? '')
    .trim()
    .toLowerCase()
    .replace(/^(sh|sz|bj)/, '')
    .replace(/\.(sh|sz|bj)$/, '')
    .trim();
}

// 返回 { code, symbol, market, board, name }；不支持的代码返回 null
export function resolveStock(code) {
  const c = normalizeCode(code);
  for (const r of BOARD_RULES) {
    if (r.re.test(c)) {
      return { code: c, symbol: `${r.market}${c}`, market: r.market, board: r.board, name: c };
    }
  }
  return null;
}

export function isValidCode(code) {
  return resolveStock(code) !== null;
}

export function describeInvalidCode(code) {
  const c = normalizeCode(code);
  if (/^(4|8|92)\d{5}$/.test(c)) return `${c} 是北交所代码，暂不支持（仅支持沪深 A 股）`;
  if (/^(900|200)\d{3}$/.test(c)) return `${c} 是 B 股代码，暂不支持（仅支持沪深 A 股）`;
  if (!/^\d{6}$/.test(c)) return `「${String(code ?? '').trim()}」不是 6 位股票代码`;
  return `${c} 不是可识别的沪深 A 股代码（支持 60/68/00/30 开头）`;
}

// 从用户输入（可含逗号、空格、中文逗号分隔的多个代码）解析出代码列表，去重
export function parseCodeList(input) {
  const raw = String(input ?? '')
    .split(/[\s,，、;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const valid = [];
  const invalid = [];
  const dup = [];
  for (const item of raw) {
    const c = normalizeCode(item);
    if (!isValidCode(c)) {
      invalid.push(item);
      continue;
    }
    if (valid.includes(c)) {
      dup.push(c);
      continue;
    }
    valid.push(c);
  }
  return { valid, invalid, dup };
}

export function getStock(code) {
  return resolveStock(code);
}

export function marketSecid(code) {
  const stock = resolveStock(code);
  if (!stock) throw new Error(`不支持的股票代码：${code}`);
  return `${stock.market === 'sh' ? '1' : '0'}.${stock.code}`;
}

export function marketPrefix(code) {
  const stock = resolveStock(code);
  if (!stock) throw new Error(`不支持的股票代码：${code}`);
  return stock.market;
}
