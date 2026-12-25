import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred, flush } from './chat_loader.mjs';
import { fixture, frame, peer, settings } from './miplay_helpers.mjs';

const key = 'miplay_receiver_config';
const mute = frame(12, Buffer.alloc(4));
const off = { enabled: false };

test('only managed targets and private IPv4 addresses are permitted, with no persisted probes', async t => {
  const h = await fixture(t);
  for (const invalid of [{ address: '0.0.0.0' }, { address: '127.0.0.1' }, { address: '224.0.0.251' },
    { phone: '1.1.1.1' }, { name: '\n' }, { target: 'unknown' }]) {
    await h.request('PUT', { ...settings, ...invalid }, 400);
  }
  assert.deepEqual(await h.request('POST', settings), { preset: 'mp3-192k' });
  assert.deepEqual(h.pipes[0].events, ['cancel']);
  assert.equal(h.listeners.size + h.values.size, 0);
  const group = h.group(9);
  assert.equal((await h.request()).targets[0].available, false);
  assert.match((await h.request('PUT', group, 400)).error, /最多支持 8 台/);
});

test('older host, missing encoder, bind errors and failed storage never report successful startup', async t => {
  const h = await fixture(t);
  const { transcode, net, storage } = h.host;
  const { openStream } = transcode;
  delete transcode.openStream;
  assert.equal((await h.request()).supported, false);
  assert.match((await h.request('PUT', settings, 400)).error, /2\.32\.0/);
  transcode.openStream = async () => { throw Error('ffmpeg not configured'); };
  assert.match((await h.request('PUT', settings, 400)).error, /ffmpeg not configured/);
  transcode.openStream = openStream;
  const join = net.udpJoinMulticast;
  net.udpJoinMulticast = async () => { throw Error('组播失败'); };
  assert.match((await h.request('PUT', settings, 400)).error, /组播失败/);
  assert.deepEqual(h.datagrams.at(-1), ['close', 'udp1']);
  assert.equal(h.listeners.size, 0);
  net.udpJoinMulticast = join;
  storage.set = async () => { throw Error('写入失败'); };
  assert.match((await h.request('PUT', settings, 400)).error, /写入失败/);
  assert.equal(h.values.has(key), false);
  assert.equal((await h.request()).running, false);
  assert.equal(h.listeners.size, 0);
});

test('saved settings, discovery, interface selection, UUID lifetime and auth peer filtering', async t => {
  const config = { ...settings, phone: peer };
  const h = await fixture(t, config);
  assert.equal((await h.request()).running, true);
  assert.equal(h.accept(8899, '192.168.1.9').closed, true);
  assert.equal(h.accept(8899, '8.8.8.8').closed, true);
  await h.phone();
  const ad = h.datagrams[1];
  assert.deepEqual(h.datagrams[0], ['join', 'udp1', '224.0.0.251', config.address]);
  assert.deepEqual(ad.slice(3), ['224.0.0.251:5353', config.address, { ttl: 255 }]);
  const bytes = Buffer.from(ad[2], 'latin1');
  assert.ok(bytes.includes(Buffer.from('name=' + config.name)));
  const index = bytes.indexOf('appsData=');
  const data = Buffer.from(bytes.subarray(index + 9, index + bytes[index - 1]).toString(), 'base64');
  assert.equal(data.readUInt16BE(5), 8899);
  assert.equal(JSON.parse(data.subarray(28)).mico.device_id, h.values.get('miplay_device_id'));
  const query = Buffer.from('1234000000010000000000000b5f6d692d636f6e6e656374045f756470056c6f63616c00000c0001', 'hex');
  await h.host.net.deliver({ remoteAddr: peer + ':50000', data: query.toString('base64'), ifIndex: 4 });
  assert.equal(h.datagrams.length, 2);
  await h.host.net.deliver({ remoteAddr: peer + ':50000', data: query.toString('base64'), ifIndex: 3 });
  assert.equal(h.datagrams[2][3], peer + ':50000');
  assert.equal(Buffer.from(h.datagrams[2][2], 'latin1').readUInt16BE(0), 0x1234);
  await h.request('PUT', off);
  assert.deepEqual(h.datagrams.at(-2), ['leave', 'udp1', '224.0.0.251', config.address]);
  assert.deepEqual(h.datagrams.at(-1), ['close', 'udp1']);
  assert.deepEqual(JSON.parse(h.values.get(key)), { ...config, ...off, controlPort: 8899 });
  await h.request('PUT', config);
  assert.deepEqual(h.datagrams.at(-1), ad);
});

