import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { readSetup } from './setup-source.mjs';
import { deferred, flush } from '../../tests/chat_loader.mjs';

const source = readSetup('views/settings/MiPlaySettings.tsx').replace(/^import[\s\S]*?;\r?\n/gm, '');
const js = ts.transpileModule(source + '\nreturn { form, status, error, phase, targets, pending, act, refresh };', {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText;
const initial = {
  config: { target: '', name: '测试', address: '', controlPort: 8899, speakerAddress: '', phone: '', enabled: false },
  targets: [
    { key: 'x', name: '无效分组', count: 2, available: false },
    { key: 'g', name: '全屋', count: 2, available: true },
  ],
  supported: true, maxReaders: 8, running: false, connected: false, frames: 0, readers: 0, volume: null,
};
const running = { ...initial, running: true, config: { ...initial.config, enabled: true, target: 'g' } };

function setup(options = {}) {
  let mount, unmount, change;
  const input = { active: true };
  const timers = new Map(), calls = [], notifications = [];
  const env = {
    input, state: { config: { server_host: 'http://192.168.1.2:58091/base' } },
    ref: value => ({ value }), reactive: value => value,
    computed: read => ({ get value() { return read(); } }),
    watch: (_, cb) => { change = cb; },
    onMounted: fn => { mount = fn; }, onUnmounted: fn => { unmount = fn; },
    setTimeout: (fn, delay) => { timers.set(fn, delay); return fn; },
    clearTimeout: fn => timers.delete(fn),
    notify: (...args) => notifications.push(args),
    messageOf: e => e.message,
    get: async () => initial,
    post: async (...args) => { calls.push(args); return { preset: 'mp3-192k' }; },
    put: async (path, body) => { calls.push([path, body]); return body.enabled ? running : initial; },
    ...options,
  };
  const vm = new Function(...Object.keys(env), js)(...Object.values(env));
  mount();
  return { ...vm, timers, calls, notifications, unmount, active(value) { input.active = value; change(value); } };
}

test('MiPlay offers only available targets, carries over the LAN IP and keeps drafts on refresh', async () => {
  const h = setup();
  await flush();
  assert.equal(h.form.address, '192.168.1.2');
  assert.equal(h.form.controlPort, 8899);
  assert.equal(h.form.speakerAddress, '');
  assert.deepEqual(h.targets.value, [{ value: 'g', label: '全屋 · 2 台' }]);
  h.form.target = 'g';
  h.form.name = '编辑中';
  h.form.controlPort = '18899';
  h.form.speakerAddress = '192.168.8.2';
  await h.refresh();
  assert.equal(h.form.name, '编辑中');
  assert.equal(h.form.controlPort, '18899');
  assert.equal(h.form.speakerAddress, '192.168.8.2');
  await h.act('check');
  assert.deepEqual(h.calls[0], ['/miplay/check', { ...h.form, controlPort: 18899 }]);
  assert.equal(h.notifications[0][1], 'success');
  assert.match(h.notifications[0][0], /宿主转码.*mp3-192k/);
  assert.equal(h.timers.size, 0);
  await h.act('start');
  assert.equal(h.calls[1][1].enabled, true);
  assert.equal(h.calls[1][1].controlPort, 18899);
  assert.equal(h.calls[1][1].speakerAddress, '192.168.8.2');
  assert.equal(h.phase.value, '等待投放');
  assert.equal(h.timers.size, 1);
  await h.act('stop');
  assert.deepEqual(h.calls[2], ['/miplay/config', { enabled: false }]);
  assert.equal(h.phase.value, '已关闭');
  assert.equal(h.timers.size, 0);
});

test('blank port keeps the default, invalid text is sent to the server for explicit validation', async () => {
  const h = setup();
  await flush();
  h.form.speakerAddress = '192.168.8.2';
  h.form.controlPort = '';
  await h.act('check');
  assert.equal(Object.hasOwn(h.calls[0][1], 'controlPort'), false);
  assert.equal(h.calls[0][1].speakerAddress, '192.168.8.2');
  h.form.controlPort = '12.5';
  await h.act('check');
  assert.equal(h.calls[1][1].controlPort, '12.5');
});

test('a late status cannot undo a write; no duplicate starts or polling after unmount', async () => {
  const delayed = deferred(), start = deferred();
  let reads = 0, writes = 0;
  const h = setup({
    get: () => ++reads === 1 ? initial : delayed.promise,
    put: () => { writes++; return start.promise; },
  });
  await flush();
  const old = h.refresh();
  const pending = h.act('start');
  await h.act('start');
  assert.equal(writes, 1);
  start.resolve(running);
  await pending;
  delayed.resolve(initial);
  await old;
  assert.ok(h.status.value.running);
  assert.equal(h.timers.size, 1);
  h.active(false);
  assert.equal(h.timers.size, 0);
  await h.act('stop');
  assert.equal(writes, 1);
  h.unmount();
  await h.refresh();
  assert.equal(reads, 2);
});

test('media received, dispatch accepted and one or more live readers are different states', async () => {
  const h = setup({ get: async () => ({ ...running, connected: true }) });
  await flush();
  assert.equal(h.phase.value, '手机已连接');
  h.status.value.frames = 4;
  assert.equal(h.phase.value, '正在接收音频');
  h.status.value.dispatched = true;
  assert.equal(h.phase.value, '等待音箱拉流');
  h.status.value.readers = 2;
  assert.equal(h.phase.value, '音箱正在拉流');
  h.unmount();
});

test('a lost write response reads back real state and preserves both errors if that fails', async () => {
  let n = 0;
  const h = setup({
    get: async () => { if (++n === 1) return initial; if (n === 2) return running; throw Error('读取失败'); },
    put: async () => { throw Error('响应丢失'); },
  });
  await flush();
  await h.act('start');
  assert.equal(h.status.value.running, true);
  assert.match(h.error.value, /响应丢失/);
  await h.act('stop');
  assert.equal(h.status.value, null);
  assert.match(h.error.value, /响应丢失.*读取失败/);
  assert.equal(h.timers.size, 0);
});

test('older hosts report the missing API but can clear a saved autostart', async () => {
  const h = setup({ get: async () => ({ ...initial, config: running.config, supported: false, error: '需要升级' }) });
  await flush();
  assert.equal(h.phase.value, '请升级 Songloft');
  assert.equal(h.status.value.error, '需要升级');
  await h.act('check');
  await h.act('start');
  assert.deepEqual(h.calls, []);
  await h.act('stop');
  assert.deepEqual(h.calls, [['/miplay/config', { enabled: false }]]);
  assert.equal(h.timers.size, 0);
});
