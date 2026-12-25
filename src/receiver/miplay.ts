import { jsonResponse } from '@songloft/plugin-sdk';
import type { HTTPRequest, HTTPResponse, Router } from '@songloft/plugin-sdk';
import type { ConfigManager } from '../config/manager';
import type { PlaylistManagerMap } from '../player/manager';
import type { MinaService } from '../service/service';
import { isAllowedPeer } from './network';
import { receiverTargets, type ReceiverTarget } from './targets';
import { checkReceiver, MiPlayServer, unavailable } from './miplay/server';
import { MAX_READERS } from './miplay/stream';
import { PRESET } from './miplay/encoder';
import { message, CONTROL_PORT, type ReceiverOptions } from './miplay/wire';
import { MiPlayPlayback } from './miplay-playback';

interface Settings extends ReceiverOptions { enabled: boolean; target: string; }
interface Session { server: MiPlayServer; playback: MiPlayPlayback; }
const KEY = 'miplay_receiver_config';
const idle = () => ({ connected: false, frames: 0, bytes: 0, readers: 0, problem: '' });

function settings(input: Partial<Settings>): Settings {
  const { enabled, name, address, phone, target, controlPort, speakerAddress = '' } = input;
  const lan = (ip: unknown): ip is string =>
    typeof ip === 'string' && isAllowedPeer(ip, []) && !ip.startsWith('127.') && !ip.startsWith('169.254.');
  if (typeof enabled !== 'boolean') throw new Error('请指定妙播开关');
  if (typeof name !== 'string' || !name.trim() || [...name.trim()].length > 20 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error('请输入 1 至 20 个字符的妙播名称');
  }
  if (!lan(address)) throw new Error('请输入服务器的局域网 IPv4 地址');
  if (speakerAddress !== '' && !lan(speakerAddress)) throw new Error('请填写音箱访问服务器的局域网 IPv4 地址或留空');
  if (phone !== '' && !lan(phone)) throw new Error('请填写手机的局域网 IPv4 地址或留空');
  if (typeof target !== 'string' || !target) throw new Error('请选择目标音箱或分组');
  // controlPort 省略时沿用默认端口（存量配置没有这个字段）。null 不算省略：前端
  // 非法输入经 JSON 序列化会变成 null，静默回落会把用户填的端口丢掉。
  const port = controlPort === undefined ? CONTROL_PORT : controlPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('请输入 1 至 65535 的妙播端口');
  return { enabled, name: name.trim(), address, phone, target, controlPort: port, speakerAddress };
}

export class MiPlayReceiver {
  private config: Settings = {
    enabled: false, name: 'Songloft 小爱', address: '', phone: '', target: '', controlPort: CONTROL_PORT, speakerAddress: '',
  };
  private session?: Session;
  private error = '';
  private queue = Promise.resolve();
  private busy = false;
  private closed = false;

  constructor(
    private configs: ConfigManager,
    private mina: MinaService,
    private players: PlaylistManagerMap,
    private invalidateVoice: (account: string, device: string) => void,
  ) {}

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async operation<T>(run: () => Promise<T>): Promise<T> {
    if (this.busy || this.closed) throw new Error('妙播正在切换或已关闭');
    this.busy = true;
    try { return await this.serial(run); } finally { this.busy = false; }
  }

  async init(): Promise<void> {
    try {
      await this.operation(async () => {
        const raw = await songloft.storage.get(KEY);
        if (!raw) return;
        this.config = settings(JSON.parse(String(raw)));
        if (this.config.enabled) await this.start(this.config);
      });
    } catch (e) {
      this.error = message(e);
      songloft.log.warn('[MiPlay] ' + this.error);
    }
  }

  busyReason(): string {
    if (this.busy) return '正在切换小米妙播';
    return this.session?.playback.active || this.session?.server.connected ? '正在接收小米妙播' : '';
  }

  private async targets() {
    return (await receiverTargets(this.configs)).map(t => t.members.length > MAX_READERS
      ? { ...t, available: false, error: '当前宿主的妙播分组最多支持 ' + MAX_READERS + ' 台音箱' } : t);
  }

  private async target(config: Settings): Promise<ReceiverTarget> {
    const found = (await this.targets()).find(t => t.key === config.target);
    if (!found?.available) throw new Error(found?.error || '目标音箱或分组已不可用，请重新选择');
    return found;
  }