test('custom control port drives both the listener and the mDNS advertisement', async t => {
  const h = await fixture(t, { ...settings, controlPort: 9000 });
  assert.equal((await h.request()).running, true);
  assert.ok(h.listeners.has(9000));
  const bytes = Buffer.from(h.datagrams[1][2], 'latin1');
  const index = bytes.indexOf('appsData=');
  const data = Buffer.from(bytes.subarray(index + 9, index + bytes[index - 1]).toString(), 'base64');
  assert.equal(data.readUInt16BE(5), 9000);
  assert.equal(JSON.parse(h.values.get(key)).controlPort, 9000);
});

test('overlapping operations, unexpected listener loss and stale callbacks after restart', async t => {
  const h = await fixture(t);
  const probe = deferred();
  const open = h.host.transcode.openStream;
  h.host.transcode.openStream = () => probe.promise;
  const task = h.request('PUT', settings);
  await flush();
  assert.match((await h.request('PUT', off, 400)).error, /正在切换/);
  probe.resolve({ cancel: async () => {} });
  await task;
  h.host.transcode.openStream = open;
  const old = h.listeners.get(8899);
  old.end('监听失败');
  await flush();
  assert.match((await h.request()).error, /监听失败/);
  assert.equal(h.listeners.size, 0);
  await h.request('PUT', settings);
  old.end('过期回调');
  assert.ok((await h.request()).running);
  h.devices.length = 0;
  delete h.host.net.tcpListen;
  await h.request('PUT', off);
  assert.equal(JSON.parse(h.values.get(key)).enabled, false);
});

test('WFD uses one live transcode, dispatches only after MP3, preserves zero volume and drains on close', async t => {
  const h = await fixture(t, settings);
  const { phone, pipe } = await h.cast();
  assert.equal(h.pipes.filter(p => !p.events.includes('cancel')).length, 1);
  assert.equal(pipe.writes[0].length, 188);
  assert.equal(pipe.writes[0][0], 71);
  assert.deepEqual(h.commands.at(-1), { input: { format: 'mpegts', codec: 'aac' }, output: { preset: 'mp3-192k' } });
  assert.match(h.receiver.busyReason(), /接收/);
  await phone.receive(Buffer.concat([frame(12, Buffer.from([0, 0, 0, 80])), mute]));
  assert.deepEqual(h.calls, []);
  pipe.emit(Buffer.from([255, 251]));
  await flush();
  pipe.emit(Buffer.alloc(256));
  await flush();
  const url = h.calls[1][2];
  assert.match(url, /^http:\/\/192\.168\.1\.2:58091\/music\/api\/v1\/jsplugin\/miot\/miplay\/live\/[0-9a-f]{40}\.mp3$/);
  assert.deepEqual(h.calls, [['invalidate', 'd'], ['play', 1, url], ['volume', 'd', 0]]);
  const state = await h.request();
  assert.ok(state.dispatched && state.connected && !state.readers);
  assert.equal(state.volume, 0);
  assert.equal(state.bytes, 258);
  await phone.receive(frame(2));
  await flush();
  assert.deepEqual(pipe.events, ['EOF', 'result', 'cancel']);
  assert.deepEqual(h.calls[3], ['stop', 'd']);
  assert.ok(h.sockets.every(s => s.closed));
  assert.equal(h.receiver.busyReason(), '');
  assert.ok(!(await h.request()).connected);
});

