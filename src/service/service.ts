// MIoT 智能音箱插件 - 设备控制服务
// 翻译自 Go 源码: plugins/songloft-plugin-xiaomi/service/service.go
// 协调 AccountManager 和 MinaHTTPClient，提供设备管理与播放控制的高层封装

/// <reference types="@songloft/plugin-sdk" />

import { AccountManager } from '../account/manager';
import { ConfigManager } from '../config/manager';
import { MinaAuth } from '../mina/auth';
import { MinaHTTPClient } from '../mina/client';
import type { PlayMetadata, StatusQueryOptions } from '../mina/client';
import { getTTSCommand, XIAOMI_IO_SID, LoginState } from '../mina/constants';
import type { DeviceConfig, DeviceTargetRef, MinaDevice } from '../types';

// ===== 导出类型 =====

export interface InterruptResult {
  status: 'accepted' | 'failed' | 'cancelled';
  /** 停止应答成功或经新状态回读确认的轮数，不代表音箱已静音。 */
  stop_rounds: number;
}

interface PreparedPlayback {
  play: () => Promise<boolean>;
  reserve: () => { ready: Promise<void>; release: () => void };
}

/** 两轮停止之间的间隔，只需覆盖固件转入媒体播放所需的落定时间。 */
const INTERRUPT_SETTLE_DELAY_MS = 600;

function encodePlaybackQueryForSpeaker(url: string, serverHost?: string): string {
  const base = serverHost?.trim().replace(/\/$/, '');
  if (!base || !url.startsWith(base + '/')) return url;

  const playbackPath = url.slice(base.length);
  // The host restores space-delimited options from a leading access_token.
  // Only adapt Songloft playback paths with options that round-trip without escaping.
  const playbackQuery = /^\/api\/v1\/songs\/\d+\/play(?:\.(?:flv|m3u8|mp3))?\?access_token=[\w.-]+(?:&(?:format|quality|normalize|radio_transcode|seek|speed|media|track|hls)=[\w.-]+)+$/;
  if (!playbackQuery.test(playbackPath)) return url;

  return base + playbackPath.replace(/&/g, '%20');
}

/** 设备信息（合并了API数据和本地配置） */
export interface DeviceInfo {
  deviceID: string;
  name: string;
  model: string;
  hardware: string;
  alias: string;
  presence: string;
  managed: boolean;
  volume: number;
  play_mode: string;
  playlist_id: number;
  current_song_index: number;
  last_selected_at: string;
}

// ===== 服务实现 =====

/**
 * MinaService - 小爱音箱设备控制服务
 * 提供设备列表获取、播放控制、音量设置、TTS等高层操作
 */
export class MinaService {
  private accountManager: AccountManager;
  private configManager: ConfigManager;
  /** 缓存设备ID → 设备硬件型号 */
  private deviceModelCache: Map<string, string>;
  /** 缓存设备ID → MIoT DID（MiIO RPC 使用） */
  private deviceMiotDIDCache: Map<string, string>;
  private interruptions = new Map<string, object>();
  /**
   * 待消费的曲目元数据队列（按设备）。
   * 外部插件（如洛雪音源）的主投送走自己的后端，只能下发 /mina/play-url 的三字段，
   * 设备于是拿到 default_cover_id 这个占位曲库 ID，触屏永远显示占位曲目、永远没有歌词。
   * 前端可以在每次起投前先把「歌名/歌手」登记到这里，play-url 到来时补上，
   * 于是 preparePlayURL 走 searchAudioId() 匹配真实 audioID。
   */
  private pendingPlayMeta = new Map<string, Array<{ title: string; artist: string; expires: number }>>();
  private static readonly PLAY_META_TTL_MS = 20000;
  /** 最近一次被消费的元数据：同一次起投的重试（play-url 重发）沿用它，避免错配到下一首。 */
  private lastPlayMeta = new Map<string, { meta: PlayMetadata; at: number }>();
  private static readonly PLAY_META_MAX = 4;
  private onControl?: (account: string, device: string) => void;
  setOnControl(callback: (account: string, device: string) => void): void { this.onControl = callback; }
  notifyControl(account: string, device: string): void { this.onControl?.(account, device); }

