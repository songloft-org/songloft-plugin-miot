import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const source = readFileSync(new URL('../src/conversation/remote-caller-intercom.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
});

function createHarness() {
  const sent = [];
  const spoken = [];
  const timers = new Map();
  let timerId = 0;
  globalThis.songloft = {
    comm: { send: async (to, action, payload) => { sent.push({ to, action, payload }); } },
    log: { info() {}, warn() {}, error() {} },
  };
  globalThis.setTimeout = (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; };
  globalThis.clearTimeout = id => timers.delete(id);
  const module = { exports: {} };
  new Function('require', 'exports', outputText)(name => {
    assert.equal(name, './query');
    return { conversationQuery: message => message.text || '' };
  }, module.exports);
  const { RemoteCallerIntercom } = module.exports;
  const intercom = new RemoteCallerIntercom(async (_account, _device, text) => spoken.push(text));
  const message = text => ({
    account_id: 'account-1',
    device_id: 'device-1',
    device_name: '客厅音箱',
    text,
    message: { request_id: 'req-' + sent.length, timestamp_ms: 1700000000000 + sent.length },
  });
  return { intercom, sent, spoken, timers, message };
}

test('发信息 enters mode, sends a prompt, and does not forward the control phrase as chat', async () => {
  const h = createHarness();
  assert.equal(await h.intercom.handle(h.message('发信息。')), true);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].action, 'miot.intercom.mode');
  assert.equal(h.sent[0].payload.active, true);
  assert.deepEqual(h.spoken, ['已进入对讲模式，请说。']);
  assert.equal([...h.timers.values()].length, 0, 'idle timer starts after the first recognized message');
  h.intercom.close();
});

test('active mode forwards recognized text, then exits by voice without forwarding the control phrase', async () => {
  const h = createHarness();
  await h.intercom.handle(h.message('发信息'));
  assert.equal(await h.intercom.handle(h.message('晚饭几点开始？')), true);
  assert.equal(h.sent[1].action, 'miot.intercom.message');
  assert.equal(h.sent[1].payload.text, '晚饭几点开始？');
  assert.equal([...h.timers.values()].length, 1);
  assert.equal(await h.intercom.handle(h.message('退出对讲！')), true);
  assert.equal(h.sent.at(-1).action, 'miot.intercom.mode');
  assert.equal(h.sent.at(-1).payload.active, false);
  assert.deepEqual(h.spoken, ['已进入对讲模式，请说。', '已退出对讲模式。']);
  assert.equal(h.sent.filter(item => item.action === 'miot.intercom.message').length, 1);
  h.intercom.close();
});

test('60 seconds after the last recognized text automatically exits mode', async () => {
  const h = createHarness();
  await h.intercom.handle(h.message('发信息'));
  await h.intercom.handle(h.message('我在厨房'));
  const timer = [...h.timers.values()][0];
  assert.equal(timer.ms, 60_000);
  timer.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.sent.at(-1).action, 'miot.intercom.mode');
  assert.equal(h.sent.at(-1).payload.active, false);
  assert.equal(h.sent.at(-1).payload.reason, 'timeout');
  assert.equal(h.spoken.at(-1), '对讲模式已超时退出。');
  h.intercom.close();
});
