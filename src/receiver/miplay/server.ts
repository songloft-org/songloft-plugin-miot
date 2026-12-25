import type { HTTPRequest, HTTPResponse } from '@songloft/plugin-sdk';
import { randomHex } from '../../utils/crypto';
import { isAllowedPeer, peerIP } from '../network';
import type { MiPlayPlayback } from '../miplay-playback';
import { Control } from './control';
import { Discovery } from './discovery';
import { Encoder, openEncoder } from './encoder';
import { Streams } from './stream';
import { WFD } from './wfd';
import { cleanup, CONTROL_PORT, message, warn, type Listener, type ReceiverOptions, type Socket } from './wire';

// MAX_PENDING_CASTS caps unauthenticated connections. The host allows eight TCP
// sockets per plugin, counting dialing and connected ones alike, and WFD needs
// three outbound connections. Idle LAN peers must not starve a real cast.
const MAX_PENDING_CASTS = 2;

export function unavailable(): string {
  return typeof songloft.net?.tcpListen === 'function' && typeof songloft.net?.interfaces === 'function' &&
    typeof songloft.transcode?.openStream === 'function' && typeof songloft.plugin?.getNetworkAddresses === 'function'
    ? '' : '当前 Songloft 缺少妙播所需的网络或转码接口，请升级到支持插件 SDK 2.32.0 的宿主。';
}

export async function checkReceiver(config: ReceiverOptions) {
  const reason = unavailable();
  if (reason) throw new Error(reason);
  const [interfaces, urls] = await Promise.all([songloft.net.interfaces(), songloft.plugin.getNetworkAddresses()]);
  const iface = interfaces.find(n => n.up && n.multicast && !n.loopback &&
    n.addresses.some(address => address.split('/')[0] === config.address));
  if (!iface) throw new Error('请选择正在运行且支持组播的本机网卡地址');
  const origin = 'http://' + config.address;
  const local = urls.find(url => url.startsWith(origin + ':'));
  if (!local) throw new Error('Songloft 未提供所选网卡的局域网访问地址');
  // A speaker on another subnet may reach this host via a port forward.
  // Preserve the host's port and base path. Discovery still uses the local NIC.
  const base = config.speakerAddress ? 'http://' + config.speakerAddress + local.slice(origin.length) : local;
  // Check the actual host policy and shared transcode budget, then release
  // the slot. An idle receiver never keeps a running encoder.
  const probe = await openEncoder();
  await probe.cancel();
  return { base: base.replace(/\/+$/, ''), ifIndex: iface.index };
}

class Cast {
  readonly control: Control;
  private wfd: WFD;
  private encoder: Encoder;
  private id = '';
  private pendingVolume?: number;
  private closing?: Promise<void>;
  frames = 0;
  bytes = 0;

  constructor(
    socket: Socket, config: ReceiverOptions,
    private playback: MiPlayPlayback, private streams: Streams,
    claim: () => void, private ended: (error?: unknown) => void,
  ) {
    const fail = (e: unknown) => { if (!this.closing) void this.close(e); };
    this.control = new Control(socket, config.name, {
      open: port => { claim(); this.wfd.start(port); },
      readVolume: () => playback.readVolume(),
      volume: value => this.setVolume(value),
      end: e => { void this.close(e, e === undefined); },
    });
    this.encoder = new Encoder(data => this.publish(data, fail), fail);
    this.wfd = new WFD(peerIP(socket.remoteAddr), async (data, frames) => {
      await this.encoder.write(data);
      if (this.closing) return;
      this.frames += frames;
      await this.control.mediaStarted();
    }, fail);
  }

  private setVolume(value: number) {
    if (!this.id) this.pendingVolume = value;
    else void this.playback.setVolume(this.id, value, level => this.control.volumeChanged(level));
  }

  private publish(data: string, fail: (e: unknown) => void) {
    if (this.closing && !this.id) return;
    const first = !this.id;
    if (first) this.id = randomHex(20);
    this.bytes += this.streams.publish(this.id, data);
    if (first) {
      void this.playback.play(this.id).catch(fail);
      if (this.pendingVolume !== undefined) this.setVolume(this.pendingVolume);
    }
  }

