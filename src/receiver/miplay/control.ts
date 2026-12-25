import { randomHex } from '../../utils/crypto';
import { peerIP } from '../network';
import { SafetyChannel, verifyLegacy } from './auth';
import { concat, decode, incoming, Input, label, u16, u32, utf8, view, type Socket } from './wire';

export const VERSION = '2.1.5091615';
const MAX_BODY = 4 * 1024 * 1024;
const EMPTY = new Uint8Array(0);
const scalar = (n: number) => concat(Uint8Array.of(0), u32(n));

function frame(op: number, seq: number, body: Uint8Array): Uint8Array {
  return concat(Uint8Array.of(0x24), u16(op), u16(seq), u32(body.length), body);
}

function describe(name: string): Uint8Array {
  const fields = { name, model: 'miplay.bridge', support: 'audio', mirrorMode: '2' };
  const data = concat(...Object.entries(fields).map(([key, value]) => {
    const text = utf8(value);
    return concat(label(key), Uint8Array.of(12), u16(text.length), text);
  }));
  return concat(u32(data.length).slice(1), data);
}

function metadata(data: Uint8Array): void {
  try {
    const value = JSON.parse(decode(data));
    if (value && typeof value === 'object' && !Array.isArray(value)) return;
  } catch { /* The metadata may contain private media URLs. */ }
  throw new Error('妙播媒体信息格式错误');
}

interface Controls {
  open: (port: number) => void;
  readVolume: () => Promise<number>;
  volume: (value: number) => void;
  end: (error?: unknown) => void;
}

export class Control {
  private input = new Input(MAX_BODY + 65536);
  private challenge = utf8(String(100000000000000 + parseInt(randomHex(6), 16)));
  private timer?: ReturnType<typeof setTimeout>;
  private authenticated = false;
  private selected = false;
  private opened = false;
  private started = false;
  private closed = false;
  private notifySequence = 0;
  private safety?: SafetyChannel;
  private writes = Promise.resolve();

  constructor(private socket: Socket, private name: string, private hooks: Controls) {}

  start(): void {
    this.socket.onClose(({ dropped }) => this.hooks.end(dropped ? new Error('妙播控制连接丢失 ' + dropped + ' 字节') : undefined));
    this.socket.onData(data => {
      if (this.closed) return;
      try {
        this.input.push(incoming(data));
        return this.input.drain(() => this.next()).catch(this.hooks.end);
      } catch (e) { this.hooks.end(e); }
    });
    this.timer = setTimeout(() => this.hooks.end(new Error('妙播认证超时')), 15_000);
    void this.write(frame(0x28, 0, this.challenge)).catch(this.hooks.end);
  }

