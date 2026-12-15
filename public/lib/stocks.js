// 盯盘标的（浏览器与 Node 共用）
export const STOCKS = [
  { code: '600601', symbol: 'sh600601', market: 'sh', board: '沪市主板', name: '方正科技' },
  { code: '002475', symbol: 'sz002475', market: 'sz', board: '深市主板', name: '立讯精密' },
];

export function getStock(code) {
  return STOCKS.find((s) => s.code === String(code)) || null;
}

export function marketSecid(code) {
  const stock = getStock(code);
  if (!stock) throw new Error(`不支持的股票代码：${code}`);
  return `${stock.market === 'sh' ? '1' : '0'}.${stock.code}`;
}

export function marketPrefix(code) {
  const stock = getStock(code);
  if (!stock) throw new Error(`不支持的股票代码：${code}`);
  return stock.market;
}
