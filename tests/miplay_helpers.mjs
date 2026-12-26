import { createHash, createHmac, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { deferred, flush, loader } from './chat_loader.mjs';

export const load = loader();
const { createRouter } = load('../../../toolchain/packages/plugin-sdk/src/index.ts');
const { MiPlayReceiver } = load('../src/receiver/miplay.ts');
export const settings = { enabled: true, name: '测试妙播', target: '["a","d"]', address: '192.168.1.2', controlPort: 8899, speakerAddress: '', phone: '' };
export const peer = '192.168.1.7';

export function frame(op, body = '', seq = 0) {
  const packet = Buffer.alloc(9 + Buffer.byteLength(body));
  packet[0] = 36;
  packet.writeUInt16BE(op, 1);
  packet.writeUInt16BE(seq, 3);
  packet.writeUInt32BE(packet.length - 9, 5);
  Buffer.from(body).copy(packet, 9);
  return packet;
}

export class Socket {
  sent = [];
  closed = false;
  constructor(ip = peer, port = settings.controlPort) {
    this.localAddr = settings.address + ':' + port;
    this.remoteAddr = ip + ':45000';
  }
  onClose(fn) { this.end = fn; }
  onData(fn) { this.receive = bytes => fn(Buffer.from(bytes).toString('base64')); }
  async send(data) {
    if (this.closed) throw Error('socket closed');
    this.sent.push(Buffer.from(data));
  }
  async close() { this.closed = true; }
}

// Only the explicit test inputs below produce transcoded output.
export class Pipe {
  writes = [];
  ready = deferred();
  events = [];
  async write(data, options) {
    assert.deepEqual(options, { base64: true });
    this.writes.push(Buffer.from(data, 'base64'));
  }
  read(options) { assert.deepEqual(options, { base64: true }); return this.ready.promise; }
  emit(data) { this.ready.resolve(data?.toString('base64') ?? null); this.ready = deferred(); }
  async closeInput() { this.events.push('EOF'); this.emit(null); }
  async result() { this.events.push('result'); return { exitCode: 0, stderr: '', error: '' }; }
  async cancel() { this.events.push('cancel'); this.emit(null); }
}

export async function fixture(t, stored) {
  const original = { host: globalThis.songloft, crypto: Object.getOwnPropertyDescriptor(globalThis, 'crypto') };
  const calls = [], sockets = [], warnings = [], commands = [], listeners = new Map(), datagrams = [], pipes = [];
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
  const values = new Map(stored ? [['miplay_receiver_config', JSON.stringify(stored)]] : []);
  const host = {
    storage: { get: async k => values.get(k), set: async (k, v) => values.set(k, v) },
    plugin: {
      getNetworkAddresses: async () => ['http://192.168.1.10:58091', 'http://' + settings.address + ':58091/music'],
    },
    transcode: {
      openStream: async opts => {
        commands.push(opts);
        const pipe = new Pipe();
        pipes.push(pipe);
        return pipe;
      },
    },
    net: {
      interfaces: async () => [{ index: 3, addresses: [settings.address + '/24'], up: true, multicast: true, loopback: false }],
      tcpListen: async (addr, accept) => {
        const port = Number(addr.split(':')[1]);
        assert.equal(addr, settings.address + ':' + port);
        if (listeners.has(port)) throw Error('address already in use');
        const listener = {
          accept, onClose(fn) { this.end = fn; }, onConnectionRejected(fn) { this.reject = fn; },
          async close() { listeners.delete(port); },
        };
        listeners.set(port, listener);
        return listener;
      },
      tcpConnect: async (ip, port) => {
        assert.equal(ip, peer);
        assert.equal(port, 7236);
        const socket = new Socket(ip);
        sockets.push(socket);
        return socket;
      },
      udpBind: async options => {
        assert.deepEqual(options, { address: '0.0.0.0:5353', reuseAddress: true });
        return { socketId: 'udp1' };
      },
      udpJoinMulticast: async (...args) => datagrams.push(['join', ...args]),
      onData(id, fn) { assert.equal(id, 'udp1'); this.deliver = fn; },
      udpSend: async (...args) => datagrams.push(['send', ...args]),
      udpLeaveMulticast: async (...args) => datagrams.push(['leave', ...args]),
      udpClose: async id => datagrams.push(['close', id]),
    },
    log: { warn: line => warnings.push(line) },
  };
  globalThis.songloft = host;
  const from = globalThis.__go_buffer_from, to = globalThis.__go_buffer_to_string;
  globalThis.__go_buffer_from = (s, enc) => Buffer.from(s, enc).toString('hex');
  globalThis.__go_buffer_to_string = (s, enc) => Buffer.from(s, 'hex').toString(enc);
  Object.defineProperty(globalThis, 'crypto', { value: { randomBytes }, configurable: true });
  const receiver = new MiPlayReceiver(configs, mina, players, (_, id) => calls.push(['invalidate', id]));
  t.after(async () => {
    await receiver.close();
    globalThis.songloft = original.host;
    if (from) globalThis.__go_buffer_from = from;
    else delete globalThis.__go_buffer_from;
    if (to) globalThis.__go_buffer_to_string = to;
    else delete globalThis.__go_buffer_to_string;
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
    if (expected !== 200) return parsed;
    assert.equal(parsed.success, true);
    assert.ok(!parsed.error, 'Lynx treats a top-level error as an API failure');
    return parsed.data;
  }
  function group(count = 2) {
    for (let i = 2; i <= count; ++i) devices.push({ device_id: 'd' + i, device_name: '房间' + i, managed: true });
    groups.push({ id: 'g', name: '全屋', members: devices.map(d => ({ account_id: 'a', device_id: d.device_id })) });
    return { ...settings, target: '["group","g",""]' };
  }
  function accept(port, ip = peer) {
    const socket = new Socket(ip, port);
    listeners.get(port).accept(socket);
    return socket;
  }
  async function phone(port = settings.controlPort) {
    const socket = accept(port);
    await flush();
    const packet = socket.sent[0];
    assert.equal(packet.readUInt16BE(1), 0x28);
    assert.match(packet.subarray(9).toString(), /^\d{15}$/);
    const key = createHash('md5').update('0.0.0.0').digest('hex');
    const answer = createHmac('sha1', key).update(packet.subarray(9)).digest('hex');
    const auth = Buffer.concat([frame(0x36, '2.1\0', 1), frame(0x29, answer)]);
    await socket.receive(auth.subarray(0, 6));
    await socket.receive(auth.subarray(6));
    assert.equal(socket.sent[1].readUInt16BE(1), 0x37);
    return socket;
  }
  async function cast(expectMedia = true) {
    const socket = await phone();
    await socket.receive(Buffer.concat([frame(0x40, '{}'), frame(0, 'wfd://' + peer + ':7236?mirrorMode=2\0')]));
    return startMedia(socket, expectMedia);
  }
  async function startMedia(socket, expectMedia) {
    await flush();
    const [rtsp, , media] = sockets.slice(-3);
    const msg = (method, seq, body = '', header = '') => [
      method === '200' ? 'RTSP/1.0 200 OK' : method + ' * RTSP/1.0',
      'CSeq: ' + seq, 'Content-Length: ' + Buffer.byteLength(body) + header, '', body,
    ].join('\r\n');
    const negotiation = [
      msg('OPTIONS', 1), msg('200', 1), msg('GET_PARAMETER', 2),
      msg('SET_PARAMETER', 3, 'wfd_audio_codecs: AAC 00000001 00\r\nwfd_client_rtp_ports: RTP/AVP/TCP\r\n'),
      msg('SET_PARAMETER', 4, 'wfd_trigger_method: SETUP\r\n'), msg('200', 2, '', '\r\nSession: 321;timeout=60'),
      msg('200', 3), msg('TIME_OFFSET', 5, '', '\r\nTimeOffset: -100'),
    ].join('');
    const packet = Buffer.alloc(204);
    packet.set([36, 0, 0, 200, 128, 33]);
    packet[16] = 71;
    await media.receive(packet.subarray(0, 5));
    await rtsp.receive(negotiation.slice(0, 37));
    await rtsp.receive(negotiation.slice(37));
    await media.receive(packet.subarray(5));
    await flush();
    assert.ok(rtsp.sent.some(data => data.includes('PLAY rtsp://' + peer)));
    if (expectMedia) assert.ok(socket.sent.some(data => data.includes('first-audiopcm')));
    return { phone: socket, pipe: pipes.at(-1), media };
  }
  return { receiver, owner, players, calls, sockets, devices, groups, commands, host, mina, warnings,
    group, request, listeners, datagrams, values, accept, phone, cast, startMedia, pipes };
}