  close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    return this.socket.close();
  }

  private next(): Promise<void> | undefined {
    const data = this.input.data;
    if (this.closed || data.length < 9) return;
    const header = view(data), length = header.getUint32(5);
    if (data[0] !== 0x24 || length > MAX_BODY) throw new Error('妙播控制帧格式错误');
    if (data.length >= 9 + length) {
      return this.command(header.getUint16(1), header.getUint16(3), this.input.take(9 + length).subarray(9));
    }
  }

  // Notifications from the media socket share the control channel's ordered
  // CBC stream. Serialize both kinds of writes, even during a volume query.
  private write(packet: Uint8Array): Promise<void> {
    this.writes = this.writes.then(() => { if (!this.closed) return this.socket.send(packet); });
    return this.writes;
  }

  private packet(op: number, seq: number, body: Uint8Array): Uint8Array {
    return frame(op, seq, this.safety ? this.safety.seal(body) : body);
  }

  private notification(field: string, type: number, value: Uint8Array): Uint8Array {
    this.notifySequence = this.notifySequence % 0xffff + 1;
    return this.packet(0x22, this.notifySequence, concat(label(field), Uint8Array.of(type), value));
  }

  // SET_VOLUME_ACK only acknowledges receipt. HyperOS uses the type-7
  // notification as the starting level for the next volume key press.
  volumeChanged(value: number): void {
    if (!this.opened || this.closed) return;
    void this.write(this.notification('volume', 7, u32(value))).catch(this.hooks.end);
  }

  mediaStarted(): Promise<void> {
    if (this.started || !this.opened || this.closed) return Promise.resolve();
    this.started = true;
    return this.write(concat(
      this.notification('first-audiopcm', 3, Uint8Array.of(1)),
      this.notification('state', 3, Uint8Array.of(2)),
    ));
  }

  private async command(op: number, seq: number, body: Uint8Array): Promise<void> {
    if (op === 0x36 && !this.safety) {
      if (!body.length || body[body.length - 1] !== 0) throw new Error('妙播来源版本无效');
      return this.write(frame(0x37, seq, utf8(VERSION + '\0')));
    }
    if (!this.authenticated) {
      if (op !== 0x29 || seq !== 0) throw new Error('未完成妙播连接认证');
      verifyLegacy(this.challenge, body);
      this.authenticated = true;
    } else {
      await this.authenticatedCommand(op, seq, body);
    }
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.hooks.end(new Error('妙播控制连接超时')), 60_000);
  }

  private async authenticatedCommand(op: number, seq: number, body: Uint8Array): Promise<void> {
    if (op === 0x1400 && !this.safety && !this.opened) {
      const channel = new SafetyChannel(this.socket.localAddr, this.socket.remoteAddr);
      const { selection, request } = channel.negotiate(body);
      this.safety = channel;
      return this.write(concat(frame(0x1401, seq, selection), frame(0x1402, 0, request)));
    }
    if (this.safety) {
      if (op === 0x1402) return this.write(frame(0x1403, seq, this.safety.answer(body)));
      if (op === 0x1403) return this.safety.verify(body);
      if (!this.safety.ready) throw new Error('未完成妙播双向认证');
      body = this.safety.open(body);
    }
    const ack = (reply: Uint8Array = EMPTY) => this.write(this.packet(op + 1, seq, reply));
    if ([0x0e, 0x10, 0x14, 0x1a, 0x1c, 0x1e, 0x34].includes(op) && body.length) {
      throw new Error('妙播查询不应携带数据');
    }
    switch (op) {
      case 0x1e: return ack(describe(this.name));
      case 0x34: return ack(scalar(2)); // audio mirroring
      case 0x1c: return ack(scalar(this.started ? 2 : 3));
      case 0x10: return ack(scalar(0)); // live stream
      case 0x0e: return ack(scalar(await this.hooks.readVolume()));
      case 0x0c: {
        if (body.length === 5 && body[0] === 0) body = body.subarray(1);
        if (body.length !== 4 || view(body).getUint32(0) > 100) throw new Error('妙播音量无效');
        if (this.opened) this.hooks.volume(view(body).getUint32(0));
        return ack();
      }
      case 0x58: // source metadata
      case 0x12: metadata(body); return ack();
      case 0x40: metadata(body); this.selected = true; return;
      case 0x416: return; // capability announcement
      case 0x14: // media info
      case 0x1a: // heartbeat
      case 0x04: // pause/resume are source-side hints, retain the live stream
      case 0x06: return ack();
      case 0x02: return this.hooks.end();
      case 0x00: {
        const match = /^wfd:\/\/([\d.]+):(\d{1,5})\?mirrorMode=(\d+)(\0?)$/.exec(decode(body));
        if (this.opened || !match || match[1] !== peerIP(this.socket.remoteAddr) ||
            +match[2] < 1 || +match[2] > 65535 || (!this.safety && (!this.selected || !match[4]))) {
          throw new Error('妙播回连地址或会话状态无效');
        }
        this.opened = true;
        this.hooks.open(+match[2]);
        return;
      }
      default: throw new Error('不支持的妙播命令 0x' + op.toString(16));
    }
  }
}