  async stopForInteraction(account: string, device: string, current: () => boolean): Promise<'stopped' | 'failed' | 'cancelled'> {
    if (!current()) return 'cancelled';
    this.interruptions.delete(this.playbackKey(account, device));
    const client = this.getClient(account);
    if (!client) return 'failed';
    return client.playerStopGuarded(device, current);
  }

  constructor(accountManager: AccountManager, configManager: ConfigManager) {
    this.accountManager = accountManager;
    this.configManager = configManager;
    this.deviceModelCache = new Map();
    this.deviceMiotDIDCache = new Map();
  }

  // ===== 设备列表 =====

  /**
   * 获取设备列表（从平台 API刷新，合并本地管理状态）
   * - 调用 client.getDeviceList() 获取最新设备列表
   * - 调用 accountManager.updateDeviceList() 合并到本地配置
   * - 返回合并后的设备信息（含 managed/volume/playMode 等本地设置）
   * - 如果API调用失败，返回本地缓存的设备列表
   */
  async getDevices(accountId: string): Promise<DeviceInfo[]> {
    const client = this.getClient(accountId);

    // 如果客户端不可用，回退到本地缓存
    if (!client) {
      songloft.log.warn('[MinaService] No client for account, returning cached devices: ' + accountId);
      return this.buildDeviceInfoFromLocal(accountId);
    }

    let apiDevices: MinaDevice[];
    try {
      apiDevices = await client.getDeviceList();
    } catch (e) {
      songloft.log.error('[MinaService] Failed to get device list from API: ' + String(e));
      return this.buildDeviceInfoFromLocal(accountId);
    }

    if (!apiDevices || apiDevices.length === 0) {
      // API返回空列表，仍使用本地缓存
      return this.buildDeviceInfoFromLocal(accountId);
    }

    // 更新设备型号缓存
    for (const dev of apiDevices) {
      this.deviceModelCache.set(dev.deviceID, dev.hardware);
      if (dev.miotDID) {
        this.deviceMiotDIDCache.set(dev.deviceID, dev.miotDID);
      }
    }

    // 合并到本地配置
    try {
      await this.accountManager.updateDeviceList(accountId, apiDevices);
    } catch (e) {
      songloft.log.error('[MinaService] Failed to update device list in config: ' + String(e));
    }

    // 从已合并的本地配置中构建返回结果（包含presence在线状态）
    return this.buildDeviceInfoMerged(accountId, apiDevices);
  }

  // ===== 播放控制 =====

  /** 登记一条待消费的曲目元数据；返回队列长度（0 表示被忽略）。 */
  pushPlayMeta(accountId: string, deviceId: string, meta: { title?: string; artist?: string }): number {
    const title = String(meta?.title || '').trim();
    if (!title) return 0;
    const key = this.playbackKey(accountId, deviceId);
    const list = (this.pendingPlayMeta.get(key) || []).filter(i => i.expires > Date.now());
    list.push({
      title,
      artist: String(meta?.artist || '').trim(),
      expires: Date.now() + MinaService.PLAY_META_TTL_MS,
    });
    while (list.length > MinaService.PLAY_META_MAX) list.shift();
    this.pendingPlayMeta.set(key, list);
    return list.length;
  }

  /** 取走一条未过期的曲目元数据；没有则返回 undefined（调用方回退旧行为）。 */
  private takePlayMeta(accountId: string, deviceId: string): PlayMetadata | undefined {
    const key = this.playbackKey(accountId, deviceId);
    const list = (this.pendingPlayMeta.get(key) || []).filter(i => i.expires > Date.now());
    const item = list.shift();
    if (list.length) this.pendingPlayMeta.set(key, list);
    else this.pendingPlayMeta.delete(key);
    if (item) {
      const meta = { title: item.title, artist: item.artist };
      this.lastPlayMeta.set(key, { meta, at: Date.now() });
      return meta;
    }
    // 队列空：同一次起投的重试（play-url 被重发）沿用 5s 内刚消费过的那条，
    // 超过 5s 一律返回 undefined，宁可回退占位也不把上一首的元数据套到新歌上。
    const last = this.lastPlayMeta.get(key);
    if (last && Date.now() - last.at < 5000) return last.meta;
    this.lastPlayMeta.delete(key);
    return undefined;
  }

