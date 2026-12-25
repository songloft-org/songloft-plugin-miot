import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { randomHex } from '../../utils/crypto';
import { isAllowedPeer, peerIP } from '../network';
import { concat, CONTROL_PORT, decode, incoming, label, u16, u32, utf8, view, type ReceiverOptions } from './wire';

const GROUP = '224.0.0.251';
const DEST = GROUP + ':5353';
const SERVICE = '_mi-connect._udp.local';
const DEVICE_ID = 'miplay_device_id';
const binary = (bytes: Uint8Array) => String.fromCharCode(...bytes);
const dnsName = (name: string) => concat(...name.split('.').map(label), Uint8Array.of(0));

async function deviceID(): Promise<string> {
  const stored = await songloft.storage.get(DEVICE_ID);
  if (stored != null && stored !== '') {
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(String(stored))) {
      throw new Error('保存的妙播设备标识无效');
    }
    return String(stored).toLowerCase();
  }
  const bytes = hexToBytes(randomHex(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const id = bytesToHex(bytes).replace(/^(.{8})(.{4})(.{4})(.{4})(.*)$/, '$1-$2-$3-$4-$5');
  await songloft.storage.set(DEVICE_ID, id);
  return id;
}

// Only answer questions about our service. Compression pointers must point
// backwards, and the fully expanded name is limited to 255 wire bytes.
function questionName(packet: Uint8Array, pos: number) {
  const parts = [];
  let next = 0, size = 1, ceiling = pos;
  while (pos < packet.length) {
    const n = packet[pos++];
    if (!n) return { name: parts.join('.').toLowerCase(), next: next || pos };
    if ((n & 192) === 192 && pos < packet.length) {
      const target = ((n & 63) << 8) | packet[pos++];
      if (target < 12 || target >= ceiling) return;
      if (!next) next = pos;
      pos = ceiling = target;
      continue;
    }
    size += n + 1;
    if (n > 63 || size > 255 || pos + n > packet.length) return;
    parts.push(decode(packet.subarray(pos, pos + n)));
    pos += n;
  }
}

export class Advertisement {
  private readonly instance: string;
  private readonly host: string;
  private readonly txt: Uint8Array;
  private readonly address: Uint8Array;

  constructor(config: ReceiverOptions, id: string) {
    const hash = sha256(hexToBytes(id.replace(/-/g, '')));
    const uid = bytesToHex(hash.subarray(0, 5));
    this.instance = 'MiPlay-' + uid + '.' + SERVICE;
    this.host = 'miot-' + uid + '.local';
    this.address = Uint8Array.from(config.address.split('.').map(Number));
    // Mi Connect app 5 embeds the control port and identity in appsData.
    // The SRV port below describes Mi Connect, not the control channel.
    const info = concat(u16(1155), u16(config.controlPort || CONTROL_PORT), hash.slice(0, 6), new Uint8Array(15),
      utf8(JSON.stringify({ mico: { device_id: id } })));
    info[4] = (info[4] & 252) | 2;
    const app = concat(Uint8Array.of(129), u16(info.length), info);
    this.txt = concat(...[
      'name=' + config.name, 'version=65545', 'apps=[5]', 'appsData=' + btoa(binary(app)),
      'dev=4', 'sec=2', 'flags=Ag==', 'idHash=' + btoa(binary(hash.subarray(0, 3))), 'commonData=0',
    ].map(label));
  }

  question(packet: Uint8Array): 'multicast' | 'unicast' | undefined {
    if (packet.length < 12 || (packet[2] & 0xf8)) return;
    const bytes = view(packet);
    let pos = 12;
    for (let i = 0; i < bytes.getUint16(4); ++i) {
      const q = questionName(packet, pos);
      if (!q || q.next + 4 > packet.length) return;
      pos = q.next + 4;
      const type = bytes.getUint16(q.next), cls = bytes.getUint16(q.next + 2);
      if ((cls & 0x7fff) !== 1 && (cls & 0x7fff) !== 255) continue;
      if ((q.name === SERVICE && (type === 12 || type === 255)) ||
          (q.name === this.instance.toLowerCase() && [16, 33, 255].includes(type)) ||
          (q.name === this.host && (type === 1 || type === 255))) {
        return (cls & 0x8000) ? 'unicast' : 'multicast';
      }
    }
  }

  packet(goodbye = false, id = 0): string {
    const record = (name: string, type: number, body: Uint8Array) => concat(
      dnsName(name), u16(type), u16(type === 12 ? 1 : 0x8001),
      u32(goodbye ? 0 : type === 1 ? 120 : 4500), u16(body.length), body,
    );
    return binary(concat(
      u16(id), u16(0x8400), u16(0), u16(4), u32(0),
      record(SERVICE, 12, dnsName(this.instance)),
      record(this.instance, 33, concat(u32(0), u16(56666), dnsName(this.host))),
      record(this.instance, 16, this.txt),
      record(this.host, 1, this.address),
    ));
  }
}

export class Discovery {
  private socket = '';
  private joined = false;
  private ad?: Advertisement;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private config: ReceiverOptions, private ifIndex: number,
    private fail: (error: unknown) => void, private report: (reason: string) => void,
  ) {}

  async start(): Promise<void> {
    const { address, phone } = this.config;
    const ad = this.ad = new Advertisement(this.config, await deviceID());
    const { socketId } = await songloft.net.udpBind({ address: '0.0.0.0:5353', reuseAddress: true });
    this.socket = socketId;
    await songloft.net.udpJoinMulticast(socketId, GROUP, address);
    this.joined = true;
    const announcement = ad.packet();
    const send = () => songloft.net.udpSend(socketId, announcement, DEST, address, { ttl: 255 });
    let lost = 0;
    songloft.net.onData(socketId, ({ remoteAddr, data, ifIndex, dropped }) => {
      if (!this.socket || (ifIndex && ifIndex !== this.ifIndex)) return;
      if (dropped && dropped > lost) {
        lost = dropped;
        this.report('宿主已丢弃 ' + lost + ' 个妙播发现数据包');
      }
      const ip = peerIP(remoteAddr);
      if (!isAllowedPeer(ip, []) || (phone && phone !== ip)) return;
      const query = incoming(data);
      const reply = ad.question(query);
      if (!reply) return;
      const legacy = !remoteAddr.endsWith(':5353');
      const answer = legacy || reply === 'unicast'
        ? songloft.net.udpSend(socketId, legacy ? ad.packet(false, view(query).getUint16(0)) : announcement, remoteAddr, address, { ttl: 255 })
        : send();
      return answer.catch(this.fail);
    });
    await send();
    const announce = async () => {
      if (!this.socket) return;
      try {
        await send();
        if (this.socket) this.timer = setTimeout(announce, 60_000);
      } catch (e) { this.fail(e); }
    };
    this.timer = setTimeout(announce, 1000);
  }

  async close(): Promise<void> {
    clearTimeout(this.timer);
    const id = this.socket;
    this.socket = '';
    if (!id) return;
    try {
      if (this.joined && this.ad) {
        try { await songloft.net.udpSend(id, this.ad.packet(true), DEST, this.config.address, { ttl: 255 }); }
        finally { await songloft.net.udpLeaveMulticast(id, GROUP, this.config.address); }
      }
    } finally { await songloft.net.udpClose(id); }
  }
}
