import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { scanUsage } from '../src/scanner.ts';
import { collectUsage } from '../src/collector.ts';
import { recordKey } from '../src/query.ts';
import { temporary, session, message, header } from './fixtures.ts';

test('raw scan keeps source evidence before model filtering and reconciliation', async t => {
  const root = await temporary(t), dir = join(root, 'sessions'); await mkdir(dir);
  const entry = message('same', 10);
  await session(join(dir, 'a.jsonl'), [entry]);
  await session(join(dir, 'fork.jsonl'), [entry], { ...header, id: 'fork', parentSession: 'a.jsonl' } as any);
  await appendFile(join(dir, 'a.jsonl'), '{"unfinished":');
  const scan = await scanUsage({ roots: [dir, dir, root], cacheDir: join(root, 'cache') });
  assert.equal(scan.records.length, 2);
  assert.equal(new Set(scan.records.map(r => r.source)).size, 2);
  assert.equal(scan.sources.length, 2);
  assert.equal(scan.sources.find(s => s.path === join(dir, 'a.jsonl'))?.sessionKey, recordKey(header.id));
  assert.ok(scan.sources.some(s => s.parentSource === join(dir, 'a.jsonl')));
  assert.ok(scan.warnings.some(w => w.includes('末行尚未写完')));
  const report = await collectUsage({ roots: [dir], cacheDir: join(root, 'cache'), range: {
    start: 0, end: Date.now(), amount: 1, unit: 'h' }, allowedModels: [{ provider: 'provider-a', id: 'model-a' }] });
  assert.equal(report.usage.totalTokens, 10);
});

test('cancelled background scans stop without publishing/cache writes',async t=>{
  const dir=await temporary(t),controller=new AbortController();controller.abort();
  await assert.rejects(scanUsage({roots:[dir],cacheDir:join(dir,'cache'),signal:controller.signal}));
});
test('v4 cache upgrades from source without deleting sessions', async t => {
  const root = await temporary(t), source = join(root, 's.jsonl'), cacheDir = join(root, 'cache');
  await session(source, [message()]);
  await scanUsage({ roots: [source], cacheDir });
  const cacheFile = join(cacheDir, recordKey(source) + '.json');
  const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
  assert.equal(cached.version, 5);
  assert.equal(cached.sessionKey, recordKey(header.id));
  cached.version = 4; delete cached.sessionKey;
  await writeFile(cacheFile, JSON.stringify(cached));
  const next = await scanUsage({ roots: [source], cacheDir });
  assert.equal(next.sources[0].sessionKey, recordKey(header.id));
  assert.equal(JSON.parse(await readFile(cacheFile, 'utf8')).version, 5);
  assert.ok((await readFile(source, 'utf8')).includes('PRIVATE-BODY'));
});