  private playbackKey(accountId: string, deviceId: string): string {
    return JSON.stringify([accountId, deviceId]);
  }

  private cancelInterrupt(accountId: string, deviceId: string, current?: () => boolean): void {
    if (!current) this.onControl?.(accountId, deviceId);
    this.interruptions.delete(this.playbackKey(accountId, deviceId));
  }

  /** 两轮停止覆盖回答转入媒体播放的情况；新操作取消尚未发送的指令（#118）。 */
  async interruptAnswer(accountId: string, deviceId: string, current?: () => boolean): Promise<InterruptResult> {
    if (!current) this.onControl?.(accountId, deviceId);
    if (current?.() === false) return { status: 'cancelled', stop_rounds: 0 };
    const key = this.playbackKey(accountId, deviceId);
    const ticket = {};
    this.interruptions.set(key, ticket);
    let stopRounds = 0;
    try {
      const client = this.getClient(accountId);
      const isCurrent = () => this.interruptions.get(key) === ticket && this.getClient(accountId) === client && current?.() !== false;
      if (!client) return { status: 'failed', stop_rounds: 0 };
      for (let round = 0; round < 2; round++) {
        // 第二轮覆盖"原回答结束后自动转入媒体播放"，照旧无条件发送——状态回读可能
        // 误报 idle（songloft-org/songloft#449），不能用它换掉这轮保护。但 2s 对 AI
        // 问答是纯延迟，缩到固件落定所需的时间即可（#119）。
        if (round > 0) await new Promise(resolve => setTimeout(resolve, INTERRUPT_SETTLE_DELAY_MS));
        const result = await client.playerStopGuarded(deviceId, isCurrent, true);
        songloft.log.info(`[MinaService] interrupt device=${deviceId} round=${round + 1} result=${result}`);
        if (result !== 'stopped') return { status: result === 'cancelled' ? 'cancelled' : 'failed', stop_rounds: stopRounds };
        stopRounds++;
      }
      return { status: 'accepted', stop_rounds: stopRounds };
    } catch (e) {
      songloft.log.error('[MinaService] interruptAnswer failed: ' + String(e));
      return { status: this.interruptions.get(key) === ticket ? 'failed' : 'cancelled', stop_rounds: stopRounds };
    } finally {
      if (this.interruptions.get(key) === ticket) this.interruptions.delete(key);
    }
  }

  /**
   * 播放指定URL
   * 根据实际播放接口准备后下发；Music API 使用 REPLACE_ALL，直链保留预停。
   */
  async playURL(accountId: string, deviceId: string, url: string, song?: string | PlayMetadata, current?: () => boolean): Promise<boolean> {
    const play = await this.preparePlayURL(accountId, deviceId, url, song, current);
    return play ? play.play() : false;
  }

