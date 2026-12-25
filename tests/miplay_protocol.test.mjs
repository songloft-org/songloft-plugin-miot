import assert from 'node:assert/strict';
import test from 'node:test';
import { flush } from './chat_loader.mjs';
import { fixture, frame, load, peer, settings } from './miplay_helpers.mjs';
import { envelope, sender } from './miplay_safety.mjs';

const { Input } = load('../src/receiver/miplay/wire.ts');
const { MediaInput } = load('../src/receiver/miplay/wfd.ts');
const { Advertisement } = load('../src/receiver/miplay/discovery.ts');

test('legacy challenge is mandatory, OPEN is bound to its peer, and malformed controls never start FFmpeg', async t => {
  const h = await fixture(t, settings);
  for (const data of [frame(0x29, 'invalid'), frame(0x0e), Buffer.alloc(9), Buffer.from('2400000000ffffffff', 'hex')]) {
    const socket = h.accept(8899);
    await socket.receive(data);
    await flush();
    assert.equal(socket.closed, true);
  }
  for (const invalid of [
    frame(0, 'wfd://' + peer + ':7236?mirrorMode=2\0'),
    Buffer.concat([frame(0x40, '{}'), frame(0, 'wfd://192.168.1.11:7236?mirrorMode=2\0')]),
    Buffer.concat([frame(0x40, '{}'), frame(0, 'wfd://' + peer + ':65536?mirrorMode=2\0')]),
    frame(12, Buffer.from([0, 0, 0, 101])),
    frame(0x1400, envelope('cmd', { authKeyTypes: 0 })),
  ]) {
    const socket = await h.phone();
    await socket.receive(invalid);
    await flush();
    assert.equal(socket.closed, true);
  }
  assert.equal(h.sockets.length + h.calls.length, 0);
  assert.deepEqual(h.pipes.map(p => p.events), [['cancel']]);
  assert.ok((await h.request()).running);
});

for (const mode of ['type-2', 'type-1-compat']) {
  test('mutual authentication on a custom port keeps CBC direction state across frames: ' + mode, async t => {
    const h = await fixture(t, { ...settings, controlPort: 18899 });
    const socket = await h.phone(18899);
    const tx = sender(socket.localAddr, socket.remoteAddr, mode);
    await socket.receive(frame(0x1400, tx.offer, 12));
    const pair = socket.sent.at(-1);
    assert.equal(pair.readUInt16BE(1), 0x1401);
    const next = 9 + pair.readUInt32BE(5);
    assert.equal(pair.readUInt16BE(next + 1), 0x1402);
    await socket.receive(frame(0x1402, tx.challenge(), 13));
    const answer = tx.answer(pair.subarray(next + 9));
    const ack = socket.sent.at(-1);
    assert.equal(ack.readUInt16BE(1), 0x1403);
    tx.verify(ack.subarray(9));
    await socket.receive(Buffer.concat([frame(0x1403, answer, 14), frame(0x0e, tx.seal(Buffer.alloc(0)), 15)]));
    assert.equal(socket.sent.at(-1).readUInt16BE(1), 15);
    assert.equal(tx.open(socket.sent.at(-1).subarray(9)).readUInt32BE(1), 25);
    await socket.receive(frame(0, tx.seal(Buffer.from('wfd://' + peer + ':7236?mirrorMode=2')), 16));
    await flush();
    assert.equal((await h.request()).connected, true);
    const start = socket.sent.length;
    const { pipe } = await h.startMedia(socket, false);
    pipe.emit(Buffer.of(1));
    await flush();
    await socket.receive(frame(12, tx.seal(Buffer.of(0, 0, 0, 100)), 17));
    await flush();
    await socket.receive(frame(26, tx.seal(Buffer.alloc(0)), 18));
    const replies = [];
    for (let data of socket.sent.slice(start)) {
      while (data.length) {
        const end = 9 + data.readUInt32BE(5);
        replies.push([data.readUInt16BE(1), data.readUInt16BE(3), tx.open(data.subarray(9, end)).toString('hex')]);
        data = data.subarray(end);
      }
    }
    assert.deepEqual(replies.map(([op, seq]) => [op, seq]), [[34, 1], [34, 2], [13, 17], [34, 3], [27, 18]]);
    assert.deepEqual(replies.slice(2).map(r => r[2]), ['', '06766f6c756d650700000064', '']);
    const corrupt = tx.seal(Buffer.alloc(0));
    corrupt[9] ^= 1;
    await socket.receive(frame(26, corrupt, 19));
    await flush();
    assert.match((await h.request()).error, /校验/);
    assert.ok(h.sockets.every(s => s.closed));
  });
}

test('K70 Pro framing still requires the correct envelope direction and mutual authentication', async t => {
  const h = await fixture(t, settings);
  for (const testCase of ['direction', 'invalid ack', 'incomplete']) {
    const socket = await h.phone();
    const tx = sender(socket.localAddr, socket.remoteAddr, 'type-1-compat');
    await socket.receive(frame(0x1400, tx.offer));
    if (testCase === 'direction') {
      await socket.receive(frame(0x1403, tx.challenge()));
    } else {
      await socket.receive(frame(0x1402, tx.challenge()));
      assert.equal(socket.closed, false);
      if (testCase === 'invalid ack') {
        await socket.receive(frame(0x1403, tx.seal(envelope('ack', { result: '0', authMsgAck: '0'.repeat(64) }))));
      } else {
        await socket.receive(frame(0x0e, tx.seal(Buffer.alloc(0))));
      }
    }
    await flush();
    assert.ok(socket.closed);
    assert.equal((await h.request()).connected, false);
  }
  assert.equal(h.calls.length + h.sockets.length, 0);
});