  close(reason?: unknown, drain = false): Promise<void> {
    if (!this.closing) {
      // Event-driven teardown reports through ended. An explicit Stop must
      // also receive any cleanup failure instead of returning success.
      this.closing = this.release(drain);
      void this.closing.then(
        () => this.ended(reason),
        error => this.ended(reason ? new Error(message(reason) + '。' + message(error)) : error),
      );
    }
    return this.closing;
  }

  private async release(drain: boolean): Promise<void> {
    try {
      await cleanup([this.control.close(), this.wfd.close(), this.encoder.close(drain)]);
      if (drain && this.frames && !this.id) throw new Error('手机停止前未收到宿主转码输出');
    } finally {
      if (this.id) {
        this.streams.finish(this.id);
        await this.playback.stop(this.id);
      }
    }
  }
}

export class MiPlayServer {
  private listener?: Listener;
  private discovery: Discovery;
  private peers = new Set<Cast>();
  private active?: Cast;
  private closed = false;
  private failure = '';
  private problem = '';
  private streams: Streams;

  constructor(
    private config: ReceiverOptions, ifIndex: number, private playback: MiPlayPlayback,
    private fail: (reason: string) => void,
  ) {
    this.streams = new Streams(reason => this.report(reason), playback.target.members.length);
    this.discovery = new Discovery(config, ifIndex, e => this.failed(message(e)), reason => this.report(reason));
  }

  private failed(reason: string) {
    if (this.closed) return;
    this.failure = reason;
    this.fail(reason);
  }

  private report(reason: string): void {
    this.problem = reason;
    warn(reason);
  }

  async start(): Promise<void> {
    const address = this.config.address + ':' + (this.config.controlPort || CONTROL_PORT);
    const listener = this.listener = await songloft.net.tcpListen(address, socket => this.accept(socket));
    listener.onClose(reason => this.failed('妙播端口 ' + (this.config.controlPort || CONTROL_PORT) + ' 已关闭。' + reason));
    listener.onConnectionRejected(({ limit }) => this.report('妙播连接已达宿主上限 ' + limit));
    await this.discovery.start();
    if (this.failure) throw new Error(this.failure);
  }

  handle(req: HTTPRequest): Promise<HTTPResponse> { return this.streams.handle(req); }

  private accept(socket: Socket): void {
    const ip = peerIP(socket.remoteAddr);
    // Unauthenticated casts only get a small share of the host TCP quota; the
    // control channel stays unauthenticated for up to 15 s.
    if (this.closed || this.active || this.peers.size >= MAX_PENDING_CASTS ||
        !isAllowedPeer(ip, []) || (this.config.phone && ip !== this.config.phone)) {
      void socket.close().catch(warn);
      return;
    }
    const cast = new Cast(socket, this.config, this.playback, this.streams, () => {
      if (this.closed || this.active) throw new Error('已有手机正在妙播');
      this.active = cast;
      this.problem = '';
      for (const other of this.peers) if (other !== cast) void other.close();
    }, error => {
      this.peers.delete(cast);
      if (this.active === cast) {
        this.active = undefined;
        this.playback.volume = null;
      }
      if (error && !this.active) this.report(message(error));
    });
    this.peers.add(cast);
    cast.control.start();
  }

  get connected(): boolean { return !!this.active; }

  status() {
    return {
      connected: this.connected, frames: this.active?.frames || 0, bytes: this.active?.bytes || 0,
      readers: this.streams.readers, problem: this.problem,
    };
  }

  disconnect() { void this.active?.close(); }

  async close(): Promise<void> {
    this.closed = true;
    await cleanup([
      this.discovery.close(), ...[...this.peers].map(peer => peer.close()),
      this.streams.close(), ...(this.listener ? [this.listener.close()] : []),
    ]);
  }
}