  /** 分组先并发准备型号、歌词与必要的预停，再统一下发；返回值与成员顺序一致。 */
  async playURLs(targets: DeviceTargetRef[], url: string, song?: string | PlayMetadata, current?: () => boolean): Promise<boolean[]> {
    // 分组时主设备登记的元数据同步给其余成员，避免只有一台显示正确曲目。
    let resolved = song;
    if (!resolved && targets.length) {
      const lead = this.takePlayMeta(targets[0].account_id, targets[0].device_id);
      if (lead) {
        resolved = lead;
        for (const t of targets.slice(1)) this.pushPlayMeta(t.account_id, t.device_id, lead);
      }
    }
    // 同一设备只能占位一次，否则第二个占位会等待第一个释放，形成死锁。
    const keys = targets.map(t => this.playbackKey(t.account_id, t.device_id));
    const members = new Map(keys.map((key, index) => [key, targets[index]]));
    const prepared = await Promise.all(Array.from(members.values(), t => this.preparePlayURL(t.account_id, t.device_id, url, resolved, current)));
    const reservations = prepared.flatMap(play => play ? [play.reserve()] : []);
    let pending: Promise<boolean>[];
    try {
      await Promise.all(reservations.map(r => r.ready));
      // 下发函数在第一次 await 前就把首条播放指令入队；必须先全部入队，再释放占位。
      pending = prepared.map(play => play ? play.play() : Promise.resolve(false));
    } finally {
      for (const r of reservations) r.release();
    }
    const results = await Promise.all(pending);
    const byMember = new Map(Array.from(members.keys(), (key, index) => [key, results[index]]));
    return keys.map(key => byMember.get(key) === true);
  }

  private async preparePlayURL(accountId: string, deviceId: string, url: string, song?: string | PlayMetadata, current?: () => boolean): Promise<PreparedPlayback | null> {
    if (current?.() === false) return null;
    this.cancelInterrupt(accountId, deviceId, current);
    const client = this.getClient(accountId);
    if (!client) {
      songloft.log.warn('[MinaService] playURL: no client for account: ' + accountId);
      return null;
    }
    const isCurrent = () => this.getClient(accountId) === client && current?.() !== false;
    try {
      const [{ hardware }, config] = await Promise.all([
        this.getDeviceIdentity(client, deviceId),
        this.configManager.getConfig(),
      ]);
      if (!isCurrent()) return null;
      const playbackURL = encodePlaybackQueryForSpeaker(url, config.server_host);
      if (playbackURL !== url) {
        songloft.log.info('[MinaService] Encoded Songloft playback query separators for device=' + deviceId);
      }
      // 调用方没带元数据时，消费前端登记的那一条（外部插件直推的场景）。
      const meta = song || this.takePlayMeta(accountId, deviceId);
      const play = await client.preparePlayByUrl(deviceId, playbackURL, hardware, config.music_api_model_disabled || [],
        !!config.indicator_light_enabled, config.default_cover_id,
        typeof meta === 'string'
          ? { enabled: !!config.touchscreen_lyrics_enabled, songName: meta || '' }
          : { enabled: !!config.touchscreen_lyrics_enabled, metadata: meta }, isCurrent);
      if (!isCurrent()) return null;
      return {
        reserve: () => client.reservePlaybackQueue(deviceId),
        play: async () => {
          if (!isCurrent()) return false;
          try {
            return await play();
          } catch (e) {
            songloft.log.error('[MinaService] playURL failed: ' + String(e));
            return false;
          }
        }
      };
    } catch (e) {
      songloft.log.error('[MinaService] playURL preparation failed: ' + String(e));
      return null;
    }
  }

  /**
   * 停止播放
   */
  async stopPlay(accountId: string, deviceId: string, current?: () => boolean): Promise<boolean> {
    if (current?.() === false) return false;
    this.cancelInterrupt(accountId, deviceId, current);
    const client = this.getClient(accountId);
    if (!client) {
      songloft.log.warn('[MinaService] stopPlay: no client for account: ' + accountId);
      return false;
    }

    try {
      return await client.playerStop(deviceId, current);
    } catch (e) {
      songloft.log.error('[MinaService] stopPlay failed: ' + String(e));
      return false;
    }
  }

  /**
   * 暂停播放
   */
  async pausePlay(accountId: string, deviceId: string, current?: () => boolean): Promise<boolean> {
    if (current?.() === false) return false;
    this.cancelInterrupt(accountId, deviceId, current);
    const client = this.getClient(accountId);
    if (!client) {
      songloft.log.warn('[MinaService] pausePlay: no client for account: ' + accountId);
      return false;
    }

    try {
      return await client.playerPause(deviceId, current);
    } catch (e) {
      songloft.log.error('[MinaService] pausePlay failed: ' + String(e));
      return false;
    }
  }

