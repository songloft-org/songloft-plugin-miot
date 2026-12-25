import { VERSION } from './control';
import { cleanup, decode, incoming, Input, SerialInput, type Socket } from './wire';

const AAC = 'wfd_audio_codecs: AAC 00000001 00';
const CAPABILITIES = [
  'wfd_video_formats: none', AAC, 'wfd_client_rtp_ports: RTP/AVP/TCP;interleaved mode=play',
  'wfd_tcp_enable: 1', '',
].join('\r\n');
const SETUP = ['OPTIONS', '200', 'GET_PARAMETER', 'SET_PARAMETER', 'SET_PARAMETER', '200', '200', 'TIME_OFFSET'];
const SEQUENCE = [1, 1, 2, 3, 4, 2, 3, 5];

function readMessage(input: Input) {
  const bytes = input.data;
  let end = 0;
  for (let i = 3; i < bytes.length; i++) {
    if (bytes[i] === 10 && bytes[i - 1] === 13 && bytes[i - 2] === 10 && bytes[i - 3] === 13) {
      end = i + 1;
      break;
    }
  }
  if (!end) return;
  const [line, ...lines] = decode(bytes.subarray(0, end - 4)).split('\r\n');
  const method = /^([A-Z_]+) \S+ RTSP\/1\.0$/.exec(line)?.[1] ||
    (/^RTSP\/1\.0 200(?: |$)/.test(line) ? '200' : '');
  const headers = new Map<string, string>();
  for (const header of lines) {
    const colon = header.indexOf(':');
    const name = header.slice(0, colon).trim().toLowerCase();
    if (colon < 1 || headers.has(name)) throw new Error('WFD 响应头无效');
    headers.set(name, header.slice(colon + 1).trim());
  }
  const length = headers.get('content-length') ?? '0';
  if (!/^\d+$/.test(length) || end + Number(length) > 256 * 1024) throw new Error('WFD 消息长度无效');
  if (bytes.length < end + Number(length)) return;
  const body = decode(input.take(end + Number(length)).subarray(end));
  return { method, headers, body };
}

class Negotiation {
  private input = new Input(256 * 1024);
  private stage = 0;
  private session = '';

  constructor(private socket: Socket, private target: string, private ready: () => void) {}

  receive(data: string): Promise<void> {
    this.input.push(incoming(data));
    return this.input.drain(() => {
      const msg = readMessage(this.input);
      if (msg) return this.respond(msg);
    });
  }

  private async respond({ method, headers, body }: NonNullable<ReturnType<typeof readMessage>>) {
    const seq = headers.get('cseq') ?? '';
    if (this.stage === SETUP.length && method === 'VIDEO_LATENCY') return;
    if (!/^\d{1,9}$/.test(seq)) throw new Error('WFD 序号无效');
    if (this.stage < SETUP.length) {
      if (SETUP[this.stage] !== method || SEQUENCE[this.stage] !== +seq) throw new Error('WFD 协商顺序无效');
    } else if (!['OPTIONS', 'GET_PARAMETER', 'SET_PARAMETER'].includes(method)) {
      throw new Error('WFD 会话请求无效');
    }

    const ok = (text = '') => {
      const fields = ['RTSP/1.0 200 OK', 'CSeq: ' + seq];
      if (this.session) fields.push('Session: ' + this.session);
      if (text) fields.push('Content-Type: text/parameters', 'Content-Length: ' + text.length);
      return fields.join('\r\n') + '\r\n\r\n' + text;
    };
    const request = (line: string, cseq: number, fields: string[]) =>
      [line + ' RTSP/1.0', 'CSeq: ' + cseq, ...fields, '', ''].join('\r\n');

    let response = '';
    switch (this.stage) {
      case 0:
        response = ok() + request('OPTIONS *', 1, ['Require: org.wfa.wfd1.0', 'lib_version: audio-speaker-mico-cloud ' + VERSION]);
        break;
      case 1: case 6: break; // acknowledgements of OPTIONS and PLAY
      case 2: response = ok(CAPABILITIES); break;
      case 3:
        if (!body.includes(AAC) || !body.includes('RTP/AVP/TCP')) throw new Error('妙播需要 AAC 和 TCP 传输');
        response = ok();
        break;
      case 4:
        if (!body.includes('wfd_trigger_method: SETUP')) throw new Error('未收到 WFD SETUP');
        response = ok() + request('SETUP ' + this.target, 2, ['Transport: RTP/AVP/TCP;interleaved=0-1']);
        break;
      case 5:
        this.session = (headers.get('session') ?? '').split(';')[0].trim();
        if (!/^[\x21-\x7e]+$/.test(this.session)) throw new Error('WFD 会话标识无效');
        response = request('PLAY ' + this.target, 3, ['Session: ' + this.session]);
        break;
      case 7:
        if (!/^-?\d+$/.test(headers.get('timeoffset') ?? '')) throw new Error('WFD 时间偏移无效');
        response = ok();
        break;
      default: response = ok();
    }
    if (response) await this.socket.send(response);
    if (this.stage < SETUP.length && ++this.stage === SETUP.length) this.ready();
  }
}