  private async start(config: Settings): Promise<void> {
    const target = await this.target(config);
    const { base, ifIndex } = await checkReceiver(config);
    const playback = new MiPlayPlayback(target, base, this.mina, this.players, this.invalidateVoice,
      () => session.server.disconnect());
    const server = new MiPlayServer(config, ifIndex, playback, reason => this.fail(session, reason));
    const session: Session = { server, playback };
    this.session = session;
    this.error = '';
    try { await server.start(); }
    catch (e) {
      try { await this.shutdown(); }
      catch (cleanup) { throw new Error(message(e) + '。清理失败，' + message(cleanup)); }
      throw e;
    }
  }

  private fail(session: Session, reason: string): void {
    void this.serial(async () => {
      if (this.session !== session) return;
      this.error = reason;
      songloft.log.warn('[MiPlay] ' + reason);
      await this.shutdown();
    }).catch(e => songloft.log.warn('[MiPlay] ' + message(e)));
  }

  private async shutdown(): Promise<void> {
    const session = this.session;
    this.session = undefined;
    if (!session) return;
    try { await session.server.close(); }
    catch (e) {
      this.error = message(e);
      throw e;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    try { await this.serial(() => this.shutdown()); }
    catch (e) { songloft.log.warn('[MiPlay] ' + message(e)); }
  }

  async refreshTarget(): Promise<void> {
    await this.serial(async () => {
      if (!this.session) return;
      try {
        const target = await this.target(this.config);
        if (JSON.stringify(target.members) !== JSON.stringify(this.session.playback.target.members)) {
          throw new Error('分组成员已变更，请重新启用妙播');
        }
      } catch (e) {
        this.error = message(e);
        // A group edit must not redirect a saved cast to new members at reboot.
        try { await this.shutdown(); }
        finally {
          this.config = { ...this.config, enabled: false };
          await songloft.storage.set(KEY, JSON.stringify(this.config));
        }
      }
    });
  }

  private async status() {
    const targets = await this.targets();
    const session = this.session;
    const { problem, ...stats } = session?.server.status() ?? idle();
    return {
      config: this.config,
      targets: targets.map(t => ({ key: t.key, name: t.name, count: t.members.length, available: t.available, error: t.error })),
      supported: !unavailable(), running: !!session, maxReaders: MAX_READERS,
      ...stats, dispatched: session?.playback.dispatched ?? false, volume: session?.playback.volume ?? null,
      error: this.error || unavailable() || problem || session?.playback.error || '',
    };
  }

  private async save(input: Partial<Settings>): Promise<void> {
    if (input.enabled === false) {
      // A stale target or an older host must not prevent disabling autostart.
      const off = { ...this.config, enabled: false };
      if (this.config.enabled) await songloft.storage.set(KEY, JSON.stringify(off));
      this.config = off;
      this.error = '';
      await this.shutdown();
      return;
    }
    if (this.session) throw new Error('请先停止妙播再修改配置');
    const config = settings(input);
    await this.start(config);
    try { await songloft.storage.set(KEY, JSON.stringify(config)); }
    catch (e) { await this.shutdown(); throw e; }
    this.config = config;
  }

  live(req: HTTPRequest): HTTPResponse | Promise<HTTPResponse> {
    return this.session?.server.handle(req) ?? { statusCode: 404 };
  }

  register(router: Router): void {
    const wrap = (run: (req: HTTPRequest) => Promise<unknown>) => async (req: HTTPRequest): Promise<HTTPResponse> => {
      // Lynx rejects any top-level error, including a saved receiver's last
      // diagnostic. Keep successful status reads usable so Stop remains available.
      try { return jsonResponse({ success: true, data: await run(req) }); }
      catch (e) { return jsonResponse({ error: message(e) }, 400); }
    };
    const read = (req: HTTPRequest): Partial<Settings> => {
      if (!req.body) throw new Error('缺少妙播配置');
      const raw = typeof req.body === 'string' ? req.body : new TextDecoder().decode(req.body);
      const value = JSON.parse(raw);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('妙播配置无效');
      return value;
    };
    router.get('/miplay/config', wrap(() => this.serial(() => this.status())));
    router.post('/miplay/check', wrap(req => this.operation(async () => {
      const config = settings({ ...read(req), enabled: true });
      await this.target(config);
      await checkReceiver(config);
      return { preset: PRESET };
    })));
    router.put('/miplay/config', wrap(req => this.operation(async () => {
      await this.save(read(req));
      return this.status();
    })));
  }
}