  /**
   * 暂停播放并核验是否真的生效（详见 MinaClient.playerPauseVerified）。
   * 返回 'stopped' 表示该设备忽略了 pause、已升级为 stop，调用方需知晓无法原位续播。
   */
  async pausePlayVerified(accountId: string, deviceId: string, current?: () => boolean): Promise<'paused' | 'stopped' | 'failed'> {
    if (current?.() === false) return 'failed';
    this.cancelInterrupt(accountId, deviceId, current);
    const client = this.getClient(accountId);
    if (!client) {
      songloft.log.warn('[MinaService] pausePlayVerified: no client for account: ' + accountId);
      return 'failed';
    }

    try {
      return await client.playerPauseVerified(deviceId, current);
    } catch (e) {
      songloft.log.error('[MinaService] pausePlayVerified failed: ' + String(e));
      return 'failed';
    }
  }

  /**
   * 恢复播放
   */
  async resumePlay(accountId: string, deviceId: string, current?: () => boolean): Promise<boolean> {
    if (current?.() === false) return false;
    this.cancelInterrupt(accountId, deviceId, current);
    const client = this.getClient(accountId);
    if (!client) {
      songloft.log.warn('[MinaService] resumePlay: no client for account: ' + accountId);
      return false;
    }

    try {
      return await client.playerResume(deviceId, current);
    } catch (e) {
      songloft.log.error('[MinaService] resumePlay failed: ' + String(e));
      return false;
    }
  }

  // ===== 音量 =====

  /**
   * 设置音量 (0-100)
   * 成功后更新本地配置 deviceConfig.volume
   */
  async setVolume(accountId: string, deviceId: string, volume: number): Promise<boolean> {
    const client = this.getClient(accountId);
    if (!client) {
      songloft.log.warn('[MinaService] setVolume: no client for account: ' + accountId);
      return false;
    }

    try {
      const ok = await client.setVolume(deviceId, volume);
      if (ok) {
        // 成功后更新本地配置
        try {
          await this.accountManager.updateDeviceConfig(accountId, deviceId, { volume });
        } catch (e) {
          songloft.log.warn('[MinaService] Failed to save volume to config: ' + String(e));
        }
      }
      return ok;
    } catch (e) {
      songloft.log.error('[MinaService] setVolume failed: ' + String(e));
      return false;
    }
  }

  /**
   * 获取设备音量
   * @returns 音量 (0-100)，失败返回 -1
   */
  async getVolume(accountId: string, deviceId: string): Promise<number> {
    const client = this.getClient(accountId);
    if (!client) {
      songloft.log.warn('[MinaService] getVolume: no client for account: ' + accountId);
      return -1;
    }

    try {
      return await client.getVolume(deviceId);
    } catch (e) {
      songloft.log.error('[MinaService] getVolume failed: ' + String(e));
      return -1;
    }
  }

  /**
   * 读回设备真实音量并同步到本地配置（**不下发**任何音量指令）。
   *
   * 用于「小爱固件自己已经把音量调好了」的场景——语音口令「大声/小声一点」「音量调到 X」都由
   * 固件原生处理，插件再算一次 ±10 下发就变成同一条口令调两次音量：用户听到小爱播报 15%，
   * 界面却显示插件自己算出的 25%（songloft-org/songloft-plugin-miot#61）。
   *
   * @returns 设备真实音量 (0-100)，读取失败返回 -1
   */
  async syncVolumeFromDevice(accountId: string, deviceId: string): Promise<number> {
    const volume = await this.getVolume(accountId, deviceId);
    if (volume < 0) {
      return -1;
    }
    try {
      await this.accountManager.updateDeviceConfig(accountId, deviceId, { volume });
    } catch (e) {
      songloft.log.warn('[MinaService] Failed to save synced volume to config: ' + String(e));
    }
    return volume;
  }

  // ===== TTS =====

