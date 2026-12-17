// MIoT 智能音箱插件 - 配置管理器
// 基于 songloft.storage API 实现配置持久化（异步桥接）

/// <reference types="@songloft/plugin-sdk" />

import { normalizeSongMatchThreshold } from '../indexing/song_match';

import type {
  PluginConfig,
  ExternalSearchSource,
  SearchProviderRegistration,
  AccountConfig,
  DeviceConfig,
  DeviceGroup,
  ProgressGroup,
  DeviceTargetRef,
  WebhookConfig,
  VoiceCommand,
  ScheduledTask,
  TaskLog,
  AIConfig,
  PlaylistProgress,
  PlaylistProgressStore,
} from '../types';
import { DEFAULT_CHAT_CONFIG, readChatConfig, validateChatConfig } from '../chat/types';
import type { ChatConfig } from '../chat/types';

import { DEFAULT_MEMORY_MAX_RECORDS, normalizeMemoryMaxRecords } from '../memory/types';
import { getDefaultVoiceCommands, PLAY_LOCAL_SONG_KEYWORD } from '../voicecmd/defaults';

// ===== 存储键常量 =====
const STORAGE_KEY_CONFIG = 'config';
const STORAGE_KEY_ACCOUNTS = 'accounts';
const STORAGE_KEY_WEBHOOKS = 'webhooks';
const STORAGE_KEY_VOICE_COMMANDS = 'voice_commands';
// 自定义口令独立存储：Web/App 保存内置口令时不会覆盖自定义动作链。
const STORAGE_KEY_CUSTOM_VOICE_COMMANDS = 'custom_voice_commands';
const STORAGE_KEY_PLAY_LOCAL_SONG_MIGRATED = 'voice_commands:play_local_song_migrated';
const STORAGE_KEY_RANDOM_PLAYBACK_MIGRATED = 'voice_commands:random_playback_migrated';
const STORAGE_KEY_SCHEDULED_TASKS = 'scheduled_tasks';
const STORAGE_KEY_SCHEDULE_LOGS = 'schedule_logs';
const STORAGE_KEY_AI_CONFIG = 'ai_config';
const STORAGE_KEY_SEARCH_PROVIDERS = 'search_provider_registry';
const STORAGE_KEY_DEVICE_GROUPS = 'device_groups';
const STORAGE_KEY_PROGRESS_GROUPS = 'playlist_progress_groups';
const STORAGE_KEY_PLAYLIST_PROGRESS = 'playlist_progress';

/** 搜索源候选注册默认搜索子路径 */
const DEFAULT_SEARCH_PATH = '/api/search/topone';

/** 日志最大条数（环形缓冲） */
const MAX_SCHEDULE_LOGS = 200;

/**
 * 每个播放范围最多记多少个歌单的播放进度。
 * 进度是每次切歌都要写的热数据，整表以一个 JSON 落在 storage 里，必须有界：
 * 超出后按 updated_at 淘汰最久没播的歌单（用户几乎不会在 30 个歌单之间来回切）。
 */
const MAX_PLAYLIST_PROGRESS_PER_DEVICE = 30;

/**
 * 歌单进度的作用域键。
 *
 * 一律记在「PlaylistManager 的主设备」名下（分组共享主设备的那一份），与
 * `PlaylistManager.persistState` 写 DeviceConfig 的口径完全一致。调用方拿到的是
 * 用户点的那台设备，分组时它可能不是主设备，所以要用 `pm.getPrimary()` 的结果来构造。
 */
export function playlistProgressScope(accountId: string, deviceId: string): string {
  return accountId + ':' + deviceId;
}

export function progressGroupScope(groupId: string): string {
  return 'progress:' + groupId;
}

/** 默认插件配置 */
function defaultPluginConfig(): PluginConfig {
  return {
    version: '1.0',
    server_host: '',
    timezone: 'Asia/Shanghai',
    conversation_monitor_enabled: false,
    voice_command_enabled: false,
    voice_memory_enabled: true,
    voice_memory_max_records: DEFAULT_MEMORY_MAX_RECORDS,
    scheduled_tasks_enabled: false,
    force_mp3: false,
    radio_force_mp3: false,
    volume_normalize: false,
    song_transition_offset: 0,
    external_search_enabled: false,
    external_search_url: '',
    external_search_token: '',
    external_search_sources: [],
    external_search_playlist_id: '',
    external_search_timeout: 6,
    external_search_no_import: false,
    search_priority: 'parallel',
    song_match_threshold: 70,
    indicator_light_enabled: true,
    default_cover_id: '1732418460076477549',
    touchscreen_lyrics_enabled: false,
    interrupt_tts_hint_enabled: false,
    interrupt_tts_hint_text: '正在搜索，请稍候',
    play_announcement_enabled: false,
    play_announcement_template: '即将播放{artist}的{song}',
    play_announcement_wait_mode: 'auto',
    play_announcement_delay: 3,
    play_announcement_scope: 'voice',
    conversation_poll_interval: 2,
    debug_log_enabled: false,
    smart_resume_timeout: 30,
    hourly_chime_resume_enabled: false,
    max_song_index: 10000,
    ai_config: defaultAIConfig(),
  };
}

