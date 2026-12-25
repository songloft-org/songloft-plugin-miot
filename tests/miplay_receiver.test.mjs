import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { deferred, flush, loader } from './chat_loader.mjs';

const load = loader();
const { createRouter } = load('../../../toolchain/packages/plugin-sdk/src/index.ts');
const { MiPlayReceiver } = load('../src/receiver/miplay.ts');
const stream = 'a'.repeat(40);
const settings = { enabled: true, name: '测试妙播', target: '["a","d"]', address: '192.168.1.2', phone: '' };

async function fixture(t, stored) {
  const original = { host: globalThis.songloft, crypto: Object.getOwnPropertyDescriptor(globalThis, 'crypto') };
  const calls = [], sockets = [], warnings = [], commands = [];
  const devices = [{ device_id: 'd', device_name: '客厅', managed: true }];
  const groups = [];
  const configs = {
    getAccounts: async () => [{ id: 'a', devices }],
    getDeviceGroups: async () => groups,
  };
  const mina = {
    getVolume: async () => 25,
    playURLs: async (members, url) => { calls.push(['play', members.length, url]); return members.map(() => true); },
    stopPlay: async (_, id) => { calls.push(['stop', id]); return true; },
    setVolume: async (_, id, v) => { calls.push(['volume', id, v]); return true; },
  };
  let release;
  const owner = {
    getTargets: () => groups[0]?.members || [{ account_id: 'a', device_id: 'd' }],
    beginExternalPlayback: async fn => { release = fn; return true; },
    runExternalPlayback: async fn => { assert.ok(release); return fn(); },
    endExternalPlayback: changed => { const fn = release; release = null; return fn?.(!!changed); },
  };
  const players = { getOrCreate: async () => owner };
  const system = {
    saved: stored && JSON.stringify(stored),
    installed: true,
    info: { protocol: 1, arch: 'arm', port: 40123 },
    hello: { event: 'ready', protocol: 1 },
  };
  const host = {
    storage: {
      get: async () => system.saved,
      set: async (key, value) => { assert.equal(key, 'miplay_receiver_config'); system.saved = value; },
    },
    command: {
      exists: async program => { assert.equal(program, 'miplay-receiver'); return system.installed; },
      exec: async (program, args, options) => {
        commands.push({ program, args, options });
        return { exitCode: 0, stdout: JSON.stringify(system.info), stderr: '' };
      },
    },
    net: {
      tcpConnect: async (host, port) => {
        assert.equal(host, '127.0.0.1');
        assert.equal(port, 40123);
        let data, end;
        const socket = {
          replies: [], closed: false, shutdown: false,
          onData(fn) { data = fn; },
          onClose(fn) { end = fn; },
          emit(event) {
            const bytes = Buffer.from(JSON.stringify(event) + '\n');
            // Split even inside UTF-8 strings, as a real TCP reader can.
            for (let i = 0; i < bytes.length; i += 5) data(bytes.subarray(i, i + 5).toString('base64'));
          },
          disconnect() { end(); },
          async close() { this.closed = true; },
          async send(line) {
            const m = JSON.parse(line);
            if (m.nonce) {
              assert.equal(m.nonce, commands.at(-1).options.env.MIPLAY_NONCE);
              assert.match(m.nonce, /^[0-9a-f]{48}$/);
              this.emit(system.hello);
              if (system.hello.event === 'error') end();
            } else if (m.shutdown) {
              this.shutdown = true;
              end();
            } else this.replies.push(m);
          },
        };
        sockets.push(socket);
        return socket;
      },
    },
    log: { warn: line => warnings.push(line) },
  };
  globalThis.songloft = host;
  Object.defineProperty(globalThis, 'crypto', { value: { randomBytes }, configurable: true });
  const receiver = new MiPlayReceiver(configs, mina, players, (_, id) => calls.push(['invalidate', id]));
  t.after(async () => {
    await receiver.close();
    globalThis.songloft = original.host;
    if (original.crypto) Object.defineProperty(globalThis, 'crypto', original.crypto);
    else delete globalThis.crypto;
  });
  const router = createRouter();
  receiver.register(router);
  await receiver.init();
  async function request(method = 'GET', value, expected = 200) {
    const path = method === 'POST' ? '/miplay/check' : '/miplay/config';
    const body = value === undefined ? undefined : JSON.stringify(value);
    const r = await router.handle({ method, path, body, query: '' });
    const parsed = JSON.parse(r.body);
    assert.equal(r.statusCode, expected, parsed.error);
    return parsed;
  }
  function group() {
    devices.push({ device_id: 'd2', device_name: '书房', managed: true });
    groups.push({ id: 'g', name: '全屋', members: devices.map(d => ({ account_id: 'a', device_id: d.device_id })) });
    return { ...settings, target: '["group","g",""]' };
  }
  return { receiver, owner, players, system, calls, sockets, devices, groups, commands, host, mina, warnings, group, request };
}