  /**
   * TTS语音播报；null 表示下发结果未确认，不能自动重发。
   */
  async textToSpeech(accountId: string, deviceId: string, text: string, current?: () => boolean): Promise<boolean | null> {
    if (current?.() === false) return false;
    this.cancelInterrupt(accountId, deviceId, current);
    const client = this.getClient(accountId);
    if (!client) {
      songloft.log.warn(`[MinaService] textToSpeech: no client account=${accountId} device=${deviceId} text_length=${text.length}`);
      return false;
    }

    try {
      const identity = await this.getDeviceIdentity(client, deviceId);
      const ttsCommand = getTTSCommand(identity.hardware);
      if (ttsCommand) {
        await this.ensureXiaomiIOToken(accountId, client);
      }

      songloft.log.info(`[MinaService] textToSpeech start account=${accountId} device=${deviceId} hardware=${identity.hardware || ''} miot_did=${identity.miotDID || ''} tts_command=${ttsCommand || ''} text_length=${text.length}`);
      if (current?.() === false) return false;
      const ok = await client.textToSpeech(deviceId, text, { ...identity, isCurrent: current });
      songloft.log.info(`[MinaService] textToSpeech done account=${accountId} device=${deviceId} ok=${ok}`);
      return ok;
    } catch (e) {
      songloft.log.error(`[MinaService] textToSpeech failed account=${accountId} device=${deviceId}: ${String(e)}`);
      return false;
    }
  }

  // ===== 设备状态管理 =====

  /**
   * 更新设备管理状态（是否被本插件管理）
   * 仅更新本地配置，不需要调用远程API
   */
  async updateManagedStatus(accountId: string, deviceId: string, managed: boolean): Promise<boolean> {
    if (!accountId || !deviceId) {
      songloft.log.warn('[MinaService] updateManagedStatus: accountId and deviceId cannot be empty');
      return false;
    }

    try {
      await this.accountManager.updateDeviceConfig(accountId, deviceId, { managed });
      return true;
    } catch (e) {
      songloft.log.error('[MinaService] updateManagedStatus failed: ' + String(e));
      return false;
    }
  }

  /**
   * 记录最后选中的设备
   * 更新 accountManager.setLastSelectedDevice 和 deviceConfig.last_selected_at
   */
  async updateLastSelection(accountId: string, deviceId: string): Promise<boolean> {
    if (!accountId || !deviceId) {
      songloft.log.warn('[MinaService] updateLastSelection: accountId and deviceId cannot be empty');
      return false;
    }

    try {
      await this.accountManager.setLastSelectedDevice(accountId, deviceId);
      await this.accountManager.updateDeviceConfig(accountId, deviceId, {
        last_selected_at: new Date().toISOString(),
      });
      return true;
    } catch (e) {
      songloft.log.error('[MinaService] updateLastSelection failed: ' + String(e));
      return false;
    }
  }

  /**
   * 获取设备播放状态
   * @returns 播放状态对象，失败返回 null
   */
  async getPlayerStatus(accountId: string, deviceId: string, options: StatusQueryOptions = {}): Promise<any> {
    const client = this.getClient(accountId);
    if (!client) {
      songloft.log.warn('[MinaService] getPlayerStatus: no client for account: ' + accountId);
      return null;
    }

    try {
      return await client.getPlayerStatus(deviceId, options);
    } catch (e) {
      songloft.log.error('[MinaService] getPlayerStatus failed: ' + String(e));
      return null;
    }
  }