/** 默认 AI 配置 */
function defaultAIConfig(): AIConfig {
  return {
    enabled: false,
    api_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    api_key: '',
    custom_headers: {},
    model: 'qwen-flash',
    timeout: 6,
  };
}

/**
 * 配置管理器
 * 使用 songloft.storage API（异步）实现分键持久化存储
 */
export class ConfigManager {

  // ===== 热路径内存缓存 =====
  // 仅缓存每秒轮询 / 每条语音消息都会读的 config 与 accounts 两个 key，
  // 其余 key 不缓存（非热路径，避免过度设计）。
  //
  // 设计要点：
  // - 缓存 in-flight Promise 而非最终值，防止 async 让出期间并发读触发的
  //   「惊群」重复 storage.get。load 内部有 try/catch 不会 reject，不存在
  //   缓存到 rejected Promise 的风险。
  // - 写穿透：saveConfig/saveAccounts 写盘后直接把新值塞回缓存，写后读即新值。
  //   所有账号写入（add/update/remove/updateDevice/setLastSelectedDevice）
  //   最终都经 saveAccounts，自动失效。
  // - 引用约定：getAccounts 返回缓存数组引用。现有调用方模式均为
  //   「get → 原地改 → saveAccounts 写回」，改的就是要写回的数据，语义正确。
  //   getConfig 每次返回浅合并的新对象，不暴露缓存引用。
  private accountsCache: Promise<AccountConfig[]> | null = null;
  private configCache: Promise<Partial<PluginConfig>> | null = null;
  private configWrite: Promise<unknown> = Promise.resolve();
  // 歌单进度表：每次切歌都要读改写，不缓存就是每首歌一次多余的 storage.get。
  // 与上面两个 key 同一套约定（缓存 in-flight Promise + 写穿透）。
  private playlistProgressCache: Promise<PlaylistProgressStore> | null = null;
  private playlistProgressWrite: Promise<void> = Promise.resolve();

  private chatConfigWrite: Promise<unknown> = Promise.resolve();

  async getChatConfig(): Promise<ChatConfig> {
    await this.chatConfigWrite.catch(() => { });
    const raw = await songloft.storage.get('chat_config_v1');
    if (!raw) return validateChatConfig({});
    try { return readChatConfig(JSON.parse(raw as string)); }
    catch { throw new Error('AI 对话配置损坏，原配置已保留'); }
  }

  saveChatConfig(updates: Partial<ChatConfig>): Promise<ChatConfig> {
    const pending = this.chatConfigWrite.catch(() => { }).then(async () => {
      const raw = await songloft.storage.get('chat_config_v1');
      const current = raw ? readChatConfig(JSON.parse(raw as string)) : DEFAULT_CHAT_CONFIG;
      const next = validateChatConfig(updates, current);
      await songloft.storage.set('chat_config_v1', JSON.stringify(next));
      return next;
    });
    this.chatConfigWrite = pending;
    return pending;
  }

  // ===== 通用存储读写 =====

  /** 从storage读取JSON数据，不存在则返回默认值 */
  private async load<T>(key: string, defaultValue: T): Promise<T> {
    const raw = await songloft.storage.get(key);
    if (raw === null || raw === undefined || raw === '') {
      return defaultValue;
    }
    try {
      return JSON.parse(raw as string) as T;
    } catch {
      return defaultValue;
    }
  }

  /** 将JSON数据写入storage */
  private async save<T>(key: string, value: T): Promise<void> {
    await songloft.storage.set(key, JSON.stringify(value));
  }

  // ===== 全局配置 =====

  /** 获取插件全局配置（与默认值合并，确保新增字段有默认值） */
  async getConfig(): Promise<PluginConfig> {
    if (this.configCache === null) {
      this.configCache = this.loadConfig().catch(error => {
        this.configCache = null;
        throw error;
      });
    }
    const stored = await this.configCache;
    const merged = { ...defaultPluginConfig(), ...stored };
    merged.song_match_threshold = normalizeSongMatchThreshold(stored.song_match_threshold);
    merged.voice_memory_enabled = stored.voice_memory_enabled !== false;
    merged.voice_memory_max_records = normalizeMemoryMaxRecords(stored.voice_memory_max_records);
    merged.external_search_sources = this.normalizeSearchSources(merged);
    return merged;
  }