test('MiPlay only launches the fixed program for a managed target and private IPv4 addresses', async t => {
  const { request, commands, system, sockets } = await fixture(t);
  for (const change of [
    { enabled: 1 }, { address: '127.0.0.1' }, { phone: '169.254.12.3' }, { address: '8.8.8.8' },
    { phone: '192.168.1.9:200' }, { name: '坏\n名字' }, { target: 'unknown' }, { name: '妙'.repeat(21) },
  ]) await request('PUT', { ...settings, ...change }, 400);
  assert.equal(commands.length, 0);
  system.installed = false;
  assert.match((await request('PUT', settings, 400)).error, /未安装/);
  system.installed = true;
  assert.deepEqual(await request('POST', settings), { arch: 'arm' });
  assert.equal(sockets.length, 0);
  assert.equal(system.saved, undefined);
  await request('PUT', { ...settings, program: 'unknown', url: 'http://example.invalid/' });
  assert.deepEqual(commands.map(c => c.args[0]), ['check', 'launch']);
  for (const c of commands) {
    assert.equal(c.program, 'miplay-receiver');
    assert.equal(c.args.length, 2);
    assert.deepEqual(JSON.parse(c.args[1]), { name: settings.name, address: settings.address, phone: '' });
  }
  assert.deepEqual(JSON.parse(system.saved), settings);
});

test('incompatible, malformed or failed starts never enable autostart', async t => {
  const { request, sockets, system, host } = await fixture(t);
  system.info.protocol = 2;
  assert.match((await request('PUT', settings, 400)).error, /不兼容/);
  Object.assign(system.info, { protocol: 1, port: 65536 });
  assert.match((await request('PUT', settings, 400)).error, /控制端口/);
  assert.equal(sockets.length, 0);
  system.info.port = 40123;
  system.hello = { event: 'error', message: '端口已被占用' };
  assert.match((await request('PUT', settings, 400)).error, /端口已被占用/);
  assert.ok(sockets[0].closed);
  system.hello = { event: 'ready', protocol: 1 };
  host.storage.set = async () => { throw Error('写入失败'); };
  assert.match((await request('PUT', settings, 400)).error, /写入失败/);
  assert.ok(sockets[1].shutdown && sockets[1].closed);
  assert.equal(system.saved, undefined);
  assert.equal((await request()).running, false);
});

test('saved start, overlap protection, manual disable and stale events across restarts', async t => {
  const { request, host, system, sockets, calls } = await fixture(t, settings);
  assert.ok((await request()).running);
  assert.match((await request('PUT', settings, 400)).error, /先停止/);
  system.installed = false;
  await request('PUT', { enabled: false });
  assert.equal(JSON.parse(system.saved).enabled, false);
  assert.equal(JSON.parse(system.saved).target, settings.target);
  system.installed = true;
  const pending = deferred();
  const save = host.storage.set;
  host.storage.set = async (...args) => { await pending.promise; return save(...args); };
  const start = request('PUT', settings);
  await flush();
  assert.match((await request('PUT', settings, 400)).error, /正在切换/);
  pending.resolve();
  await start;
  sockets[0].emit({ event: 'play', stream });
  sockets[0].disconnect();
  await flush();
  assert.deepEqual(calls, []);
  assert.ok((await request()).running);
  sockets[1].disconnect();
  const state = await request();
  assert.ok(!state.running && state.config.enabled);
  assert.match(state.error, /断开/);
});