  /**
   * 获取设备播放状态并解析出 status / position。
   *
   * ubus 响应形如 `{ data: { info: '{"status":1,"volume":50,"play_song_detail":{"position":12000}}' } }`：
   * status 1=playing / 2=paused / 0=stopped，-1 表示拿不到；position 为**流内**偏移（秒），
   * 带 seek/倍速的流要换算成曲内绝对位置：流内偏移 × getPlaybackSpeed() + getStreamSeekOffsetSec()
   * （speed=1 时退化为只加 seekOffset）。设备不上报 play_song_detail 时 position 退化为 0
   * （此时别拿它当「真在开头」用）。
   *
   * hasPosition 表示设备实际返回了有效进度；缺失时 position 仍为 0 以兼容旧调用方，
   * 但循环/停滞探测必须检查 hasPosition，不能把兜底的 0 当作设备真的回零。
   * duration 是设备当前媒体的**流长**（秒，0 = 未上报），用于判断音箱在放的到底是不是
   * 我们推的那条流：status=1 只说明音箱在响，小爱接管播它自己的内容时同样是 1
   * （见 PlaylistManager.matchDeviceStream，songloft-org/songloft-plugin-miot#96）。
   */
  async getPlayState(accountId: string, deviceId: string, options: StatusQueryOptions = {}): Promise<{ status: number; position: number; duration: number; hasPosition: boolean; sampledAt?: number; }> {
    const raw = await this.getPlayerStatus(accountId, deviceId, options);
    let status = -1;
    let position = 0;
    let duration = 0;
    let hasPosition = false;
    const info = (raw?.data as any)?.info;
    if (typeof info === 'string') {
      try {
        const parsed = JSON.parse(info);
        if (typeof parsed.status === 'number') status = parsed.status;
        if (parsed.play_song_detail && typeof parsed.play_song_detail.position === 'number'
          && Number.isFinite(parsed.play_song_detail.position) && parsed.play_song_detail.position >= 0) {
          position = parsed.play_song_detail.position / 1000;
          hasPosition = true;
        }
        if (parsed.play_song_detail && typeof parsed.play_song_detail.duration === 'number'
          && Number.isFinite(parsed.play_song_detail.duration) && parsed.play_song_detail.duration > 0) {
          duration = parsed.play_song_detail.duration / 1000;
        }
      } catch { }
    }
    return {
      status, position, duration, hasPosition,
      ...(typeof raw?.sampledAt === 'number' ? { sampledAt: raw.sampledAt } : {})
    };
  }

  // ===== 内部辅助方法 =====

  /**
   * 获取账号对应的 MinaHTTPClient
   * 账号未登录或客户端不存在时返回 null
   */
  private getClient(accountId: string): MinaHTTPClient | null {
    const client = this.accountManager.getMinaClient(accountId);
    if (!client) {
      return null;
    }
    return client as MinaHTTPClient;
  }

  /**
   * 获取设备硬件型号（先查缓存，缓存不存在则刷新设备列表）
   */
  private async getDeviceHardware(client: MinaHTTPClient, deviceId: string): Promise<string> {
    return (await this.getDeviceIdentity(client, deviceId)).hardware;
  }

  /**
   * 获取设备硬件型号和 MIoT DID（先查缓存，缓存不存在则刷新设备列表）
   */
  private async getDeviceIdentity(client: MinaHTTPClient, deviceId: string): Promise<{ hardware: string; miotDID: string }> {
    const cachedHardware = this.deviceModelCache.get(deviceId) || '';
    const cachedMiotDID = this.deviceMiotDIDCache.get(deviceId) || '';
    if (cachedHardware && cachedMiotDID) {
      return { hardware: cachedHardware, miotDID: cachedMiotDID };
    }

    // 缓存中没有，刷新设备列表
    try {
      const devices = await client.getDeviceList();
      for (const dev of devices) {
        this.deviceModelCache.set(dev.deviceID, dev.hardware);
        if (dev.miotDID) {
          this.deviceMiotDIDCache.set(dev.deviceID, dev.miotDID);
        }
        if (dev.deviceID === deviceId) {
          return { hardware: dev.hardware || '', miotDID: dev.miotDID || '' };
        }
      }
    } catch (e) {
      songloft.log.warn('[MinaService] Failed to refresh device list for identity lookup: ' + String(e));
    }

    return { hardware: cachedHardware, miotDID: cachedMiotDID };
  }

