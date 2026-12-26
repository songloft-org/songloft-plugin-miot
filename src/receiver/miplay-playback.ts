import type { PlaylistManager, PlaylistManagerMap } from '../player/manager';
import type { MinaService } from '../service/service';
import type { ReceiverTarget } from './targets';
import { LIVE_PATH } from './miplay/wire';

// One phone stream at a time. A new playlist, another cast or a group edit
// revokes ownership even while the last cloud command is in flight.
export class MiPlayPlayback {
  private manager?: PlaylistManager;
  private queue = Promise.resolve();
  private stream = '';
  private volumeRequest = 0;
  private attempted = false;
  private accepted = '';
  volume: number | null = null;
  error = '';

  constructor(
    readonly target: ReceiverTarget,
    private baseURL: string,
    private mina: MinaService,
    private players: PlaylistManagerMap,
    private invalidateVoice: (account: string, device: string) => void,
    private disconnect: () => void,
  ) {}

  private enqueue(run: () => Promise<void>): Promise<void> {
    const result = this.queue.then(run);
    this.queue = result.catch(error => {
      this.error = error instanceof Error ? error.message : '妙播控制失败';
      songloft.log.warn('[MiPlay] ' + this.error);
    });
    return result;
  }

  get active(): boolean { return !!this.stream; }
  get dispatched(): boolean { return !!this.stream && this.accepted === this.stream; }

  async readVolume(): Promise<number> {
    const { account_id, device_id } = this.target;
    const value = await this.mina.getVolume(account_id, device_id);
    if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error('无法读取目标音箱音量');
    return value;
  }

  private async stopMembers(): Promise<void> {
    const stopped = await Promise.allSettled(this.target.members.map(m => this.mina.stopPlay(m.account_id, m.device_id)));
    if (!stopped.every(result => result.status === 'fulfilled' && result.value)) {
      throw new Error('部分音箱未确认停止');
    }
  }

  private async release(): Promise<void> {
    const owner = this.manager;
    if (!owner) return;
    try {
      if (this.attempted) await owner.runExternalPlayback(() => this.stopMembers());
    } finally {
      // The speaker may already be playing another source.
      if (this.manager === owner) {
        this.manager = undefined;
        this.attempted = false;
        this.accepted = '';
        owner.endExternalPlayback();
      }
    }
  }

  play(stream: string): Promise<void> {
    if (this.stream === stream) return this.queue;
    this.stream = stream;
    this.volume = null;
    return this.enqueue(async () => {
      try {
        await this.release();
        if (this.stream !== stream) return;
        this.error = '';
        const { account_id, device_id, members } = this.target;
        const owner = await this.players.getOrCreate(account_id, device_id);
        if (this.stream !== stream) return;
        if (JSON.stringify(owner.getTargets()) !== JSON.stringify(members)) throw new Error('目标成员已变更，请重新启用妙播');
        for (const m of members) this.invalidateVoice(m.account_id, m.device_id);
        this.manager = owner;
        const current = () => this.manager === owner && this.stream === stream;
        const acquired = await owner.beginExternalPlayback(changed => {
          if (this.manager !== owner) return;
          this.manager = undefined;
          const shouldStop = this.attempted && changed;
          this.attempted = false;
          this.accepted = '';
          if (this.stream === stream) {
            this.stream = '';
            this.error = changed ? '目标成员已变更' : '音箱已切换播放源';
            this.disconnect();
          }
          if (shouldStop) return this.enqueue(() => this.stopMembers());
        });
        if (!current()) {
          await this.release();
          return;
        }
        if (!acquired) throw new Error('未取得音箱播放控制权');
        const url = this.baseURL + '/api/v1/jsplugin/miot' + LIVE_PATH + stream + '.mp3';
        this.attempted = true;
        const results = await owner.runExternalPlayback(() => this.mina.playURLs(members, url, '小米妙播', current));
        if (!current()) return;
        if (results.length !== members.length || !results.every(Boolean)) {
          throw new Error('部分音箱拒绝妙播，已请求停止本次投放');
        }
        this.accepted = stream;
      } catch (error) {
        if (this.stream === stream) this.stream = '';
        await this.release();
        throw error;
      }
    });
  }

  setVolume(stream: string, value: number, confirmed: (level: number) => void): Promise<void> {
    if (!stream || this.stream !== stream) return this.queue;
    const request = ++this.volumeRequest;
    return this.enqueue(async () => {
      const owner = this.manager;
      if (!owner || this.stream !== stream || request !== this.volumeRequest) return;
      const results = await owner.runExternalPlayback(() => Promise.allSettled(
        this.target.members.map(m => this.mina.setVolume(m.account_id, m.device_id, value)),
      ));
      if (this.manager !== owner || this.stream !== stream) return;
      if (!results.every(r => r.status === 'fulfilled' && r.value)) throw new Error('部分音箱未确认音量调整');
      this.volume = value;
      this.error = '';
      if (request === this.volumeRequest) confirmed(value);
    });
  }

  stop(stream = this.stream): Promise<void> {
    if (stream !== this.stream) return this.queue;
    this.stream = '';
    return this.enqueue(() => this.release());
  }
}