test('a failed lookup releases the cast and a replacement waits for speaker acknowledgement', async t => {
  const h = await fixture(t, settings);
  const original = h.players.getOrCreate;
  h.players.getOrCreate = async () => { throw Error('目标读取失败'); };
  (await h.cast()).pipe.emit(Buffer.of(1));
  await flush();
  assert.equal(h.receiver.busyReason(), '');
  assert.match((await h.request()).error, /目标读取失败/);
  h.players.getOrCreate = original;
  const accepted = deferred();
  h.mina.playURLs = () => accepted.promise;
  (await h.cast()).pipe.emit(Buffer.of(2));
  await flush();
  assert.equal((await h.request()).dispatched, false);
  accepted.resolve([true]);
  await flush();
  assert.equal((await h.request()).dispatched, true);
});

test('stop waits for in-flight commands and a new source revokes the old stream without stopping its successor', async t => {
  const h = await fixture(t, settings);
  const accepted = deferred();
  h.mina.playURLs = () => accepted.promise;
  const first = await h.cast();
  first.pipe.emit(Buffer.of(1));
  await flush();
  const stopping = h.request('PUT', off);
  await flush();
  assert.deepEqual(h.calls, [['invalidate', 'd']]);
  accepted.resolve([true]);
  await stopping;
  assert.deepEqual(h.calls[1], ['stop', 'd']);
  assert.deepEqual(first.pipe.events, ['cancel']);
  await h.request('PUT', settings);
  const second = await h.cast();
  second.pipe.emit(Buffer.of(2));
  await flush();
  h.owner.endExternalPlayback();
  await second.phone.receive(mute);
  await flush();
  assert.ok(second.phone.closed);
  assert.deepEqual(h.calls.slice(2), [['invalidate', 'd']]);
});

test('partial dispatch stops both members and changing group membership clears autostart', async t => {
  const h = await fixture(t);
  const config = h.group();
  await h.request('PUT', config);
  h.mina.playURLs = async () => [true, false];
  (await h.cast()).pipe.emit(Buffer.of(1));
  await flush();
  assert.match((await h.request()).error, /部分音箱/);
  assert.deepEqual(h.calls.slice(-2), [['stop', 'd'], ['stop', 'd2']]);
  h.groups[0].members[1] = { account_id: 'a', device_id: 'new' };
  await h.receiver.refreshTarget();
  const stale = await h.request();
  assert.ok(!stale.running && !stale.targets.find(t => t.key === config.target).available);
  assert.match(stale.error, /分组成员/);
  assert.equal(JSON.parse(h.values.get(key)).enabled, false);
  assert.equal(h.listeners.size, 0);
});

test('stop reports a rejected speaker command after closing local resources and disabling autostart', async t => {
  const h = await fixture(t, settings);
  const { pipe } = await h.cast();
  pipe.emit(Buffer.of(1));
  await flush();
  h.mina.stopPlay = async () => false;
  assert.match((await h.request('PUT', off, 400)).error, /未确认停止/);
  const status = await h.request();
  assert.match(status.error, /未确认停止/);
  assert.ok(!status.running && !status.config.enabled && !h.listeners.size);
  assert.ok(h.sockets.every(socket => socket.closed));
  assert.deepEqual(pipe.events, ['cancel']);
});

test('a listener lost during discovery cannot persist an enabled receiver', async t => {
  const h = await fixture(t);
  h.host.net.udpSend = async () => h.listeners.get(8899)?.end('监听中断');
  assert.match((await h.request('PUT', settings, 400)).error, /监听中断/);
  assert.equal(h.values.has(key), false);
  assert.equal((await h.request()).running, false);
  assert.equal(h.listeners.size, 0);
});

test('an empty live transcode, dropped media and lost ownership remain visible without stale playback', async t => {
  const h = await fixture(t, settings);
  const { phone } = await h.cast();
  await phone.receive(frame(2));
  await flush();
  assert.match((await h.request()).error, /未收到宿主转码输出/);
  const { media } = await h.cast();
  media.end({ dropped: 188 });
  await flush();
  assert.match((await h.request()).error, /音频.*丢失 188/);
  h.owner.beginExternalPlayback = async () => false;
  (await h.cast()).pipe.emit(Buffer.of(1));
  await flush();
  assert.match((await h.request()).error, /控制权/);
  assert.equal(h.receiver.busyReason(), '');
  assert.deepEqual(h.calls, [['invalidate', 'd']]);
});
