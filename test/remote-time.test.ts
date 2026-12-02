import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shanghaiTodayRange } from '../src/remote/time.ts';
import { parseRange } from '../src/query.ts';
test('global today uses UTC+8 regardless of host timezone, rolling 24h is unchanged', () => {
  const original=process.env.TZ;
  try { for(const zone of ['UTC','Asia/Shanghai','America/New_York']) {
    process.env.TZ=zone;
    for(const [now,start] of [['2026-11-30T15:59:59Z','2026-11-29T16:00:00Z'],['2026-11-30T16:00:00Z','2026-11-30T16:00:00Z']]){
      const range=shanghaiTodayRange(Date.parse(now));assert.equal(range.start,Date.parse(start));assert.equal(range.end,Date.parse(now));
    }
    assert.equal(parseRange('24h',1800000000000).start,1800000000000-86400000);
  }} finally {if(original===undefined)delete process.env.TZ;else process.env.TZ=original;}
});
