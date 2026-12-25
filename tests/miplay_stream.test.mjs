import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred, flush } from './chat_loader.mjs';
import { fixture, load, Pipe, settings } from './miplay_helpers.mjs';

const { Streams } = load('../src/receiver/miplay/stream.ts');
const id = '1'.repeat(40);
const path = '/miplay/live/' + id + '.mp3';

class Response {
  sent = [];
  ended = false;
  aborted = false;
  onClose(fn) { this.closed = fn; }
  async respond({ status, headers }) {
    assert.equal(status, 200);
    assert.equal(headers['Content-Type'], 'audio/mpeg');
    assert.equal(headers['Cache-Control'], 'no-store');
  }
  async write(data, options) {
    assert.deepEqual(options, { base64: true });
    assert.equal(typeof data, 'string');
    this.sent.push(Buffer.from(data, 'base64'));
  }
  async end() { this.ended = true; }
  async abort() { this.aborted = true; }
}

function setup(t, expected = 1) {
  const notes = [];
  const streams = new Streams(text => notes.push(text), expected);
  t.after(() => streams.close());
  const publish = data => streams.publish(id, data.toString('base64'));
  const get = (props = {}, response = new Response()) => streams.handle({
    path, method: 'GET', remoteAddr: '192.168.1.3:41500',
    createStream: opts => { assert.equal(opts.writeTimeoutMs, 4000); return response; }, ...props,
  });
  publish(Buffer.of(1, 2, 3));
  return { streams, notes, get, publish };
}

test('waits only for headers before returning the handle and keeps audio arriving while opening', async t => {
  const { streams, get, publish } = setup(t);
  const headers = deferred();
  const a = new Response();
  a.respond = () => headers.promise;
  let returned = false;
  const opened = get({}, a).then(handle => { returned = true; return handle; });
  const b = await get();
  await flush();
  assert.equal(returned, false);
  assert.equal(streams.readers, 1);
  assert.equal(a.sent.length, 0);
  publish(Buffer.of(255, 251));
  headers.resolve();
  assert.equal(await opened, a);
  await flush();
  assert.equal(streams.readers, 2);
  streams.finish(id);
  await flush();
  assert.deepEqual(a.sent, b.sent);
  assert.deepEqual(Buffer.concat(a.sent), Buffer.of(1, 2, 3, 255, 251));
  assert.ok(a.ended && b.ended);
  assert.equal((await get()).statusCode, 404);
  assert.equal(streams.readers, 0);
});

test('private source, live URL, host capability, HTTP methods and independent HTTP quota', async t => {
  const { streams, get } = setup(t);
  for (const props of [{ path: path + '/more' }, { method: 'PUT' }, { remoteAddr: '8.8.8.8:8000' },
    { remoteAddr: undefined }, { path: path.replace(id, '2'.repeat(40)) }]) {
    assert.equal((await get(props)).statusCode, 404);
  }
  assert.equal((await get({ createStream: undefined })).statusCode, 503);
  const info = await get({ method: 'HEAD' });
  assert.equal(info.statusCode, 200);
  assert.equal(info.headers['Content-Type'], 'audio/mpeg');
  assert.equal(streams.readers, 0);
  const clients = await Promise.all(Array.from({ length: 8 }, () => get()));
  await flush();
  assert.equal(streams.readers, 8);
  assert.equal((await get()).statusCode, 503);
  clients[0].closed({ reason: 'client disconnected' });
  assert.equal(streams.readers, 7);
  await streams.close();
  assert.ok(clients.slice(1).every(c => c.aborted));
});

test('group readers start at the same offset during an encoder burst, then retain only the live window', async t => {
  const { get, publish } = setup(t, 8);
  const first = await get();
  const group = [first];
  for (let i = 1; i < 8; i++) {
    publish(Buffer.alloc(16384, i));
    group.push(await get());
  }
  await flush();
  for (const reader of group) assert.deepEqual(reader.sent, first.sent);
  first.closed({ reason: 'client disconnected' });
  publish(Buffer.alloc(16384, 8));
  const reconnect = await get();
  await flush();
  assert.equal(Buffer.concat(reconnect.sent).length, 48 * 1024);
});

test('a stalled writer cannot delay the other reader and its backlog is bounded', async t => {
  const { streams, notes, get, publish } = setup(t);
  const gate = deferred();
  const slow = new Response();
  slow.write = () => gate.promise;
  assert.equal(await get({}, slow), slow);
  const fast = await get();
  for (let i = 0; i < 20; i++) {
    publish(Buffer.alloc(16384, i));
    await flush();
  }
  assert.ok(slow.aborted && !fast.aborted);
  assert.match(notes.at(-1), /过慢/);
  assert.equal(streams.readers, 1);
  assert.equal(fast.sent.length, 21);
  const late = await get();
  await flush();
  assert.equal(Buffer.concat(late.sent).length, 48 * 1024);
  assert.equal(late.sent.at(-1)[0], 19);
  gate.resolve();
  await flush();
  assert.ok(!fast.aborted);
});

test('a timed-out send and an idle reader release their slots independently', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { streams, notes, get } = setup(t);
  const a = await get(), b = await get();
  await flush();
  a.closed({ reason: 'write timeout' });
  assert.equal(streams.readers, 1);
  assert.match(notes.at(-1), /超时/);
  t.mock.timers.tick(30_001);
  await flush();
  assert.equal(streams.readers, 0);
  assert.ok(b.aborted);
});

test('cancellation during openStream cancels the late handle and cannot dispatch a stale feed', async t => {
  const h = await fixture(t, settings);
  const gate = deferred(), started = deferred(), pipe = new Pipe();
  h.host.transcode.openStream = () => { started.resolve(); return gate.promise; };
  const attempt = h.cast(false);
  await started.promise;
  const stop = h.request('PUT', { enabled: false });
  await flush();
  gate.resolve(pipe);
  await stop;
  await attempt;
  assert.equal(pipe.writes.length, 0);
  assert.deepEqual(pipe.events, ['cancel']);
  assert.equal(h.calls.length + h.listeners.size, 0);
});

test('early transcode exit reports the failure and reclaims the WFD session', async t => {
  const h = await fixture(t, settings);
  const { pipe } = await h.cast();
  pipe.result = async () => ({ exitCode: 1, stderr: 'invalid stream', error: '' });
  pipe.emit(null);
  await flush();
  const state = await h.request();
  assert.ok(!state.connected && state.running);
  assert.match(state.error, /转码.*invalid stream/);
  assert.ok(h.sockets.every(s => s.closed));
  assert.equal(h.calls.length, 0);
  assert.equal(pipe.events.at(-1), 'cancel');
});
