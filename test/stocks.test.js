import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CODES,
  MAX_STOCKS,
  normalizeCode,
  resolveStock,
  isValidCode,
  describeInvalidCode,
  parseCodeList,
  marketSecid,
} from '../public/lib/stocks.js';
import { parseTencentQuote, parseTencentMinute } from '../public/lib/parse.js';

test('默认盯盘列表保持 600601 + 002475', () => {
  assert.deepEqual(DEFAULT_CODES, ['600601', '002475']);
  assert.deepEqual(resolveStock('600601'), { code: '600601', symbol: 'sh600601', market: 'sh', board: '沪市主板', name: '600601' });
  assert.deepEqual(resolveStock('002475'), { code: '002475', symbol: 'sz002475', market: 'sz', board: '深市主板', name: '002475' });
});

test('任意沪深 A 股代码按代码段识别市场、板块与行情符号', () => {
  assert.equal(resolveStock('600519').symbol, 'sh600519');
  assert.equal(resolveStock('688981').board, '科创板');
  assert.equal(resolveStock('601318').board, '沪市主板');
  assert.equal(resolveStock('300750').symbol, 'sz300750');
  assert.equal(resolveStock('300750').board, '创业板');
  assert.equal(resolveStock('000001').market, 'sz');
  assert.equal(marketSecid('600519'), '1.600519');
  assert.equal(marketSecid('300750'), '0.300750');
});

test('代码规范化与非法代码提示', () => {
  assert.equal(normalizeCode(' sh600519 '), '600519');
  assert.equal(normalizeCode('300750.SZ'), '300750');
  assert.ok(isValidCode('002594'));
  assert.equal(resolveStock('830799'), null);
  assert.match(describeInvalidCode('830799'), /北交所/);
  assert.match(describeInvalidCode('12345'), /6 位/);
  assert.match(describeInvalidCode('abc123'), /6 位/);
  assert.match(describeInvalidCode('999999'), /不是可识别/);
});

test('一次输入多个代码：去重、区分合法与非法', () => {
  const r = parseCodeList('600519， 300750 600519 sh000001 999999');
  assert.deepEqual(r.valid, ['600519', '300750', '000001']);
  assert.deepEqual(r.invalid, ['999999']);
  assert.deepEqual(r.dup, ['600519']);
  assert.ok(MAX_STOCKS >= 4);
});

test('任意代码的腾讯报价/分时解析：名称取自行情返回，不再写死两只股票', () => {
  const quoteText = 'v_sh600519="1~贵州茅台~600519~1531.49~1526.75~1518.75~20681~13018~7663~1531.30~1~1531.26~1~1531.14~1~1531.11~1~1531.10~1~1531.09~1~1531.05~1~1531.00~1~1530.99~1~1531.30~2~1531.31~3~1531.32~4~1531.33~5~1531.34~6~20261225150000~5.49~0.36~1535.00~1516.00~1531.49/20681/3183500000~20681~2060~0.16~1.2~~1535.00~1516.00~1.25~19000~18900~0.5~1531.2~1517~1.1~1.1";';
  const q = parseTencentQuote(quoteText, '600519');
  assert.equal(q.name, '贵州茅台');
  assert.equal(q.symbol, 'sh600519');
  assert.equal(q.price, 1531.49);

  const minute = parseTencentMinute(
    { data: { sh600519: { data: { date: '20261225', data: ['0930 1518.75 403 61205625.00', '0931 1527.61 811 123477369.71'] }, qt: { sh600519: ['1', '贵州茅台', '600519', '1531.49', '1526.75'] } } } },
    'sh600519'
  );
  assert.equal(minute.code, '600519');
  assert.equal(minute.preClose, 1526.75);
  assert.equal(minute.series.length, 2);
  assert.equal(minute.series[1].vol, 408);
});