test('an incomplete safety handshake cannot issue commands, failed volume reads never look like mute', async t => {
  const h = await fixture(t, settings);
  const socket = await h.phone();
  const tx = sender(socket.localAddr, socket.remoteAddr);
  await socket.receive(frame(0x1400, tx.offer));
  await socket.receive(frame(0x0e, tx.seal(Buffer.alloc(0))));
  await flush();
  assert.ok(socket.closed);
  assert.match((await h.request()).error, /双向认证/);
  const second = await h.phone();
  h.mina.getVolume = async () => -1;
  await second.receive(frame(0x0e));
  await flush();
  assert.match((await h.request()).error, /音量/);
  assert.ok(!second.sent.some(data => data.readUInt16BE(1) === 15));
  assert.deepEqual(h.calls, []);
});

test('media, FFmpeg output and negotiated RTSP are all required for playback', async t => {
  const h = await fixture(t, settings);
  const socket = await h.phone();
  await socket.receive(Buffer.concat([frame(0x40, '{}'), frame(0, 'wfd://' + peer + ':7236?mirrorMode=2\0')]));
  await flush();
  assert.equal(h.sockets.length, 3);
  assert.ok(h.accept(8899).closed);
  h.sockets[2].receive(Buffer.from('240000c88021', 'hex'));
  await h.sockets[0].receive('RTSP/1.0 200 OK\r\nCSeq: 1\r\n\r\n');
  await flush();
  assert.ok(h.sockets.every(s => s.closed));
  assert.deepEqual(h.pipes.map(p => p.events), [['cancel']]);
  assert.match((await h.request()).error, /WFD/);
  const { pipe, media } = await h.cast();
  await media.receive(Buffer.from('24000001', 'hex'));
  await flush();
  assert.deepEqual(pipe.events, ['cancel']);
  assert.equal(h.calls.length, 0);
  assert.match((await h.request()).error, /媒体帧/);
});

test('media framing is incremental and batches TS without exceeding 64 KiB writes', async t => {
  await fixture(t, settings);
  const input = new MediaInput();
  const packet = Buffer.from(Array.from({ length: 204 }, (_, i) => (i * 71) % 256));
  packet.set([36, 0, 0, 200, 128, 161]);
  packet[16] = 0x47;
  input.push(packet.subarray(0, 16).toString('base64'));
  assert.equal(input.take(), undefined);
  input.push(packet.subarray(16).toString('base64'));
  input.push(Buffer.concat(Array(400).fill(packet)).toString('base64'));
  const batches = [input.take(), input.take()];
  assert.equal(batches[0].frames + batches[1].frames, 401);
  for (const { data, frames } of batches) {
    const ts = Buffer.from(data, 'base64');
    assert.ok(ts.length <= 65536);
    assert.deepEqual(ts, Buffer.concat(Array(frames).fill(packet.subarray(16))));
  }
  assert.equal(input.take(), undefined);
  assert.throws(() => input.push(Buffer.alloc(512 * 1024 + 1).toString('base64')), /缓冲/);
  assert.throws(() => new Input(16).push(packet), /缓冲/);
  for (const [index, value] of [[4, 0], [5, 0], [16, 0]]) {
    const damaged = new MediaInput();
    const copy = Buffer.from(packet);
    copy[index] = value;
    damaged.push(copy.toString('base64'));
    assert.throws(() => damaged.take(), /RTP|MPEG-TS/);
  }
});

test('fragmented media uses the host buffer bridge and preserves all TS bytes without atob', async t => {
  const h = await fixture(t, settings);
  const { pipe, media } = await h.cast();
  const frame = Buffer.from(Array.from({ length: 16 + 188 * 7 }, (_, i) => i % 256));
  frame.set([36, 0, 5, 48, 128, 33]);
  for (let i = 16; i < frame.length; i += 188) frame[i] = 71;
  const full = Buffer.concat(Array(70).fill(frame));
  const decode = t.mock.method(globalThis, 'atob');
  for (let i = 0; i < full.length; i += 1571) media.receive(full.subarray(i, i + 1571));
  await flush();
  assert.equal(decode.mock.callCount(), 0);
  assert.deepEqual(Buffer.concat(pipe.writes.slice(1)), Buffer.concat(Array(70).fill(frame.subarray(16))));
  assert.equal((await h.request()).frames, 71);
});

test('mDNS rejects unrelated queries, response packets and circular compression pointers', () => {
  const ad = new Advertisement(settings, '00000000-0000-4000-8000-000000000000');
  const question = hex => ad.question(Buffer.from('000000000001000000000000' + hex, 'hex'));
  assert.equal(question('c00c000c0001'), undefined);
  assert.equal(question('ff'), undefined);
  assert.equal(question('01610000010001'), undefined);
  assert.equal(ad.question(Buffer.from(ad.packet(), 'latin1')), undefined);
  assert.equal(question('0b5f6d692d636f6e6e656374045f756470056c6f63616c00000c8001'), 'unicast');
});

test('handshake and control idle limits release the phone and all WFD sockets', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = await fixture(t, settings);
  const unauthenticated = h.accept(8899);
  t.mock.timers.tick(15_001);
  await flush();
  assert.ok(unauthenticated.closed);
  const { phone, pipe } = await h.cast();
  t.mock.timers.tick(60_001);
  await flush();
  assert.ok(phone.closed);
  assert.deepEqual(pipe.events, ['cancel']);
  assert.equal((await h.request()).connected, false);
});
