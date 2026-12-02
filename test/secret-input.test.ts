import assert from 'node:assert/strict';
import {test} from 'node:test';
import {visibleWidth} from '@earendil-works/pi-tui';
import {SecretInput} from '../src/secret-input.ts';
const key='FIXTURE-KEY-123';
function input(){const values:string[]=[];let cancels=0;const component=new SecretInput({onSubmit:v=>values.push(v),onCancel:()=>cancels++,requestRender:()=>{}});return {component,values,get cancels(){return cancels;}};}
function privateFrames(component:SecretInput){for(const width of [0,1,8,80])for(const line of component.render(width)){
  assert.doesNotMatch(line,/FIXTURE|KEY|123/);assert.ok(visibleWidth(line)<=width);
}}
// Break caught: rendering a native plaintext Input or retaining/forwarding terminal control bytes.
test('typing and Kitty printable keys submit the original key but render only masking',()=>{
  const h=input();h.component.focused=true;h.component.handleInput(key);privateFrames(h.component);h.component.handleInput('\r');
  assert.deepEqual(h.values,[key]);privateFrames(h.component);
  const k=input();k.component.handleInput('\x1b[97u');k.component.handleInput('\r');assert.deepEqual(k.values,['a']);
});
test('backspace and Ctrl-U edit without a plaintext kill or undo history',()=>{
  const h=input();h.component.handleInput('ab💡');h.component.handleInput('\x7f');h.component.handleInput('c');h.component.handleInput('\r');assert.deepEqual(h.values,['abc']);
  const k=input();k.component.handleInput(key);k.component.handleInput('\x15');k.component.handleInput('new');k.component.handleInput('\r');assert.deepEqual(k.values,['new']);
});
test('every split of bracketed paste markers keeps exactly one complete secret',()=>{
  const stream='\x1b[200~'+key+'\x1b[201~';
  for(let split=1;split<stream.length;split++){
    const h=input();h.component.handleInput(stream.slice(0,split));privateFrames(h.component);h.component.handleInput(stream.slice(split));
    privateFrames(h.component);h.component.handleInput('\r');assert.deepEqual(h.values,[key],String(split));h.component.dispose();
  }
  const h=input();for(const char of stream)h.component.handleInput(char);h.component.handleInput('\r');assert.deepEqual(h.values,[key]);
});
test('invalid or oversized paste cannot submit a partial or corrupt key',()=>{
  for(const text of ['a\nb','a\tb','a\x1b]bad','x'.repeat(4097)]){
    const h=input();h.component.handleInput('\x1b[200~'+text+'\x1b[201~');h.component.handleInput('\r');assert.deepEqual(h.values,[]);
    privateFrames(h.component);h.component.handleInput('\x15');h.component.handleInput('ok');h.component.handleInput('\r');assert.deepEqual(h.values,['ok']);
  }
});
test('empty controls and oversized normal input do not submit',()=>{
  for(const text of ['', 'x'.repeat(4097), '\x00','\x1b[999~']){const h=input();h.component.handleInput(text);h.component.handleInput('\r');assert.deepEqual(h.values,[]);h.component.dispose();}
  const h=input();h.component.handleInput('x'.repeat(4096));h.component.handleInput('\r');assert.equal(h.values[0]?.length,4096);
});
test('kitty encoded editing and cancel keys map to backspace, clear and cancel',()=>{
  const h=input();h.component.handleInput(key);h.component.handleInput('\x1b[127u');h.component.handleInput('\x1b[117;5u');h.component.handleInput('new');h.component.handleInput('\r');assert.deepEqual(h.values,['new']);
  const c=input();c.component.handleInput(key);c.component.handleInput('\x1b[27u');assert.equal(c.cancels,1);c.component.handleInput('\r');assert.deepEqual(c.values,[]);privateFrames(c.component);
  const k=input();k.component.handleInput('\x1b[99;5u');assert.equal(k.cancels,1);k.component.handleInput('\r');assert.deepEqual(k.values,[]);
  const e=input();e.component.handleInput('\x1b[128161u');e.component.handleInput('\r');assert.deepEqual(e.values,['💡']);
  const r=input();r.component.handleInput('\x1b[97;1:3u');r.component.handleInput('\r');assert.deepEqual(r.values,[]);
});
test('legacy Escape cancels after disambiguation and clears outstanding paste',t=>{
  t.mock.timers.enable({apis:['setTimeout']});const h=input();h.component.handleInput('\x1b[200~');
  for(let i=0;i<100;i++)h.component.handleInput('x'.repeat(4096));
  h.component.handleInput('\x1b');t.mock.timers.tick(50);assert.equal(h.cancels,1);assert.deepEqual(h.values,[]);
  h.component.handleInput('\r');assert.deepEqual(h.values,[]);privateFrames(h.component);
});
test('clear and disposal discard buffers and never permit stale submission',()=>{
  const h=input();h.component.handleInput(key);h.component.clear();h.component.handleInput('\r');assert.deepEqual(h.values,[]);
  h.component.handleInput(key);h.component.dispose();h.component.handleInput('\r');assert.deepEqual(h.values,[]);privateFrames(h.component);
});
