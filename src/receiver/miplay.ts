import { jsonResponse } from '@songloft/plugin-sdk';
import type { HTTPRequest, HTTPResponse, Router } from '@songloft/plugin-sdk';
import type { ConfigManager } from '../config/manager';
import type { PlaylistManagerMap } from '../player/manager';
import type { MinaService } from '../service/service';
import { isAllowedPeer } from './network';
import { receiverTargets, type ReceiverTarget } from './targets';
import { checkReceiver, installed, MiPlayProcess, type MiPlayEvent, type ReceiverOptions } from './miplay-process';
import { MiPlayPlayback } from './miplay-playback';

interface Settings extends ReceiverOptions { enabled: boolean; target: string; }
interface Session { process: MiPlayProcess; playback: MiPlayPlayback; arch: string; }
const KEY = 'miplay_receiver_config';
const idle = () => ({ connected: false, frames: 0, bytes: 0, readers: 0, problem: '' });
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

function settings(input: Partial<Settings>): Settings {
  const { enabled, name, address, phone, target } = input;
  const lan = (ip: unknown): ip is string =>
    typeof ip === 'string' && isAllowedPeer(ip, []) && !ip.startsWith('127.') && !ip.startsWith('169.254.');
  if (typeof enabled !== 'boolean') throw new Error('请指定妙播开关');
  if (typeof name !== 'string' || !name.trim() || [...name.trim()].length > 20 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error('请输入 1 至 20 个字符的妙播名称');
  }
  if (!lan(address)) throw new Error('请输入服务器的局域网 IPv4 地址');
  if (phone !== '' && !lan(phone)) throw new Error('请填写手机的局域网 IPv4 地址或留空');
  if (typeof target !== 'string' || !target) throw new Error('请选择目标音箱或分组');
  return { enabled, name: name.trim(), address, phone, target };
}

export class MiPlayReceiver {
  private config: Settings = { enabled: false, name: 'Songloft 小爱', address: '', phone: '', target: '' };
  private session?: Session;
  private stats = idle();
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
    return this.session?.playback.active || this.stats.connected ? '正在接收小米妙播' : '';
  }

  private async target(config: Settings): Promise<ReceiverTarget> {
    const found = (await receiverTargets(this.configs)).find(t => t.key === config.target);
    if (!found?.available) throw new Error(found?.error || '目标音箱或分组已不可用，请重新选择');
    return found;
  }

  private async start(config: Settings): Promise<void> {
    const target = await this.target(config);
    const playback = new MiPlayPlayback(target, config.address, this.mina, this.players, this.invalidateVoice);
    const process = new MiPlayProcess(event => this.receive(session, event), reason => this.fail(session, reason));
    const session = { process, playback, arch: '' };
    this.session = session;
    this.error = '';
    this.stats = idle();
    try { session.arch = await process.start(config); }
    catch (e) {
      try { await this.shutdown(); }
      catch (cleanup) { throw new Error(message(e) + '。清理失败，' + message(cleanup)); }
      throw e;
    }
  }

  private receive(session: Session, event: MiPlayEvent): void {
    if (session !== this.session) return;
    const { playback, process } = session;
    switch (event.event) {
      case 'status': {
        const { connected, frames, bytes, readers, problem } = event;
        this.stats = { connected, frames, bytes, readers, problem };
        if (!connected) playback.volume = null;
        break;
      }
      case 'play': void playback.play(event.stream); break;
      case 'stop': void playback.stop(event.stream); break;
      case 'volume': void playback.setVolume(event.stream, event.value); break;
      case 'getVolume':
        void playback.readVolume().catch(e => {
          playback.error = message(e);
          return -1; // A failed read is distinct from a muted speaker.
        }).then(value => process.volume(event.request, value)).catch(e => this.fail(session, message(e)));
        break;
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
    this.stats = idle();
    if (!session) return;
    const results = await Promise.allSettled([session.playback.stop(), session.process.close()]);
    const errors = results.flatMap(r => r.status === 'rejected' ? [message(r.reason)] : []);
    if (errors.length) throw new Error(errors.join('，'));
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
    const targets = await receiverTargets(this.configs);
    const session = this.session;
    const { problem, ...stats } = this.stats;
    return {
      config: this.config,
      targets: targets.map(t => ({ key: t.key, name: t.name, count: t.members.length, available: t.available, error: t.error })),
      installed: await installed(), running: !!session, arch: session?.arch || '',
      ...stats, dispatched: session?.playback.dispatched ?? false, volume: session?.playback.volume ?? null,
      error: this.error || problem || session?.playback.error || '',
    };
  }

  private async save(input: Partial<Settings>): Promise<void> {
    if (input.enabled === false) {
      // A stale target or a missing executable must never prevent disabling autostart.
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

  register(router: Router): void {
    const wrap = (run: (req: HTTPRequest) => Promise<unknown>) => async (req: HTTPRequest): Promise<HTTPResponse> => {
      try { return jsonResponse(await run(req)); }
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
      return { arch: await checkReceiver(config) };
    })));
    router.put('/miplay/config', wrap(req => this.operation(async () => {
      await this.save(read(req));
      return this.status();
    })));
  }
}