// Keep audio in the SDK's native hex representation between the two base64
// bridges. Per-byte atob/btoa loops in QuickJS starve the encoder on ARMv7.
export class MediaInput extends SerialInput {
  private chunks: string[] = [];
  private bytes = 0;

  push(data: string) {
    const hex = __go_buffer_from(data, 'base64');
    if (!hex) throw new Error('妙播媒体数据编码无效');
    if (this.bytes + hex.length / 2 > 512 * 1024) throw new Error('妙播媒体接收缓冲已满');
    this.chunks.push(hex);
    this.bytes += hex.length / 2;
  }

  // Offsets and lengths count bytes. Hex slices need two characters per byte.
  take() {
    const hex = this.chunks.join('');
    const parts: string[] = [];
    let offset = 0, length = 0;
    const byte = (i: number) => parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    while (this.bytes - offset >= 4) {
      const size = parseInt(hex.slice(offset * 2 + 2, offset * 2 + 8), 16);
      const payload = size - 12;
      if (byte(offset) !== 0x24 || payload <= 0 || payload % 188 || payload > 65536) throw new Error('妙播媒体帧长度无效');
      const end = offset + size + 4;
      if (end > this.bytes || length + payload > 65536) break;
      if (byte(offset + 4) !== 0x80 || (byte(offset + 5) & 127) !== 33) throw new Error('妙播需要 RTP MPEG-TS');
      for (let i = offset + 16; i < end; i += 188) {
        if (byte(i) !== 0x47) throw new Error('MPEG-TS 同步字节无效');
      }
      parts.push(hex.slice((offset + 16) * 2, end * 2));
      length += payload;
      offset = end;
    }
    if (!length) return;
    const data = __go_buffer_to_string(parts.join(''), 'base64');
    if (!data) throw new Error('妙播媒体数据编码无效');
    this.bytes -= offset;
    this.chunks = this.bytes ? [hex.slice(offset * 2)] : [];
    return { data, frames: parts.length };
  }
}

export class WFD {
  private sockets: Socket[] = [];
  private closed = false;
  private ready = false;
  private timer?: ReturnType<typeof setTimeout>;
  private media = new MediaInput();
  private connecting?: Promise<void>;

  constructor(
    private host: string,
    private write: (chunk: string, frames: number) => Promise<void>,
    private fail: (e: unknown) => void,
  ) {}

  start(port: number): void {
    this.timer = setTimeout(() => this.fail(new Error('WFD 协商超时')), 15_000);
    this.connecting = this.connect(port).catch(this.fail);
  }

  private async connect(port: number) {
    // The phone assigns roles in connection order: RTSP, auxiliary, media.
    for (const role of ['RTSP', '辅助', '音频']) {
      if (this.closed) return;
      const socket = await songloft.net.tcpConnect(this.host, port, { timeout: 5000 });
      if (this.closed) return socket.close();
      this.sockets.push(socket);
      socket.onClose(({ dropped }) => this.fail(new Error('妙播 ' + role + ' 连接已断开' +
        (dropped ? '，丢失 ' + dropped + ' 字节' : ''))));
      if (role === 'RTSP') {
        const rtsp = new Negotiation(socket, 'rtsp://' + this.host + '/wfd1.0/streamid=0', () => {
          clearTimeout(this.timer);
          this.ready = true;
          this.drain();
        });
        socket.onData(data => {
          try { return rtsp.receive(data).catch(this.fail); }
          catch (e) { this.fail(e); }
        });
      } else if (role === '音频') {
        socket.onData(data => {
          if (this.closed) return;
          try {
            this.media.push(data);
            if (this.ready) this.drain();
          } catch (e) { this.fail(e); }
        });
      }
    }
  }

  private drain() {
    void this.media.drain(() => {
      if (this.closed) return;
      const batch = this.media.take();
      if (batch) return this.write(batch.data, batch.frames);
    }).catch(this.fail);
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    await cleanup([...(this.connecting ? [this.connecting] : []), ...this.sockets.map(s => s.close())]);
  }
}