  /**
   * 确保当前客户端带有 xiaomiio serviceToken，用于 MiIO RPC。
   * 老账号如果只保存了 micoapi，会通过 passToken 懒加载补齐。
   */
  private async ensureXiaomiIOToken(accountId: string, client: MinaHTTPClient): Promise<boolean> {
    const tokenInfo = client.getTokenInfo();
    const existing = tokenInfo.services[XIAOMI_IO_SID];
    if (existing && existing.service_token && existing.ssecurity && (!existing.expires_at || existing.expires_at > Date.now())) {
      return true;
    }

    const account = await this.accountManager.getAccount(accountId);
    if (!account) {
      songloft.log.warn(`[MinaService] ensureXiaomiIOToken: account not found account=${accountId}`);
      return false;
    }

    const saved = account.services[XIAOMI_IO_SID];
    if (saved && saved.service_token && saved.ssecurity && (!saved.expires_at || saved.expires_at > Date.now())) {
      tokenInfo.services[XIAOMI_IO_SID] = saved;
      client.updateTokenInfo(tokenInfo);
      return true;
    }

    if (!account.pass_token || !account.user_id) {
      songloft.log.warn(`[MinaService] ensureXiaomiIOToken: no passToken/userId account=${accountId}`);
      return false;
    }

    songloft.log.info(`[MinaService] ensureXiaomiIOToken: exchanging passToken account=${accountId}`);
    const auth = new MinaAuth();
    const result = await auth.refreshByPassToken(account.pass_token, account.user_id, XIAOMI_IO_SID);
    if (result.state !== LoginState.SUCCESS || !result.tokenInfo?.services[XIAOMI_IO_SID]) {
      songloft.log.warn(`[MinaService] ensureXiaomiIOToken: exchange failed account=${accountId} error=${result.error || ''}`);
      return false;
    }

    tokenInfo.services[XIAOMI_IO_SID] = result.tokenInfo.services[XIAOMI_IO_SID];
    if (!tokenInfo.user_id && result.tokenInfo.user_id) {
      tokenInfo.user_id = result.tokenInfo.user_id;
    }
    client.updateTokenInfo(tokenInfo);
    await this.accountManager.setAccountLoggedIn(accountId, tokenInfo);
    songloft.log.info(`[MinaService] ensureXiaomiIOToken: token ready account=${accountId}`);
    return true;
  }

  /**
   * 从本地配置构建 DeviceInfo 列表（不含在线状态）
   */
  private async buildDeviceInfoFromLocal(accountId: string): Promise<DeviceInfo[]> {
    const devices = await this.configManager.getDevices(accountId);
    return devices.map(dev => ({
      deviceID: dev.device_id,
      name: dev.device_name,
      model: dev.model,
      hardware: dev.hardware,
      alias: dev.alias,
      presence: 'offline', // 无法获取在线状态时默认 offline
      managed: dev.managed,
      volume: dev.volume,
      play_mode: dev.play_mode,
      playlist_id: dev.playlist_id,
      current_song_index: dev.current_song_index,
      last_selected_at: dev.last_selected_at,
    }));
  }

  /**
   * 合并API设备数据和本地配置构建 DeviceInfo 列表
   * presence 字段用于判断设备是否在线
   */
  private async buildDeviceInfoMerged(accountId: string, apiDevices: MinaDevice[]): Promise<DeviceInfo[]> {
    // 从已合并的本地配置中读取（updateDeviceList 已保存）
    const localDevices = await this.configManager.getDevices(accountId);
    const localMap = new Map<string, DeviceConfig>();
    for (const dev of localDevices) {
      localMap.set(dev.device_id, dev);
    }

    return apiDevices.map(apiDev => {
      const local = localMap.get(apiDev.deviceID);
      return {
        deviceID: apiDev.deviceID,
        name: apiDev.name,
        model: apiDev.model || '',
        hardware: apiDev.hardware || '',
        alias: apiDev.alias || '',
        presence: apiDev.presence || 'offline',
        managed: local?.managed ?? true,
        volume: local?.volume ?? 0,
        play_mode: local?.play_mode ?? 'order',
        playlist_id: local?.playlist_id ?? 0,
        current_song_index: local?.current_song_index ?? 0,
        last_selected_at: local?.last_selected_at ?? '',
      };
    });
  }
}
