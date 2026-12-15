import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTencentQuote, parseTencentMinute, parseEastmoneyTrends } from '../public/lib/parse.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(dir, 'fixtures', name), 'utf8');
const fixtureJson = (name) => JSON.parse(fixture(name));

test('腾讯报价：同一响应中按代码取到两只股票', () => {
  const text = fixture('tencent-quotes-2026-12-15.txt');
  const sh = parseTencentQuote(text, '600601');
  const sz = parseTencentQuote(text, '002475');

  assert.equal(sh.name, '方正科技');
  assert.equal(sh.symbol, 'sh600601');
  assert.equal(sh.price, 8.62);
  assert.equal(sh.preClose, 8.88);
  assert.equal(sh.dataTime, '2026-12-15 10:01:27');

  assert.equal(sz.name, '立讯精密');
  assert.equal(sz.symbol, 'sz002475');
  assert.equal(sz.price, 44.49);
  assert.equal(sz.preClose, 45.42);
  assert.equal(sz.volume, 145404);
  assert.equal(sz.amount, 649740644);
  assert.equal(sz.limitUp, 49.96);
  assert.equal(sz.limitDown, 40.88);
});

test('腾讯报价：请求的代码不在响应里时明确报错', () => {
  assert.throws(() => parseTencentQuote('v_sh600601="1~方正科技~600601~8.62"', '002475'), /未返回 002475/);
});

test('腾讯分时（002475）：按 symbol 取节点，累计量额差分正确', () => {
  const intraday = parseTencentMinute(fixtureJson('tencent-minute-002475-2026-12-15.json'), 'sz002475');
  assert.equal(intraday.code, '002475');
  assert.equal(intraday.date, '2026-12-15');
  assert.equal(intraday.preClose, 45.42);
  assert.ok(intraday.series.length >= 30);

  const first = intraday.series[0];
  assert.equal(first.time, '09:30');
  assert.equal(first.vol, 2598);
  assert.equal(first.amount, 11691000);

  const second = intraday.series[1];
  assert.equal(second.vol, 10989 - 2598);
  assert.ok(second.avg > 0 && second.avg < 46);
  assert.ok(!intraday.series.some((b) => b.time === '13:00' && b.vol === 0));
});

test('东财分时（002475）：去掉集合竞价行，只保留连续竞价时段', () => {
  const intraday = parseEastmoneyTrends(fixtureJson('em-trends-002475-2026-12-15.json'));
  assert.equal(intraday.code, '002475');
  assert.equal(intraday.date, '2026-12-15');
  assert.equal(intraday.preClose, 45.42);
  assert.equal(intraday.series[0].time, '09:30');
  assert.ok(intraday.series.every((b) => b.time >= '09:30' && b.time <= '15:00'));
  assert.ok(intraday.series.every((b) => b.close > 0));
});