  private async loadConfig(): Promise<Partial<PluginConfig>> {
    const stored = await this.load<Partial<PluginConfig> & { conversation_poll_debug?: boolean }>(STORAGE_KEY_CONFIG, {});
    // 并发读取共用一次迁移，避免迟到的旧配置写回覆盖新的设置。
    const legacy = 'conversation_poll_debug' in stored || Boolean(stored.external_search_url?.trim());
    if (!legacy) return stored;

    if (stored.debug_log_enabled === undefined && typeof stored.conversation_poll_debug === 'boolean') {
      stored.debug_log_enabled = stored.conversation_poll_debug;
    }
    delete stored.conversation_poll_debug;
    if (stored.external_search_url?.trim()) {
      stored.external_search_sources = this.normalizeSearchSources({ ...defaultPluginConfig(), ...stored });
      stored.external_search_url = '';
      stored.external_search_token = '';
    }
    await this.save(STORAGE_KEY_CONFIG, stored);
    return stored;
  }

  /**
   * 归一化外部搜索源列表：清洗数组；若数组为空但存在旧单值配置，则迁移为单元素列表。
   */
  private normalizeSearchSources(cfg: PluginConfig): ExternalSearchSource[] {
    const arr = Array.isArray(cfg.external_search_sources) ? cfg.external_search_sources : [];
    const valid = arr
      .filter((s) => s && typeof s.url === 'string')
      .map((s) => ({
        id: s.id || `src_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        name: typeof s.name === 'string' ? s.name : '',
        url: (s.url || '').trim(),
        token: typeof s.token === 'string' ? s.token.trim() : '',
        enabled: s.enabled !== false,
      }))
      .filter((s) => s.url !== '');
    if (valid.length > 0) return valid;
    const legacyUrl = (cfg.external_search_url || '').trim();
    if (legacyUrl) {
      return [{
        id: 'legacy',
        name: '已迁移的搜索源',
        url: legacyUrl,
        token: (cfg.external_search_token || '').trim(),
        enabled: true,
      }];
    }
    return [];
  }

  /** 保存插件全局配置 */
  async saveConfig(config: PluginConfig): Promise<void> {
    await this.save(STORAGE_KEY_CONFIG, config);
    this.configCache = config.external_search_url?.trim() ? null : Promise.resolve(config);
  }

  /** 串行合并各入口提交的字段，避免并发更新覆盖其他设置。 */
  updateConfig(updates: Partial<PluginConfig>, current?: () => boolean): Promise<PluginConfig> {
    const pending = this.configWrite.catch(() => {}).then(async () => {
      const config = await this.getConfig();
      if (current?.() === false) return config;
      const next = { ...config, ...updates };
      await this.saveConfig(next);
      return next;
    });
    this.configWrite = pending;
    return pending;
  }

  // ===== 账号管理（存储层） =====

  /** 获取所有账号配置 */
  async getAccounts(): Promise<AccountConfig[]> {
    if (this.accountsCache === null) {
      this.accountsCache = this.load<AccountConfig[]>(STORAGE_KEY_ACCOUNTS, []);
    }
    return this.accountsCache;
  }

  /** 保存所有账号配置 */
  async saveAccounts(accounts: AccountConfig[]): Promise<void> {
    await this.save(STORAGE_KEY_ACCOUNTS, accounts);
    this.accountsCache = Promise.resolve(accounts);
  }

  /** 按ID获取单个账号配置 */
  async getAccount(accountId: string): Promise<AccountConfig | null> {
    const accounts = await this.getAccounts();
    return accounts.find(a => a.id === accountId) ?? null;
  }

  /** 添加账号配置（追加） */
  async addAccount(account: AccountConfig): Promise<void> {
    const accounts = await this.getAccounts();
    // 检查是否已存在
    if (accounts.some(a => a.id === account.id)) {
      throw new Error(`Account already exists: ${account.id}`);
    }
    accounts.push(account);
    await this.saveAccounts(accounts);
  }

  /** 更新账号配置（按ID匹配并合并字段） */
  async updateAccount(accountId: string, updates: Partial<AccountConfig>): Promise<void> {
    const accounts = await this.getAccounts();
    const idx = accounts.findIndex(a => a.id === accountId);
    if (idx === -1) {
      throw new Error(`Account not found: ${accountId}`);
    }
    accounts[idx] = { ...accounts[idx], ...updates, updated_at: new Date().toISOString() };
    await this.saveAccounts(accounts);
  }

  /** 删除账号配置 */
  async removeAccount(accountId: string): Promise<void> {
    const accounts = await this.getAccounts();
    const filtered = accounts.filter(a => a.id !== accountId);
    if (filtered.length === accounts.length) {
      throw new Error(`Account not found: ${accountId}`);
    }
    await this.saveAccounts(filtered);
    // 账号下所有设备的歌单进度一起清掉，否则账号删了进度还在表里占位到永远
    await this.removePlaylistProgressByAccount(accountId);
  }

  // ===== 设备管理（存储层） =====

  /** 获取某账号的设备列表 */
  async getDevices(accountId: string): Promise<DeviceConfig[]> {
    const account = await this.getAccount(accountId);
    return account?.devices ?? [];
  }

  /** 更新某账号下特定设备的配置 */
  async updateDevice(accountId: string, deviceId: string, updates: Partial<DeviceConfig>): Promise<void> {
    const accounts = await this.getAccounts();
    const accIdx = accounts.findIndex(a => a.id === accountId);
    if (accIdx === -1) {
      throw new Error(`Account not found: ${accountId}`);
    }
    const devIdx = accounts[accIdx].devices.findIndex(d => d.device_id === deviceId);
    if (devIdx === -1) {
      throw new Error(`Device not found: ${deviceId}`);
    }
    accounts[accIdx].devices[devIdx] = { ...accounts[accIdx].devices[devIdx], ...updates };
    accounts[accIdx].updated_at = new Date().toISOString();
    await this.saveAccounts(accounts);
  }

  /** 设置账号最后选中的设备 */
  async setLastSelectedDevice(accountId: string, deviceId: string): Promise<void> {
    await this.updateAccount(accountId, { last_selected_device_id: deviceId });
  }

  // ===== 歌单播放进度（每设备 × 每歌单） =====

  /**
   * 读取整张进度表。返回缓存引用（与 getAccounts 同约定）：调用方原地改完必须走
   * savePlaylistProgressStore 写回。存储内容被写坏（不是对象）时退回空表，不污染调用方。
   */
  private async getPlaylistProgressStore(): Promise<PlaylistProgressStore> {
    if (this.playlistProgressCache === null) {
      this.playlistProgressCache = this.load<PlaylistProgressStore>(STORAGE_KEY_PLAYLIST_PROGRESS, {});
    }
    const store = await this.playlistProgressCache;
    if (!store || typeof store !== 'object' || Array.isArray(store)) {
      const empty: PlaylistProgressStore = {};
      this.playlistProgressCache = Promise.resolve(empty);
      return empty;
    }
    return store;
  }

  private updatePlaylistProgressStore(update: (store: PlaylistProgressStore) => boolean): Promise<void> {
    const pending = this.playlistProgressWrite.catch(() => {}).then(async () => {
      const store = { ...await this.getPlaylistProgressStore() };
      if (!update(store)) return;
      await this.save(STORAGE_KEY_PLAYLIST_PROGRESS, store);
      this.playlistProgressCache = Promise.resolve(store);
    });
    this.playlistProgressWrite = pending;
    return pending;
  }

  /** 读取某设备在某歌单的播放进度；无有效记录返回 null */
  async getPlaylistProgress(scopeKey: string, playlistId: number): Promise<PlaylistProgress | null> {
    if (!scopeKey || !playlistId || playlistId <= 0) return null;
    await this.playlistProgressWrite.catch(() => {});
    const store = await this.getPlaylistProgressStore();
    const list = store[scopeKey];
    if (!Array.isArray(list)) return null;
    const hit = list.find(p => p && p.playlist_id === playlistId && p.song_id > 0);
    return hit ?? null;
  }

  /** 写入某设备在某歌单的播放进度（同歌单覆盖，超出上限淘汰最久没播的） */
  async savePlaylistProgress(scopeKey: string, progress: PlaylistProgress, modeOnly = false): Promise<void> {
    if (!scopeKey || !progress || progress.playlist_id <= 0 || progress.song_id <= 0) return;
    await this.updatePlaylistProgressStore(store => {
      const list = (Array.isArray(store[scopeKey]) ? store[scopeKey] : [])
        .filter(p => p && p.playlist_id > 0 && p.song_id > 0);
      const previous = list.find(p => p.playlist_id === progress.playlist_id);
      const kept = list.filter(p => p.playlist_id !== progress.playlist_id);
      const anchor = modeOnly && previous ? previous : progress;
      kept.push({ ...anchor, play_mode: progress.play_mode ?? previous?.play_mode });
      kept.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
      store[scopeKey] = kept.slice(0, MAX_PLAYLIST_PROGRESS_PER_DEVICE);
      return true;
    });
  }

  /** 删除某设备在某歌单的播放进度（歌单 ID 已失效时清理）；无记录则静默 */
  async removePlaylistProgress(scopeKey: string, playlistId: number): Promise<void> {
    if (!scopeKey || !playlistId || playlistId <= 0) return;
    await this.updatePlaylistProgressStore(store => {
      const list = store[scopeKey];
      if (!Array.isArray(list)) return false;
      const filtered = list.filter(p => !p || p.playlist_id !== playlistId);
      if (filtered.length === list.length) return false;
      if (filtered.length === 0) {
        delete store[scopeKey];
      } else {
        store[scopeKey] = filtered;
      }
      return true;
    });
  }

  /** 删除某账号下所有设备的歌单进度（账号被移除时调用） */
  async removePlaylistProgressByAccount(accountId: string): Promise<void> {
    if (!accountId) return;
    const prefix = accountId + ':';
    await this.updatePlaylistProgressStore(store => {
      const keys = Object.keys(store).filter(key => key.startsWith(prefix));
      for (const key of keys) delete store[key];
      return keys.length > 0;
    });
    const groups = await this.getProgressGroups();
    const removedGroupIds: string[] = [];
    let groupsChanged = false;
    const remainingGroups = groups.flatMap(group => {
      const members = group.members.filter(member => member.account_id !== accountId);
      if (members.length !== group.members.length) groupsChanged = true;
      if (members.length < 2) {
        removedGroupIds.push(group.id);
        return [];
      }
      return [{ ...group, members, updated_at: new Date().toISOString() }];
    });
    if (groupsChanged) {
      await this.saveProgressGroups(remainingGroups);
      await this.updatePlaylistProgressStore(store => {
        let changed = false;
        for (const groupId of removedGroupIds) {
          const scope = progressGroupScope(groupId);
          if (scope in store) {
            delete store[scope];
            changed = true;
          }
        }
        return changed;
      });
    }
  }

  private async copyProgressScope(sourceScope: string, targetScope: string): Promise<void> {
    if (!sourceScope || !targetScope || sourceScope === targetScope) return;
    await this.updatePlaylistProgressStore(store => {
      const source = Array.isArray(store[sourceScope]) ? store[sourceScope] : [];
      if (!source.length) return false;
      const target = Array.isArray(store[targetScope]) ? store[targetScope] : [];
      const byPlaylist = new Map<number, PlaylistProgress>();
      for (const item of [...target, ...source]) {
        if (!item || item.playlist_id <= 0 || item.song_id <= 0) continue;
        const previous = byPlaylist.get(item.playlist_id);
        if (!previous || (item.updated_at || 0) >= (previous.updated_at || 0)) {
          byPlaylist.set(item.playlist_id, item);
        }
      }
      store[targetScope] = [...byPlaylist.values()]
        .sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0))
        .slice(0, MAX_PLAYLIST_PROGRESS_PER_DEVICE);
      return true;
    });
  }

  private async mergeProgressScopes(targetScope: string, sourceScopes: string[]): Promise<void> {
    const uniqueSources = [...new Set(sourceScopes.filter(scope => scope && scope !== targetScope))];
    if (!uniqueSources.length) return;
    await this.updatePlaylistProgressStore(store => {
      const byPlaylist = new Map<number, PlaylistProgress>();
      for (const scope of [targetScope, ...uniqueSources]) {
        const list = Array.isArray(store[scope]) ? store[scope] : [];
        for (const item of list) {
          if (!item || item.playlist_id <= 0 || item.song_id <= 0) continue;
          const previous = byPlaylist.get(item.playlist_id);
          if (!previous || (item.updated_at || 0) >= (previous.updated_at || 0)) {
            byPlaylist.set(item.playlist_id, item);
          }
        }
      }
      if (!byPlaylist.size) return false;
      store[targetScope] = [...byPlaylist.values()]
        .sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0))
        .slice(0, MAX_PLAYLIST_PROGRESS_PER_DEVICE);
      return true;
    });
  }

  private async seedProgressGroupMembers(group: ProgressGroup, members: DeviceTargetRef[]): Promise<void> {
    const source = progressGroupScope(group.id);
    for (const member of members) {
      await this.copyProgressScope(source, playlistProgressScope(member.account_id, member.device_id));
    }
  }

  private async mergeProgressGroupMembers(group: ProgressGroup): Promise<void> {
    const sourceScopes = group.members.map(member => playlistProgressScope(member.account_id, member.device_id));
    await this.mergeProgressScopes(progressGroupScope(group.id), sourceScopes);
  }

  async getProgressGroups(): Promise<ProgressGroup[]> {
    return this.load<ProgressGroup[]>(STORAGE_KEY_PROGRESS_GROUPS, []);
  }

  async saveProgressGroups(groups: ProgressGroup[]): Promise<void> {
    await this.save(STORAGE_KEY_PROGRESS_GROUPS, groups);
  }

  private stripMembersFromProgressGroups(
    groups: ProgressGroup[],
    members: DeviceTargetRef[],
    exceptGroupId?: string,
  ): ProgressGroup[] {
    const claimed = new Set(members.map(m => `${m.account_id}:${m.device_id}`));
    for (const group of groups) {
      if (exceptGroupId && group.id === exceptGroupId) continue;
      group.members = group.members.filter(member => !claimed.has(`${member.account_id}:${member.device_id}`));
    }
    return groups;
  }

  async addProgressGroup(group: ProgressGroup): Promise<void> {
    const groups = await this.getProgressGroups();
    if (groups.some(item => item.id === group.id)) throw new Error(`Progress group already exists: ${group.id}`);
    const existingGroups = groups.filter(existing => group.members.some(member =>
      existing.members.some(item => item.account_id === member.account_id && item.device_id === member.device_id)));
    for (const existing of existingGroups) {
      await this.seedProgressGroupMembers(existing, group.members.filter(member =>
        existing.members.some(item => item.account_id === member.account_id && item.device_id === member.device_id)));
    }
    this.stripMembersFromProgressGroups(groups, group.members);
    groups.push(group);
    await this.saveProgressGroups(groups);
    await this.mergeProgressGroupMembers(group);
  }

  async updateProgressGroup(groupId: string, updates: Partial<ProgressGroup>): Promise<void> {
    const groups = await this.getProgressGroups();
    const index = groups.findIndex(group => group.id === groupId);
    if (index < 0) throw new Error(`Progress group not found: ${groupId}`);
    const previous = groups[index];
    const next = { ...previous, ...updates, id: groupId, updated_at: new Date().toISOString() };
    if (updates.members) {
      const removed = previous.members.filter(member => !next.members.some(item =>
        item.account_id === member.account_id && item.device_id === member.device_id));
      await this.seedProgressGroupMembers(previous, removed);
      const existingGroups = groups.filter(group => group.id !== groupId && next.members.some(member =>
        group.members.some(item => item.account_id === member.account_id && item.device_id === member.device_id)));
      for (const existing of existingGroups) {
        await this.seedProgressGroupMembers(existing, next.members.filter(member =>
          existing.members.some(item => item.account_id === member.account_id && item.device_id === member.device_id)));
      }
      this.stripMembersFromProgressGroups(groups, next.members, groupId);
    }
    groups[index] = next;
    await this.saveProgressGroups(groups);
    await this.mergeProgressGroupMembers(next);
  }

  async removeProgressGroup(groupId: string): Promise<void> {
    const groups = await this.getProgressGroups();
    const group = groups.find(item => item.id === groupId);
    if (!group) throw new Error(`Progress group not found: ${groupId}`);
    await this.seedProgressGroupMembers(group, group.members);
    await this.saveProgressGroups(groups.filter(item => item.id !== groupId));
    await this.updatePlaylistProgressStore(store => {
      const scope = progressGroupScope(groupId);
      if (!(scope in store)) return false;
      delete store[scope];
      return true;
    });
  }

  async findProgressGroup(accountId: string, deviceId: string): Promise<ProgressGroup | null> {
    const groups = await this.getProgressGroups();
    return groups.find(group => group.members.some(member =>
      member.account_id === accountId && member.device_id === deviceId)) || null;
  }

  // ===== Webhook管理 =====

  /** 获取所有Webhook配置 */
  async getWebhooks(): Promise<WebhookConfig[]> {
    return this.load<WebhookConfig[]>(STORAGE_KEY_WEBHOOKS, []);
  }

  /** 保存所有Webhook配置 */
  async saveWebhooks(webhooks: WebhookConfig[]): Promise<void> {
    await this.save(STORAGE_KEY_WEBHOOKS, webhooks);
  }

  /** 添加Webhook */
  async addWebhook(webhook: WebhookConfig): Promise<void> {
    const webhooks = await this.getWebhooks();
    if (webhooks.some(w => w.id === webhook.id)) {
      throw new Error(`Webhook already exists: ${webhook.id}`);
    }
    webhooks.push(webhook);
    await this.saveWebhooks(webhooks);
  }

  /** 删除Webhook */
  async removeWebhook(webhookId: string): Promise<void> {
    const webhooks = await this.getWebhooks();
    const filtered = webhooks.filter(w => w.id !== webhookId);
    if (filtered.length === webhooks.length) {
      throw new Error(`Webhook not found: ${webhookId}`);
    }
    await this.saveWebhooks(filtered);
  }

  // ===== 搜索源候选注册表（其他插件经 comm 注册） =====

  /** 获取所有已注册的搜索源候选 */
  async getSearchProviders(): Promise<SearchProviderRegistration[]> {
    return this.load<SearchProviderRegistration[]>(STORAGE_KEY_SEARCH_PROVIDERS, []);
  }

  /**
   * 注册/更新一个搜索源候选（按 entryPath 幂等去重覆盖）。
   * entryPath 由调用方以宿主可信 from 传入，不接受 payload 伪造。
   */
  async upsertSearchProvider(reg: SearchProviderRegistration): Promise<void> {
    const entryPath = (reg.entryPath || '').trim();
    if (!entryPath) {
      throw new Error('search provider entryPath is required');
    }
    const normalized: SearchProviderRegistration = {
      entryPath,
      name: (reg.name || '').trim() || entryPath,
      searchPath: (reg.searchPath || '').trim() || DEFAULT_SEARCH_PATH,
      icon: typeof reg.icon === 'string' ? reg.icon.trim() : undefined,
    };
    const providers = await this.getSearchProviders();
    const idx = providers.findIndex(p => p.entryPath === entryPath);
    if (idx === -1) {
      providers.push(normalized);
    } else {
      providers[idx] = normalized;
    }
    await this.save(STORAGE_KEY_SEARCH_PROVIDERS, providers);
  }

  /** 注销一个搜索源候选（按 entryPath，不存在则静默） */
  async removeSearchProvider(entryPath: string): Promise<void> {
    const key = (entryPath || '').trim();
    if (!key) return;
    const providers = await this.getSearchProviders();
    const filtered = providers.filter(p => p.entryPath !== key);
    if (filtered.length !== providers.length) {
      await this.save(STORAGE_KEY_SEARCH_PROVIDERS, filtered);
    }
  }

  // ===== 语音口令 =====

  async migratePlayLocalSongKeyword(): Promise<void> {
    if (await this.load(STORAGE_KEY_PLAY_LOCAL_SONG_MIGRATED, false)) return;

    const commands = await this.load<VoiceCommand[]>(STORAGE_KEY_VOICE_COMMANDS, []);
    const keywords = commands.find(command => command.type === 'play_song')?.keywords;
    if (Array.isArray(keywords) && !keywords.includes(PLAY_LOCAL_SONG_KEYWORD)) {
      keywords.push(PLAY_LOCAL_SONG_KEYWORD);
      await this.saveVoiceCommands(commands);
    }
    // 后续仍可在设置中删除该口令词。
    await this.save(STORAGE_KEY_PLAY_LOCAL_SONG_MIGRATED, true);
  }

  /** 获取语音口令配置，存储为空时回退到默认口令 */
  async getVoiceCommands(): Promise<VoiceCommand[]> {
    const commands = await this.load<VoiceCommand[]>(STORAGE_KEY_VOICE_COMMANDS, []);
    if (commands.length === 0) {
      return getDefaultVoiceCommands();
    }
    // 老用户升级后补齐新增的默认口令（如 play_index、sleep_timer 系列），
    // 用 type+param 组合去重：set_play_mode 一个 type 对应多个默认条目（random/single/…），
    // 必须按 param 区分才不会把兄弟条目一起判为"已存在"。仅在读取时合并，不写回存储，
    // 用户下次在设置页保存时才落盘。
    const defaults = getDefaultVoiceCommands();
    const seen = new Set(commands.map(c => `${c.type}::${c.param ?? ''}`));
    const missing = defaults.filter(d => !seen.has(`${d.type}::${d.param ?? ''}`));
    return missing.length > 0 ? [...commands, ...missing] : commands;
  }

  async migrateRandomPlaybackKeywords(): Promise<void> {
    if (await this.load(STORAGE_KEY_RANDOM_PLAYBACK_MIGRATED, false)) return;
    const commands = await this.load<VoiceCommand[]>(STORAGE_KEY_VOICE_COMMANDS, []);
    const random = commands.find(command => command.type === 'set_play_mode' && command.param === 'random');
    if (Array.isArray(random?.keywords) && random.keywords.length === 2 &&
        random.keywords.includes('随机播放') && random.keywords.includes('随机模式')) {
      random.keywords.push('随机播放歌曲', '随机播放音乐');
      await this.saveVoiceCommands(commands);
    }
    await this.save(STORAGE_KEY_RANDOM_PLAYBACK_MIGRATED, true);
  }

  /** 保存语音口令配置 */
  async saveVoiceCommands(commands: VoiceCommand[]): Promise<void> {
    await this.save(STORAGE_KEY_VOICE_COMMANDS, commands);
  }

  /** 获取自定义语音口令（一句口令触发一串动作） */
  async getCustomVoiceCommands(): Promise<VoiceCommand[]> {
    return this.load<VoiceCommand[]>(STORAGE_KEY_CUSTOM_VOICE_COMMANDS, []);
  }

  /** 保存自定义语音口令（整表覆盖；与内置 voice_commands 互不影响） */
  async saveCustomVoiceCommands(commands: VoiceCommand[]): Promise<void> {
    await this.save(STORAGE_KEY_CUSTOM_VOICE_COMMANDS, commands);
  }

  // ===== AI 配置 =====

  /** 获取 AI 配置 */
  async getAIConfig(): Promise<AIConfig> {
    return this.load<AIConfig>(STORAGE_KEY_AI_CONFIG, defaultAIConfig());
  }

  /** 保存 AI 配置 */
  async saveAIConfig(config: AIConfig): Promise<void> {
    await this.save(STORAGE_KEY_AI_CONFIG, config);
  }

  // ===== 定时任务 =====

  /** 获取所有定时任务 */
  async getScheduledTasks(): Promise<ScheduledTask[]> {
    return this.load<ScheduledTask[]>(STORAGE_KEY_SCHEDULED_TASKS, []);
  }

  /** 保存所有定时任务 */
  async saveScheduledTasks(tasks: ScheduledTask[]): Promise<void> {
    await this.save(STORAGE_KEY_SCHEDULED_TASKS, tasks);
  }

  /** 添加定时任务 */
  async addScheduledTask(task: ScheduledTask): Promise<void> {
    const tasks = await this.getScheduledTasks();
    if (tasks.some(t => t.id === task.id)) {
      throw new Error(`Scheduled task already exists: ${task.id}`);
    }
    tasks.push(task);
    await this.saveScheduledTasks(tasks);
  }

  /** 更新定时任务（按ID匹配并合并字段） */
  async updateScheduledTask(taskId: string, updates: Partial<ScheduledTask>): Promise<void> {
    const tasks = await this.getScheduledTasks();
    const idx = tasks.findIndex(t => t.id === taskId);
    if (idx === -1) {
      throw new Error(`Scheduled task not found: ${taskId}`);
    }
    tasks[idx] = { ...tasks[idx], ...updates, updated_at: new Date().toISOString() };
    await this.saveScheduledTasks(tasks);
  }

  /** 删除定时任务 */
  async removeScheduledTask(taskId: string): Promise<void> {
    const tasks = await this.getScheduledTasks();
    const filtered = tasks.filter(t => t.id !== taskId);
    if (filtered.length === tasks.length) {
      throw new Error(`Scheduled task not found: ${taskId}`);
    }
    await this.saveScheduledTasks(filtered);
  }

  // ===== 执行日志 =====

  /** 获取所有执行日志 */
  async getScheduleLogs(): Promise<TaskLog[]> {
    return this.load<TaskLog[]>(STORAGE_KEY_SCHEDULE_LOGS, []);
  }

  /** 添加执行日志（环形缓冲，最多200条，超出删除最旧的） */
  async addScheduleLog(log: TaskLog): Promise<void> {
    const logs = await this.getScheduleLogs();
    logs.push(log);
    // 超过上限时移除最旧的条目
    while (logs.length > MAX_SCHEDULE_LOGS) {
      logs.shift();
    }
    await this.save(STORAGE_KEY_SCHEDULE_LOGS, logs);
  }

  // ===== 设备分组 =====

  /** 获取所有设备分组 */
  async getDeviceGroups(): Promise<DeviceGroup[]> {
    return this.load<DeviceGroup[]>(STORAGE_KEY_DEVICE_GROUPS, []);
  }

  /** 保存所有设备分组 */
  async saveDeviceGroups(groups: DeviceGroup[]): Promise<void> {
    await this.save(STORAGE_KEY_DEVICE_GROUPS, groups);
  }

  /**
   * 从一批组里剔除指定成员（保证一个设备只属于一个组）。
   * 返回剔除后的新数组（不修改入参元素引用外的结构）。
   */
  private stripMembersFromGroups(
    groups: DeviceGroup[],
    members: DeviceTargetRef[],
    exceptGroupId?: string,
  ): DeviceGroup[] {
    const claimed = new Set(members.map(m => `${m.account_id}:${m.device_id}`));
    for (const g of groups) {
      if (exceptGroupId && g.id === exceptGroupId) continue;
      g.members = g.members.filter(m => !claimed.has(`${m.account_id}:${m.device_id}`));
    }
    return groups;
  }

  /** 添加设备分组（成员互斥：从其它组剔除本组成员） */
  async addDeviceGroup(group: DeviceGroup): Promise<void> {
    const groups = await this.getDeviceGroups();
    if (groups.some(g => g.id === group.id)) {
      throw new Error(`Device group already exists: ${group.id}`);
    }
    this.stripMembersFromGroups(groups, group.members);
    groups.push(group);
    await this.saveDeviceGroups(groups);
  }

  /** 更新设备分组（按ID匹配并合并字段；改动成员时同样保证互斥） */
  async updateDeviceGroup(groupId: string, updates: Partial<DeviceGroup>): Promise<void> {
    const groups = await this.getDeviceGroups();
    const idx = groups.findIndex(g => g.id === groupId);
    if (idx === -1) {
      throw new Error(`Device group not found: ${groupId}`);
    }
    groups[idx] = { ...groups[idx], ...updates, id: groupId, updated_at: new Date().toISOString() };
    if (updates.members) {
      this.stripMembersFromGroups(groups, groups[idx].members, groupId);
    }
    await this.saveDeviceGroups(groups);
  }

  /** 删除设备分组 */
  async removeDeviceGroup(groupId: string): Promise<void> {
    const groups = await this.getDeviceGroups();
    const filtered = groups.filter(g => g.id !== groupId);
    if (filtered.length === groups.length) {
      throw new Error(`Device group not found: ${groupId}`);
    }
    await this.saveDeviceGroups(filtered);
  }

  /** 查找包含指定设备的分组（单组语义，取第一个命中；无则返回 null） */
  async findDeviceGroup(accountId: string, deviceId: string): Promise<DeviceGroup | null> {
    const groups = await this.getDeviceGroups();
    return groups.find(g =>
      g.members.some(m => m.account_id === accountId && m.device_id === deviceId),
    ) || null;
  }
}
