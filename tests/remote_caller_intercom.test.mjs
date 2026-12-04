import assert from 'node:assert/strict';
import test from 'node:test';
import { loader } from './chat_loader.mjs';

const load = loader();
const { RemoteCallerIntercom } = load('../src/conversation/remote-caller-intercom.ts');
const { ConfigManager } = load('../src/config/manager.ts');
const { registerVoiceCommandHandlers } = load('../src/handlers/voice_command.ts');
const { createRouter } = load('../../../toolchain/packages/plugin-sdk/src/index.ts');

function createHarness(t) {
  const sent = [];
  const spoken = [];
  const timers = new Map();
  const storage = new Map();
  const original = { songloft: globalThis.songloft, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  t.after(() => Object.assign(globalThis, original));
  let timerId = 0;
  globalThis.songloft = {
    comm: { send: async (to, action, payload) => { sent.push({ to, action, payload }); } },
    log: { info() {}, warn() {}, error() {} },
    storage: {
      get: async key => storage.get(key),
      set: async (key, value) => { storage.set(key, value); },
    },
  };
  globalThis.setTimeout = (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; };
  globalThis.clearTimeout = id => timers.delete(id);
  const config = new ConfigManager();
  const router = createRouter();
  registerVoiceCommandHandlers(router, config, {}, {});
  const voiceCommands = async (method, commands) => JSON.parse((await router.handle({
    method, path: '/voice-commands', body: commands ? JSON.stringify({ commands }) : undefined,
  })).body);
  const intercom = new RemoteCallerIntercom(
    async (_account, _device, text) => spoken.push(text),
    () => config.getVoiceCommands(),
  );
  const message = text => ({
    account_id: 'account-1',
    device_id: 'device-1',
    device_name: '客厅音箱',
    message: {
      request_id: 'req-' + sent.length, timestamp_ms: 1700000000000 + sent.length,
      response: { answer: [{ question: text }] },
    },
  });
  return { intercom, sent, spoken, timers, message, voiceCommands };
}

test('发信息 enters mode, sends a prompt, and does not forward the control phrase as chat', async t => {
  const h = createHarness(t);
  assert.equal(await h.intercom.handle(h.message('发信息。')), true);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].action, 'miot.intercom.mode');
  assert.equal(h.sent[0].payload.active, true);
  assert.deepEqual(h.spoken, ['已进入对讲模式，请说。']);
  assert.equal([...h.timers.values()].length, 0, 'idle timer starts after the first recognized message');
  h.intercom.close();
});

test('active mode forwards recognized text, then exits by voice without forwarding the control phrase', async t => {
  const h = createHarness(t);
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

test('60 seconds after the last recognized text automatically exits mode', async t => {
  const h = createHarness(t);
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

test('saved custom commands enter and exit intercom, and their switches take effect live', async t => {
  const h = createHarness(t);
  const commands = (await h.voiceCommands('GET')).data.commands;
  const enter = commands.find(c => c.type === 'remote_caller_intercom_enter');
  const exit = commands.find(c => c.type === 'remote_caller_intercom_exit');
  enter.keywords.push('开始家庭对讲');
  exit.keywords.push('结束家庭对讲');
  enter.enabled = exit.enabled = true;
  assert.equal((await h.voiceCommands('POST', commands)).success, true);
  assert.equal(await h.intercom.handle(h.message('开始家庭对讲。')), true);
  assert.equal(await h.intercom.handle(h.message('结束家庭对讲！')), true);
  assert.deepEqual(h.sent.map(({ action, payload }) => [action, payload.active]), [
    ['miot.intercom.mode', true], ['miot.intercom.mode', false],
  ]);
  assert.equal(await h.intercom.handle(h.message('下一首')), false);

  enter.enabled = exit.enabled = false;
  assert.equal((await h.voiceCommands('POST', commands)).success, true);
  assert.equal(await h.intercom.handle(h.message('开始家庭对讲')), false);
  assert.equal(await h.intercom.handle(h.message('发信息')), true);
  assert.equal(await h.intercom.handle(h.message('退出对讲')), true);
  h.intercom.close();
});