test('only an active feed can dispatch MP3, coalesced volume including zero, and stop', async t => {
  const { request, sockets: [socket], calls, receiver, mina } = await fixture(t, settings);
  socket.emit({ event: 'getVolume', request: 1 });
  await flush();
  mina.getVolume = async () => -1;
  socket.emit({ event: 'getVolume', request: 2 });
  await flush();
  assert.deepEqual(socket.replies, [{ request: 1, value: 25 }, { request: 2, value: -1 }]);
  assert.match((await request()).error, /音量/);
  socket.emit({ event: 'status', connected: true, bytes: 0, frames: 22, readers: 0, problem: '尚未输出 MP3' });
  assert.match((await request()).error, /MP3/);
  socket.emit({ event: 'status', connected: true, bytes: 7200, frames: 22, readers: 1, problem: '' });
  socket.emit({ event: 'play', stream });
  socket.emit({ event: 'play', stream });
  for (const value of [12, 65, 0]) socket.emit({ event: 'volume', stream, value });
  await flush();
  assert.match(receiver.busyReason(), /接收/);
  assert.deepEqual(calls, [
    ['invalidate', 'd'], ['play', 1, 'http://' + settings.address + ':58839/live/' + stream + '.mp3'], ['volume', 'd', 0],
  ]);
  const state = await request();
  assert.ok(state.dispatched && state.connected && state.readers === 1);
  assert.equal(state.volume, 0);
  socket.emit({ event: 'stop', stream: 'b'.repeat(40) });
  socket.emit({ event: 'stop', stream });
  socket.emit({ event: 'volume', stream, value: 60 });
  await flush();
  assert.deepEqual(calls.slice(3), [['stop', 'd']]);
});

test('target lookup failure releases busy state; dispatch waits for the actual speaker response', async t => {
  const { request, sockets: [s], receiver, mina, players } = await fixture(t, settings);
  const original = players.getOrCreate;
  players.getOrCreate = async () => { throw Error('目标读取失败'); };
  s.emit({ event: 'play', stream });
  await flush();
  assert.equal(receiver.busyReason(), '');
  assert.match((await request()).error, /目标读取失败/);
  players.getOrCreate = original;
  const accepted = deferred();
  mina.playURLs = () => accepted.promise;
  s.emit({ event: 'play', stream });
  await flush();
  assert.equal((await request()).dispatched, false);
  accepted.resolve([true]);
  await flush();
  assert.equal((await request()).dispatched, true);
});

test('stop waits for in-flight playback and releases once; source takeover ignores late events', async t => {
  const { owner, sockets: [s], calls, mina } = await fixture(t, settings);
  const accepted = deferred();
  mina.playURLs = () => accepted.promise;
  s.emit({ event: 'play', stream });
  await flush();
  s.emit({ event: 'stop', stream });
  accepted.resolve([true]);
  await flush();
  assert.deepEqual(calls, [['invalidate', 'd'], ['stop', 'd']]);
  s.emit({ event: 'play', stream });
  await flush();
  owner.endExternalPlayback();
  s.emit({ event: 'volume', stream, value: 25 });
  s.emit({ event: 'stop', stream });
  await flush();
  assert.deepEqual(calls.slice(2), [['invalidate', 'd']]);
});

test('a partially accepted group cast stops every member; a changed group invalidates the receiver', async t => {
  const { group, request, sockets, mina, receiver, calls, groups, system } = await fixture(t);
  const config = group();
  const state = await request();
  assert.deepEqual(state.targets.map(t => t.count), [2]);
  await request('PUT', config);
  mina.playURLs = async () => [true, false];
  sockets[0].emit({ event: 'play', stream });
  await flush();
  assert.match((await request()).error, /部分音箱/);
  assert.deepEqual(calls.slice(-2), [['stop', 'd'], ['stop', 'd2']]);
  groups[0].members[1] = { account_id: 'a', device_id: 'new' };
  await receiver.refreshTarget();
  const stale = await request();
  assert.ok(!stale.running && !stale.targets.find(t => t.key === config.target).available);
  assert.match(stale.error, /分组成员/);
  assert.equal(JSON.parse(system.saved).enabled, false);
  assert.ok(sockets[0].shutdown);
});

test('invalid control events cannot supply a URL or inject an out-of-range volume', async t => {
  const { request, sockets, calls } = await fixture(t);
  for (const event of [{ event: 'play', stream: 'http://example.invalid/' }, { event: 'volume', value: 101, stream }]) {
    await request('PUT', settings);
    sockets.at(-1).emit(event);
    const result = await request();
    assert.ok(!result.running && result.error);
  }
  assert.deepEqual(calls, []);
});
