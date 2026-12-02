import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporary } from './fixtures.ts';
import { loadUsageSettings } from '../src/remote/settings.ts';
test('missing config remains local; valid remote config has normalized base URL', async t => {
  const root=await temporary(t); assert.deepEqual(await loadUsageSettings(root),{});
  await writeFile(join(root,'pi-token-usage.json'),JSON.stringify({remote:{url:'https://example.test/stats/',token:'service-secret'}}));
  assert.equal((await loadUsageSettings(root)).remote?.url,'https://example.test/stats');
});
test('invalid remote configuration is an error, not local fallback or secret disclosure', async t => {
  const root=await temporary(t),file=join(root,'pi-token-usage.json');
  for(const value of ['{',JSON.stringify({remote:{}}),...['http://127.0.0.1:9','ftp://host','https://u:secret@host','https://host/#part','https://host/?q=1','https://host/#','https://host/?'].map(url=>JSON.stringify({remote:{url,token:'HIDDEN'}}))]){
    await writeFile(file,value);
    await assert.rejects(loadUsageSettings(root),e=>e instanceof Error&&!e.message.includes('HIDDEN')&&!e.message.includes('secret'));
  }
  await writeFile(file,JSON.stringify({remote:{url:'http://127.0.0.1:9',token:'service-secret',allowInsecureHttp:true}}));
  assert.equal((await loadUsageSettings(root)).remote?.allowInsecureHttp,true);
});
