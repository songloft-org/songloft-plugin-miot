import { guardedDevices, guardedPlayers } from './guards';
import { VoiceResumeCoordinator } from '../playback/voice_resume';
import { SleepTimerService } from '../playback/sleep_timer';
// MIoT 智能音箱插件 - 语音口令引擎
// 翻译自 Go 源码: plugins/songloft-plugin-xiaomi/voicecmd/engine.go
// 匹配用户语音指令并执行对应动作（播放歌单/歌曲、切歌、停止、音量、播放模式）

/// <reference types="@songloft/plugin-sdk" />

import { ConfigManager } from '../config/manager';
import { AccountManager } from '../account/manager';
import { MinaService } from '../service/service';
import { PlaylistManagerMap, resolvePlaylistResumeStart } from '../player/manager';
import { normalizeSongMatchThreshold, songMatchScore, artistTitleQueries, matchesArtistCredit, sameSongTitle, VOICE_SEARCH_BUDGET_MS } from '../indexing/song_match';
import { IndexingManager } from '../indexing/manager';
import { GroupCoordinator } from '../group/coordinator';
import { URLBuilder } from '../player/url_builder';
import { AIAnalyzer } from '../voicecmd/ai_analyzer';
import { hasNonMusicTimerSuffix, hasTimerDelay, shouldIgnoreTimerRequest } from '../voicecmd/timer_intent';
import { sanitizeStoredCustomVoiceCommands } from '../voicecmd/custom';
import { OnlineSearcher } from '../voicecmd/online_searcher';
import { updateDeviceStatusCache } from '../handlers/playlist';
import { callHostAPI, getHostAPIBaseUrl } from '../utils/http';
import { findFavoritesPlaylist } from '../utils/favorites';
import { MemoryService } from '../memory';
import { parseTimeDuration, parseSongsCount, parseSongIndex, detectSleepTimerMode, formatRemaining, parseCustomSleepTimer } from '../sleep_timer';
import type { PlaylistManager } from '../player/manager';
import type { HTTPStream } from '@songloft/plugin-sdk';
import type { SongLocation } from '../indexing/manager';
import type { MemoryRecord } from '../memory';
import type { OnlineSearchResult, SearchHint } from '../voicecmd/online_searcher';
import type { ConversationMessage, VoiceCommand, PlayMode, AIAnalysisResult, SearchPriority } from '../types';
import { getDefaultVoiceCommands, isIntercomCommandType, PLAY_LOCAL_SONG_KEYWORD } from '../voicecmd/defaults';
import { conversationQuery, traceConversation } from '../conversation/query';
export { getDefaultVoiceCommands } from '../voicecmd/defaults';

// ===== 类型定义 =====

/** 口令匹配结果 */
interface MatchResult {
  command: VoiceCommand;
  keyword: string;
  argument: string;
}

function isLocalSongCommand(result: MatchResult | null): boolean {
  return result?.command.type === 'play_song' && result.keyword === PLAY_LOCAL_SONG_KEYWORD;
}

interface MessageOptions {
  deferResume?: boolean;
  current?: () => boolean;
  /** 聊天会接手未匹配消息时，由聊天链路反馈失败。 */
  suppressAnalysisFailureHint?: () => boolean;
}

interface CommandContext {
  current?: () => boolean;
  nativeReply?: string;
  query?: string;
}

interface SongSearchContext {
  query: string;
  current: () => boolean;
  scope: string;
  artistIntent?: string;
}

function explicitArtistQuery(argument: string): string | undefined {
  return argument.trim().replace(/[。！？.!?，,]+$/u, '')
    .match(/^(.+?)\s*的\s*(?:所有歌|全部歌|歌曲|歌儿|歌|音乐|曲子|曲)$/u)?.[1].trim();
}

const THEME_QUERY = /主题曲|主题歌|片头曲|片尾曲|插曲|原声|配乐|推广曲|主题音乐|\bost\b/iu;

/**
 * 独立歌曲候选：不在任何歌单里的歌，通过宿主取得完整歌曲字段。
 * type 决定电台转码是否生效、duration 决定能否注册自动切歌定时器，两者都不能丢
 * （songloft-org/songloft-plugin-miot#62）。
 */
interface StandaloneSongCandidate {
  id: number;
  url: string;
  title: string;
  artist: string;
  album?: string;
  type?: string;
  duration?: number;
}

interface PlayedSong {
  songName: string;
  artist: string;
  songId?: number;
  playlistId?: number;
  playlistName?: string;
  songIndex?: number;
  artistIntent?: true;
}

type SongSearchCandidate = { matchScore?: number; searchTerm?: string } & (
  | { source: 'local_index'; loc: SongLocation }
  | { source: 'remote_song'; song: StandaloneSongCandidate }
  | { source: 'external_search'; song: OnlineSearchResult });

/**
 * 并行搜歌竞速里的一个待 settle 任务。
 * slot 是任务在原数组里的下标：settle 后按 slot 精确剔除，保证同一个候选不会被试第二次。
 */
type PendingCandidateTask = {
  slot: number;
  promise: Promise<{ slot: number; candidate: SongSearchCandidate | null }>;
};

/**
 * 竞速一轮的产出：胜出候选 + **尚未 settle 的其余任务**。
 * rest 交回调用方，是为了让 parallel 模式在「胜出候选播不出来」时接着试别的源
 * （见 executePlaySongParallel 的注释）。
 */
type SongCandidateRaceResult = {
  candidate: SongSearchCandidate;
  rest: PendingCandidateTask[];
};

/** 口令测试结果（供设置页「口令测试」展示） */
export interface CommandTestResult {
  /** 是否匹配到口令 */
  matched: boolean;
  /** 匹配来源：ai 分析 / 规则匹配 / 未匹配 */
  source: 'ai' | 'rule' | 'none';
  /** AI 分析结果（AI 启用时带回，无论是否采用） */
  ai?: { action: string; confidence: string; params: any } | null;
  /** 命令类型（play_song/play_playlist/...） */
  commandType?: string;
  /** 命中的关键词（规则匹配时） */
  keyword?: string;
  /** 口令后提取出的搜索参数 */
  argument?: string;
  /** 搜索预览：将命中的歌曲/歌单 */
  search?: { kind: 'song' | 'playlist'; found: boolean; detail: string } | null;
  /** 是否已实际执行（投放到设备） */
  executed: boolean;
  /** 附加说明 */
  note?: string;
}

/** 口令类型优先级（数字越小优先级越高） */
const COMMAND_PRIORITY: Record<string, number> = {
  // 自定义口令优先于内置口令：同长度同位置时由用户配置胜出。
  'custom': 0,
  'play_artist': 1,
  'play_song': 1,
  'play_playlist': 2,
  'play_index': 2,
  'set_play_mode': 3,
  'set_search_priority': 3,
  'set_volume': 4,
  'favorite': 5,
  'next': 6,
  'previous': 7,
  'sleep_timer': 7,
  'cancel_sleep_timer': 7,
  'query_sleep_timer': 7,
  'resume': 8,
  'stop': 8,
};

/** 跳字模糊匹配：关键词中间最多允许插入的字符数 */
const FUZZY_MAX_GAP = 4;

/** 跳字模糊匹配：关键词最小 rune 长度（2 字以内控制词如"停止/切歌"不参与，避免误触发） */
const FUZZY_MIN_KEYWORD_LEN = 3;

/** 语音请求到达时给后台索引刷新的短等待窗口。 */
const INDEX_READY_WAIT_MS = 5000;

/** 外部直链探测的等待上限（ms）。 */
const URL_HEALTH_CHECK_TIMEOUT_MS = 4000;

// resume 必须进入真实语音消息的固定控制匹配，否则停止后的「继续播放」无法恢复自动切歌（songloft-org/songloft#490）。
const FIXED_CONTROL_COMMAND_TYPES = new Set(['custom', 'set_play_mode', 'set_search_priority', 'set_volume', 'favorite', 'next', 'previous', 'resume', 'stop', 'sleep_timer', 'cancel_sleep_timer', 'query_sleep_timer', 'play_index']);
const SEARCH_COMMAND_TYPES = new Set(['play_song', 'play_playlist', 'play_artist']);
const SEARCH_PRIORITY_LABELS: Record<SearchPriority, string> = {
  local_first: '本地优先',
  external_first: '外部源优先',
  parallel: '并行搜索',
};
const BUILTIN_STOP_KEYWORDS = ['暂停播放', '停止播放', '暂停音乐', '停一下', 'pause', 'stop', '暂停'];

/** 只为有明确音乐请求线索的分析失败播报提示；未识别的普通请求仍交给小爱。 */
function hasMusicRequestCue(query: string): boolean {
  return /播放|点播|(?:听|播|放|来)[^，。！？!?]*(?:音乐|歌曲|歌单|专辑)|(?:来|放|播|听)(?:一|两|几|[0-9]+)首/.test(query);
}

/**
 * 有界跳字子序列匹配：在 query 的 rune 数组中按序查找关键词，允许中间插入有限字符。
 *
 * 对每个 `=== kwRunes[0]` 的位置作锚点各自贪心向后匹配（避免"最左锚点"漏掉更紧凑的匹配），
 * 命中后 inserted = (lastIdx - firstIdx + 1) - kwLen，仅当 inserted <= maxGap 视为候选，
 * 取 inserted 最小者返回。用于口令精确匹配零命中时的兜底（如"我想听" ⊇ "我今天想听"）。
 *
 * @returns 最佳候选的 { lastIdx, inserted }，无候选返回 null
 */
function fuzzySubseqMatch(qRunes: string[], kwRunes: string[], maxGap: number): { lastIdx: number; inserted: number } | null {
  const kwLen = kwRunes.length;
  if (kwLen < FUZZY_MIN_KEYWORD_LEN) return null;
  if (qRunes.length < kwLen) return null;

  let best: { lastIdx: number; inserted: number } | null = null;

  for (let start = 0; start <= qRunes.length - kwLen; start++) {
    if (qRunes[start] !== kwRunes[0]) continue;

    // 从 start 起贪心按序匹配关键词其余字符
    let ki = 1;
    let qi = start + 1;
    while (qi < qRunes.length && ki < kwLen) {
      if (qRunes[qi] === kwRunes[ki]) ki++;
      qi++;
    }
    if (ki < kwLen) continue; // 关键词未完整命中

    const lastIdx = qi - 1;
    const inserted = (lastIdx - start + 1) - kwLen;
    if (inserted > maxGap) continue;

    if (best === null || inserted < best.inserted) {
      best = { lastIdx, inserted };
    }
  }

  return best;
}

// ===== 默认口令配置 =====

/**
 * 获取默认语音口令配置（12 条）
 * 翻译自 Go 源码: plugins/songloft-plugin-xiaomi/config/manager.go GetDefaultVoiceCommands()
 */
// ===== MusicCommandService =====

/**
 * MusicCommandService - 语音口令引擎
 * 接收对话消息，匹配已配置的口令关键词，执行对应动作
 */
export class MusicCommandService {
  private configManager: ConfigManager;
  private accountManager: AccountManager;
  private minaService: MinaService;
  private playlistManagerMap: PlaylistManagerMap;
  private indexingManager: IndexingManager;
  private aiAnalyzer: AIAnalyzer;
  private onlineSearcher: OnlineSearcher;
  private memoryService: MemoryService;
  private groupCoordinator?: GroupCoordinator;
  private memoryInitialized: boolean = false;
  private enabled: boolean = false;
  private sleepTimerService?: SleepTimerService;

  constructor(
    configManager: ConfigManager,
    accountManager: AccountManager,
    minaService: MinaService,
    playlistManagerMap: PlaylistManagerMap,
    indexingManager: IndexingManager,
    aiAnalyzer?: AIAnalyzer,
    memoryService?: MemoryService,
    groupCoordinator?: GroupCoordinator,
  ) {
    this.configManager = configManager;
    this.accountManager = accountManager;
    this.minaService = minaService;
    this.playlistManagerMap = playlistManagerMap;
    this.indexingManager = indexingManager;
    this.aiAnalyzer = aiAnalyzer || new AIAnalyzer(() => configManager.getVoiceCommands());
    this.groupCoordinator = groupCoordinator;
    this.onlineSearcher = new OnlineSearcher(configManager, groupCoordinator);
    this.memoryService = memoryService || new MemoryService();
  }

  // ===== 公开方法 =====

  /** 启用/禁用语音口令引擎 */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.cancelPendingResume();
    songloft.log.info(`[MusicCommandService] ${enabled ? 'Enabled' : 'Disabled'}`);
  }

  /** 是否已启用 */
  isEnabled(): boolean {
    return this.enabled;
  }

  private getSleepTimers(): SleepTimerService { return this.sleepTimerService ||= new SleepTimerService(this.playlistManagerMap, this.minaService); }
  getSleepTimerState(accountId: string, deviceId: string): { active: boolean; mode: string; remaining: number; total: number } { return this.getSleepTimers().get(accountId, deviceId); }
  cancelSleepTimer(accountId: string, deviceId: string): boolean { return this.getSleepTimers().cancel(accountId, deviceId); }
  setSleepTimer(accountId: string, deviceId: string, mode: 'time' | 'songs', value: number): ReturnType<SleepTimerService['get']> { return this.getSleepTimers().set(accountId, deviceId, mode, value); }
  close(): void { this.cancelPendingResume(); this.sleepTimerService?.close(); }

  /**
   * 处理新对话消息（由 ConversationMonitor 回调触发）
   * @param msg - 对话消息
   */
  private traceSearch?: (detail: string) => void;
  private isVoiceRequestCurrent?: () => boolean;

  async handleMessage(msg: ConversationMessage, options: MessageOptions = {}): Promise<boolean> {
    if (options.current) {
      this.getVoiceResume(); this.getSleepTimers();
      const request: MusicCommandService = Object.create(this);
      request.isVoiceRequestCurrent = options.current;
      request.traceSearch = detail => { if (options.current?.() !== false) traceConversation(msg, detail); };
      request.playlistManagerMap = guardedPlayers(this.playlistManagerMap, options.current);
      request.minaService = guardedDevices(this.minaService, options.current);
      if (this.groupCoordinator) request.groupCoordinator = new GroupCoordinator(request.playlistManagerMap, request.minaService, this.configManager);
      request.onlineSearcher = new OnlineSearcher(this.configManager, request.groupCoordinator);
      return request.processMessage(msg, options);
    }
    return this.processMessage(msg, options);
  }

  private async processMessage(msg: ConversationMessage, options: MessageOptions): Promise<boolean> {
    // 从 AskMessage 中提取 query
    const query = this.extractQuery(msg);
    if (!query || query.trim() === '') {
      return false;
    }

    // 整点续播独立于语音口令开关；新对话仍须立即作废旧任务。
    this.playlistManagerMap.cancelHourlyResumes(msg.device_id);
    if (!this.enabled || options.current?.() === false) return false;

    // 不能等账号查询、规则匹配或 AI 请求结束后才取消语音恢复。
    this.cancelPendingResume(msg.account_id, msg.device_id);

    // 找到设备对应的 accountId
    const accountId = msg.account_id || await this.findAccountForDevice(msg.device_id);
    if (!accountId) {
      songloft.log.warn(`[MusicCommandService] No account found for device: ${msg.device_id}`);
      return false;
    }

    // 控制与搜索命令共同匹配，避免控制词截走歌名/歌单名；胜出的控制仍先于 memory 和 AI 执行。
    songloft.log.info(`[MusicCommandService] [Rule] Matching query="${query}"`);
    const ruleResult = await this.matchRuleCommand(query);
    if (options.current?.() === false) return false;
    const fixedResult = ruleResult && FIXED_CONTROL_COMMAND_TYPES.has(ruleResult.command.type) ? ruleResult : null;
    if (fixedResult) {
      traceConversation(msg, `固定规则：${fixedResult.command.type} / ${fixedResult.keyword}`);
      songloft.log.info(`[MusicCommandService] [Rule] → Matched fixed control: type=${fixedResult.command.type} keyword="${fixedResult.keyword}" argument="${fixedResult.argument}"`);
      if (options.current?.() === false) return false;
      await this.executeCommand(fixedResult, accountId, msg.device_id, query, { current: options.current, nativeReply: msg.message.response.answer[0]?.content });
      return true;
    }

    let memoryEnabled = false;
    const songArgument = ruleResult?.command.type === 'play_song' ? ruleResult.argument : undefined;
    if (!isLocalSongCommand(ruleResult) && ruleResult?.command.type !== 'play_artist') {
      try {
        const pluginConfig = await this.configManager.getConfig();
        memoryEnabled = pluginConfig.voice_memory_enabled;
        await this.memoryService.setMaxRecords(pluginConfig.voice_memory_max_records);
        if (options.current?.() === false) return false;
        if (memoryEnabled) {
          const memoryHandled = await this.tryHandleMemory(query, accountId, msg.device_id, songArgument);
          if (memoryHandled) {
            traceConversation(msg, "命中点歌记忆");
            return true;
          }
        } else if (!memoryEnabled) {
          songloft.log.info('[VoiceMemoryV2] miss reason="disabled"');
        }
      } catch (error) {
        memoryEnabled = false;
        songloft.log.warn('[VoiceMemoryV2] error fallback stage="config_or_memory" error="' + String(error) + '"');
      }
    }

    // 歌曲/歌单规则匹配
    songloft.log.info(`[MusicCommandService] [Rule] Matching search query="${query}"`);
    const result = ruleResult && SEARCH_COMMAND_TYPES.has(ruleResult.command.type) ? ruleResult : null;
    if (result) {
      traceConversation(msg, `点歌规则：${result.keyword}；参数：${result.argument}`);
      songloft.log.info(`[MusicCommandService] [Rule] → Matched search: type=${result.command.type} keyword="${result.keyword}" argument="${result.argument}"`);

      // 执行口令
      if (options.current?.() === false) return false;
      const playedSong = await this.executeCommand(result, accountId, msg.device_id, query, options);
      if (memoryEnabled && options.current?.() !== false && result.command.type === 'play_song' && playedSong) {
        this.queueMemorySuccess(query, playedSong);
      }
      return true;
    }

    songloft.log.info(`[MusicCommandService] [Rule] No search match found`);

    // AI 兜底（如果启用）
    const aiConfig = await this.configManager.getAIConfig();
    if (aiConfig.enabled) {
      songloft.log.info(`[MusicCommandService] [AI] Analyzing query="${query}"`);
      const aiResult = await this.aiAnalyzer.analyze(query, aiConfig, options.current, JSON.stringify([accountId, msg.device_id]));
      if (options.current?.() === false) return false;
      if (aiResult) {
        traceConversation(msg, `AI 分析：${aiResult.action}（${aiResult.confidence}）；参数：${JSON.stringify(aiResult.params)}`);
        songloft.log.info(`[MusicCommandService] [AI] Done: action=${aiResult.action} confidence=${aiResult.confidence} params=${JSON.stringify(aiResult.params)}`);
        if (aiResult.confidence !== 'low' && aiResult.action !== 'unknown') {
          songloft.log.info(`[MusicCommandService] [AI] → Executing fallback (high confidence, action=${aiResult.action})`);
          const playedSong = await this.executeAIResult(aiResult, accountId, msg.device_id, { current: options.current, query, nativeReply: msg.message.response.answer[0]?.content });
          if (memoryEnabled && options.current?.() !== false && aiResult.action === 'play_song' && playedSong) {
            this.queueMemorySuccess(query, playedSong);
          }
          return true;
        }
        songloft.log.info(`[MusicCommandService] [AI] → No fallback execution (action=${aiResult.action}, confidence=${aiResult.confidence})`);
      } else {
        songloft.log.info(`[MusicCommandService] [AI] → No fallback execution (analyze returned null)`);
        if (aiConfig.api_url && aiConfig.api_key && hasMusicRequestCue(query) && !options.suppressAnalysisFailureHint?.()) {
          try {
            await this.minaService.textToSpeech(accountId, msg.device_id, '暂时没能识别这条指令，请再说一次', options.current);
          } catch (error) {
            songloft.log.warn(`[MusicCommandService] AI failure hint failed: ${String(error)}`);
          }
          if (options.current?.() === false) return false;
        }
      }
    }

    // 任何语音交互都会唤醒音箱并打断 URL 播放。
    // 立即挂起定时器（防止 AI 响应期间触发切歌），等小爱说完后重新推送歌曲 URL。
    if (options.deferResume) return false;
    const pm = this.playlistManagerMap.get(accountId, msg.device_id);
    if (pm && pm.isPlaying()) {
      pm.suspendForVoiceInteraction();
      songloft.log.info('[MusicCommandService] Unmatched command while playing, scheduling smart resume');
      this.scheduleSmartResume(pm, accountId, msg.device_id);
    }
    return false;
  }

  async fixedControlType(query: string, includeDisabled = false): Promise<string | undefined> {
    if (!this.enabled && !includeDisabled) return undefined;
    const result = await this.matchRuleCommand(query);
    return result && FIXED_CONTROL_COMMAND_TYPES.has(result.command.type) ? result.command.type : undefined;
  }
  async syncVolumeOnly(accountId: string, deviceId: string): Promise<void> {
    await this.minaService.syncVolumeFromDevice(accountId, deviceId);
  }

  async hasFixedControl(query: string): Promise<boolean> {
    if (!this.enabled) return false;
    const result = await this.matchRuleCommand(query);
    return !!result && FIXED_CONTROL_COMMAND_TYPES.has(result.command.type);
  }

  resumeUnmatched(accountId: string, deviceId: string): void {
    const manager = this.playlistManagerMap.get(accountId, deviceId);
    if (this.enabled && manager?.isPlaying()) { manager.suspendForVoiceInteraction(); this.scheduleSmartResume(manager, accountId, deviceId); }
  }

  private async ensureMemoryInitialized(): Promise<void> {
    if (this.memoryInitialized) return;
    if (this.memoryService.isInitialized()) {
      this.memoryInitialized = true;
      return;
    }
    await this.memoryService.init();
    this.memoryInitialized = this.memoryService.isInitialized();
  }

  private async tryHandleMemory(query: string, accountId: string, deviceId: string, songArgument?: string): Promise<boolean> {
    try {
      await this.ensureMemoryInitialized();
      if (!this.memoryInitialized) {
        songloft.log.info(`[VoiceMemoryV2] miss query="${query}" reason="memory_not_initialized"`);
        return false;
      }

      let record = this.memoryService.findByQuery(query);
      if (songArgument && this.localArtistIntent(songArgument) && !record?.manualAlias) return false;
      let matchMode: 'exact' | 'entity_hit' = 'exact';
      let canonicalKey: string | undefined;
      let score: number | undefined;
      let reason = 'v1_normalized_query';

      if (record) {
        songloft.log.info(`[VoiceMemoryV2] exact_hit query="${query}" id="${record.id}"`);
      } else {
        const resolved = this.memoryService.resolveEntity(query);
        if (resolved.status === 'ambiguous') {
          songloft.log.info(`[VoiceMemoryV2] ambiguous query="${query}" candidates=${resolved.candidateCount ?? 0} reason="${resolved.reason || 'ambiguous'}"`);
          void this.memoryService.recordAmbiguity(query, resolved).catch(error => {
            songloft.log.warn('[VoiceMemoryV3] error fallback stage="record_ambiguous" error="' + String(error) + '"');
          });
          return false;
        }
        if (resolved.status !== 'entity_hit' || !resolved.record) {
          songloft.log.info(`[VoiceMemoryV2] miss query="${query}" reason="${resolved.reason || 'no_candidate'}" score=${(resolved.score ?? 0).toFixed(2)}`);
          return false;
        }
        record = resolved.record;
        matchMode = 'entity_hit';
        canonicalKey = resolved.canonicalKey;
        score = resolved.score;
        reason = resolved.reason || 'entity_match';
      }

      if (record.type !== 'play_song') {
        songloft.log.info(`[VoiceMemoryV2] miss query="${query}" reason="unsupported_type_${record.type}"`);
        return false;
      }

      // 旧记忆可能把“歌手的歌名”绑定到另一首歌。只在曲库确认前缀是歌手时拆分。
      if (songArgument && !record.manualAlias) {
        const requested = this.localArtistTitle(songArgument);
        if (requested && (!sameSongTitle(requested.title, record.songName || '') ||
            !matchesArtistCredit(requested.artist, record.artist || ''))) return false;
      }

      const playedSong = await this.executeMemorySong(record, query, accountId, deviceId);
      if (!playedSong) {
        void this.memoryService.recordFailure(query, record.id).catch(error => {
          songloft.log.warn('[VoiceMemoryV2] error fallback stage="record_failure" error="' + String(error) + '"');
        });
        songloft.log.warn(`[VoiceMemoryV2] fallback query="${query}" reason="play_failed" id="${record.id}"`);
        return false;
      }

      if (matchMode === 'entity_hit') {
        songloft.log.info(`[VoiceMemoryV2] entity_hit query="${query}" song="${playedSong.songName}" artist="${playedSong.artist}" score=${(score ?? 0).toFixed(2)} reason="${reason}" canonicalKey="${canonicalKey || ''}"`);
        this.queueMemorySuccess(query, playedSong, record.id, reason);
      } else {
        if (record.recordVersion !== 2 || !record.canonicalKey) {
          this.queueMemorySuccess(query, playedSong, record.id, 'v1_exact');
        } else {
          this.memoryService.queueHit(record.id, 'v1_exact');
        }
      }
      return true;
    } catch (error) {
      songloft.log.warn('[VoiceMemoryV2] error fallback stage="play" error="' + String(error) + '"');
      return false;
    }
  }

  private async executeMemorySong(record: MemoryRecord, query: string, accountId: string, deviceId: string): Promise<PlayedSong | null> {
    const songName = record.songName || query;
    const searchTerm = record.artist ? `${songName} ${record.artist}` : songName;

    if (typeof record.playlistId === 'number' && typeof record.songIndex === 'number') {
      const pm = await this.prepareMemoryPlayback(accountId, deviceId);
      const loc: SongLocation = {
        songId: record.songId,
        playlistId: record.playlistId,
        playlistName: record.playlistName || 'memory',
        songIndex: record.songIndex,
        songTitle: songName,
        artist: record.artist || '',
      };
      const playedLoc = await this.playIndexedSong(loc, pm, searchTerm, songName);
      return playedLoc ? this.playedSongFromLocation(playedLoc) : null;
    }

    if (typeof record.songId === 'number') {
      try {
        const song = await songloft.songs.getById(record.songId);
        if (!song || !song.url) {
          songloft.log.warn(`[VoiceMemory] error fallback: songId not playable id=${record.songId}`);
          return null;
        }
        const pm = await this.prepareMemoryPlayback(accountId, deviceId);
        // 展开完整 song 后再覆盖标题/歌手：type / duration 要留着，否则电台转码判定与
        // 自动切歌定时器都会失效（songloft-org/songloft-plugin-miot#62）。
        const standalone = {
          ...(song as any),
          id: song.id,
          url: song.url,
          title: song.title || songName,
          artist: song.artist || record.artist || '',
        };
        const played = await this.playStandaloneSong(standalone, pm);
        return played ? {
          songId: standalone.id,
          songName: standalone.title,
          artist: standalone.artist,
        } : null;
      } catch (error) {
        songloft.log.warn('[VoiceMemory] error fallback: get song by id failed: ' + String(error));
        return null;
      }
    }

    if (record.songName) {
      const playedSong = await this.executePlaySong(record.songName, accountId, deviceId, record.artist);
      return playedSong;
    }

    songloft.log.warn(`[VoiceMemory] error fallback: record has no playable id id=${record.id}`);
    return null;
  }

  private queueMemorySuccess(query: string, song: PlayedSong, matchedRecordId?: string, memoryHitReason?: string): void {
    if (song.artistIntent) return;
    songloft.log.info(`[VoiceMemoryV2] lazy_migrate queued query="${query}" song="${song.songName}"`);
    void this.memoryService.recordSuccess({
      query,
      type: 'play_song',
      songId: song.songId,
      songName: song.songName,
      artist: song.artist,
      playlistId: song.playlistId,
      playlistName: song.playlistName,
      songIndex: song.songIndex,
      matchedRecordId,
      memoryHitReason,
    }).then(saved => {
      if (saved) {
        songloft.log.info(`[VoiceMemoryV2] lazy_migrate done query="${query}"`);
      } else {
        songloft.log.warn(`[VoiceMemoryV2] lazy_migrate failed query="${query}" reason="save_returned_false"`);
      }
    }).catch(error => {
      songloft.log.warn(`[VoiceMemoryV2] error fallback stage="record_success" error="${String(error)}"`);
    });
  }

  private async prepareMemoryPlayback(accountId: string, deviceId: string): Promise<PlaylistManager> {
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);
    this.cancelPendingResume(accountId, deviceId);
    pm.prepareForNewPlayback();

    try {
      await this.minaService.stopPlay(accountId, deviceId);
    } catch (e) {
      songloft.log.warn('[VoiceMemory] error fallback: failed to interrupt broadcast: ' + String(e));
    }

    return pm;
  }

  /**
   * 测试口令：模拟收到一条语音指令，走现有 AI/规则诊断 + 执行逻辑，
   * 并返回诊断信息（匹配到的口令、搜索到的歌曲/歌单、是否执行）供设置页展示。
   * 与 handleMessage 不同：不经过 memory 和固定命令优先分支，且 query 直接给定、忽略引擎启停状态。
   *
   * @param query - 模拟的用户语音文本
   * @param deviceId - 目标设备（实际投放到该设备）
   * @param accountId - 可选，缺省时按 deviceId 反查
   */
  async testCommand(query: string, deviceId: string, accountId?: string): Promise<CommandTestResult> {
    const testStart = Date.now();
    const q = (query || '').trim();
    songloft.log.info(`[MusicCommandService] [Test] start query="${q}" deviceId=${deviceId}`);
    if (!q) {
      return { matched: false, source: 'none', executed: false, note: '查询为空' };
    }

    let acc = accountId;
    if (!acc) {
      acc = (await this.findAccountForDevice(deviceId)) || undefined;
    }
    if (!acc || !deviceId) {
      return { matched: false, source: 'none', executed: false, note: '未找到设备对应的账号，请先选择有效设备' };
    }

    const rule = await this.matchRuleCommand(q);
    if (rule && (rule.command.type === 'custom' || rule.command.type === 'set_search_priority' ||
        (rule.command.type === 'set_play_mode' && rule.command.param === 'random') || isLocalSongCommand(rule))) {
      return this.testRule(rule, q, acc, deviceId);
    }

    // 其他诊断继续展示 AI 分析与规则兜底。
    const aiConfig = await this.configManager.getAIConfig();
    if (aiConfig.enabled) {
      const aiStart = Date.now();
      const aiResult = await this.aiAnalyzer.analyze(q, aiConfig);
      songloft.log.info(`[MusicCommandService] [Test] AI analyze done in ${Date.now() - aiStart}ms → ${aiResult ? `action=${aiResult.action} confidence=${aiResult.confidence}` : 'null'}`);
      if (aiResult && aiResult.confidence !== 'low' && aiResult.action !== 'unknown') {
        const search = await this.previewForAI(aiResult);
        const execStart = Date.now();
        await this.executeAIResult(aiResult, acc, deviceId, { query: q });
        songloft.log.info(`[MusicCommandService] [Test] AI execute done in ${Date.now() - execStart}ms (total ${Date.now() - testStart}ms)`);
        return {
          matched: true,
          source: 'ai',
          ai: { action: aiResult.action, confidence: aiResult.confidence, params: aiResult.params },
          commandType: aiResult.action,
          argument: aiResult.params?.name || aiResult.params?.playlist || aiResult.params?.artist || '',
          search,
          executed: true,
        };
      }
      // AI 未达标 → 回退规则匹配，同时把 AI 结果带回给前端展示
      const ruleRes = await this.testRule(rule, q, acc, deviceId);
      ruleRes.ai = aiResult
        ? { action: aiResult.action, confidence: aiResult.confidence, params: aiResult.params }
        : null;
      if (!ruleRes.note) {
        ruleRes.note = 'AI 未达高置信度或未识别，已回退规则匹配';
      }
      return ruleRes;
    }

    return this.testRule(rule, q, acc, deviceId);
  }

  /** 规则匹配测试：匹配 + 执行 + 返回诊断 */
  private async testRule(result: MatchResult | null, query: string, accountId: string, deviceId: string): Promise<CommandTestResult> {
    const ruleStart = Date.now();
    if (!result) {
      return { matched: false, source: 'rule', executed: false, note: '未匹配到任何口令' };
    }
    const previewStart = Date.now();
    const search = result.command.type === 'custom'
      ? await this.previewCustomCommand(result.command)
      : await this.previewSearch(result.command.type, result.argument, undefined, isLocalSongCommand(result));
    songloft.log.info(`[MusicCommandService] [Test] previewSearch done in ${Date.now() - previewStart}ms`);
    const execStart = Date.now();
    await this.executeCommand(result, accountId, deviceId, query);
    songloft.log.info(`[MusicCommandService] [Test] executeCommand done in ${Date.now() - execStart}ms (total ${Date.now() - ruleStart}ms)`);
    return {
      matched: true,
      source: 'rule',
      commandType: result.command.type,
      keyword: result.keyword,
      argument: result.argument,
      search,
      executed: true,
    };
  }

  /** 自定义口令预览：取动作链里第一个点播类动作做搜索预览，其余动作仅实际执行。 */
  private async previewCustomCommand(
    command: VoiceCommand,
  ): Promise<{ kind: 'song' | 'playlist'; found: boolean; detail: string } | null> {
    const actions = Array.isArray(command.actions) ? command.actions : [];
    for (const action of actions) {
      if (!action || typeof action.type !== 'string') continue;
      const value = action.value == null ? '' : String(action.value).trim();
      if (action.type === 'play_song') return this.previewSearch('play_song', value, action.artist);
      if (action.type === 'play_artist') return this.previewSearch('play_artist', value);
      if (action.type === 'play_playlist') return this.previewSearch('play_playlist', value);
    }
    return null;
  }

  /** 搜索预览：按命令类型在本地索引查一遍，报告将命中的歌曲/歌单（不影响实际执行） */
  private async previewSearch(
    type: string,
    argument: string,
    artist?: string,
    localOnly = false,
  ): Promise<{ kind: 'song' | 'playlist'; found: boolean; detail: string } | null> {
    if (type === 'play_song') {
      const term = artist && artist.trim() ? `${argument} ${artist.trim()}` : (argument || '');
      if (!term.trim()) {
        return { kind: 'song', found: false, detail: '（无歌名，将恢复上次播放）' };
      }
      const artistName = artist ? undefined : this.localArtistIntent(argument);
      if (artistName && this.hasLocalArtist(artistName)) {
        const song = explicitArtistQuery(argument) ? null : await this.findLocalSongCandidate(term);
        const title = song?.source === 'local_index' ? song.loc.songTitle : song?.song.title;
        if (!title || !sameSongTitle(argument, title)) {
          return { kind: 'song', found: true, detail: `歌手「${artistName}」（随机播放）` };
        }
      }
      if (localOnly) {
        const candidate = await this.findLocalSongCandidate(term);
        if (candidate?.source === 'local_index') {
          return { kind: 'song', found: true, detail: `${candidate.loc.songTitle}（歌单：${candidate.loc.playlistName}）` };
        }
        if (candidate?.source === 'remote_song') {
          return { kind: 'song', found: true, detail: candidate.song.title };
        }
        return { kind: 'song', found: false, detail: `本地曲库未命中「${term}」` };
      }
      if (!(await this.indexingManager.waitForReady(INDEX_READY_WAIT_MS))) {
        return { kind: 'song', found: false, detail: '索引未就绪，无法预览搜索结果' };
      }
      const threshold = normalizeSongMatchThreshold((await this.configManager.getConfig()).song_match_threshold);
      const loc = await this.indexingManager.findSongByName(term, threshold);
      if (loc) {
        const artistStr = loc.artist ? ` - ${loc.artist}` : '';
        return { kind: 'song', found: true, detail: `${loc.songTitle}${artistStr}（歌单：${loc.playlistName}）` };
      }
      return { kind: 'song', found: false, detail: `本地索引未命中「${term}」，将尝试独立歌曲/外部搜索` };
    }
    if (type === 'play_artist') {
      const cleanArtist = this.stripArtistSuffix(argument || '');
      if (!cleanArtist) {
        return { kind: 'song', found: false, detail: '（无歌手名）' };
      }
      if (!(await this.indexingManager.waitForReady(INDEX_READY_WAIT_MS))) {
        return { kind: 'song', found: false, detail: '索引未就绪，无法预览搜索结果' };
      }
      const ids = this.indexingManager.findArtistSongIds(cleanArtist);
      if (ids.length > 0) {
        return { kind: 'song', found: true, detail: `歌手「${cleanArtist}」共 ${ids.length} 首歌曲（随机播放）` };
      }
      return { kind: 'song', found: false, detail: `未找到歌手「${cleanArtist}」的本地歌曲，将尝试外部搜索` };
    }
    if (type === 'play_playlist') {
      if (!(argument || '').trim()) {
        return { kind: 'playlist', found: false, detail: '（无歌单名，将使用默认歌单/恢复播放）' };
      }
      if (!(await this.indexingManager.waitForReady(INDEX_READY_WAIT_MS))) {
        return { kind: 'playlist', found: false, detail: '索引未就绪，无法预览搜索结果' };
      }
      const pl = await this.indexingManager.findPlaylistByNameWithRefresh(argument);
      if (pl && pl.songCount > 0) {
        return { kind: 'playlist', found: true, detail: `${pl.name}（${pl.songCount} 首）` };
      }
      return { kind: 'playlist', found: false, detail: `歌单「${argument}」未命中或为空，将尝试外部搜索` };
    }
    return null;
  }

  /** AI 结果的搜索预览（与 executeAIResult 的传参口径一致） */
  private async previewForAI(
    aiResult: AIAnalysisResult,
  ): Promise<{ kind: 'song' | 'playlist'; found: boolean; detail: string } | null> {
    if (aiResult.action === 'play_song') {
      const name = aiResult.params?.name || '';
      const artist = aiResult.params?.artist || '';
      if (name && artist) {
        return this.previewSearch('play_song', name, artist);
      }
      return this.previewSearch('play_song', name || artist);
    }
    if (aiResult.action === 'play_artist') {
      return this.previewSearch('play_artist', aiResult.params?.artist || '');
    }
    if (aiResult.action === 'play_playlist') {
      return this.previewSearch('play_playlist', aiResult.params?.playlist || '');
    }
    return null;
  }

  /**
   * 从 ConversationMessage 中提取用户 query
   */
  private extractQuery(msg: ConversationMessage): string {
    return conversationQuery(msg);
  }

  // ===== 私有方法 - 口令匹配 =====

  private matchBuiltinStopCommand(query: string): MatchResult | null {
    const normalizedQuery = query.toLowerCase();
    const keyword = BUILTIN_STOP_KEYWORDS
      .filter(item => normalizedQuery.includes(item))
      .sort((a, b) => Array.from(b).length - Array.from(a).length)[0];
    if (!keyword) return null;

    return {
      command: { type: 'stop', keywords: BUILTIN_STOP_KEYWORDS, enabled: true },
      keyword,
      argument: '',
    };
  }

  /** 真实语音与规则测试共用匹配；内置停止仅在所有已启用口令都未命中时兜底。 */
  private async matchRuleCommand(query: string): Promise<MatchResult | null> {
    if (shouldIgnoreTimerRequest(query)) return null;
    const delayed = hasTimerDelay(query);
    return await this.matchCommand(query, delayed) ?? (delayed ? null : this.matchBuiltinStopCommand(query));
  }

  /**
   * 匹配语音口令
   * 按优先级遍历所有已启用的口令，使用包含匹配
   * @param query - 用户说的话
   * @returns 匹配结果，null 表示未匹配
   */
  /**
   * 匹配候选 = 内置口令 + 自定义口令。
   * 自定义口令独立存储（custom_voice_commands），读取失败不影响内置口令匹配。
   */
  private async loadMatchableCommands(): Promise<VoiceCommand[]> {
    let custom: VoiceCommand[] = [];
    try {
      const raw = await this.configManager.getCustomVoiceCommands();
      custom = sanitizeStoredCustomVoiceCommands(raw).filter(command => command.enabled !== false);
    } catch (error) {
      songloft.log.warn(`[MusicCommandService] Failed to load custom voice commands: ${String(error)}`);
    }
    const builtin = await this.configManager.getVoiceCommands();
    return custom.length > 0 ? [...builtin, ...custom] : builtin;
  }

  private async matchCommand(query: string, delayed: boolean): Promise<MatchResult | null> {
    const commands = await this.loadMatchableCommands();
    if (commands.length === 0) {
      return null;
    }

    const enabledCommands = commands
      .filter(cmd => cmd.enabled && !isIntercomCommandType(cmd.type) && !(delayed && cmd.type === 'stop'))
      .map(cmd => ({
        cmd,
        priority: COMMAND_PRIORITY[cmd.type] ?? 99,
      }));

    if (enabledCommands.length === 0) {
      return null;
    }

    // 最早出现的搜索口令后面是名称参数，不能再把其中的文字当作新的控制/搜索命令。
    // 同一起点仍按最长关键词和业务优先级选择（如“播放”与“播放歌单”）。
    let searchStart = Infinity;
    let argumentStart = Infinity;
    let searchKeywordLen = 0;
    for (const { cmd } of enabledCommands) {
      if (!SEARCH_COMMAND_TYPES.has(cmd.type)) continue;
      for (const keyword of cmd.keywords) {
        if (!keyword) continue;
        const idx = query.indexOf(keyword);
        const kwLen = Array.from(keyword).length;
        if (idx >= 0 && (idx < searchStart || (idx === searchStart && kwLen > searchKeywordLen))) {
          searchStart = idx;
          argumentStart = idx + keyword.length;
          searchKeywordLen = kwLen;
        }
      }
    }

    // 跨优先级最长关键词匹配：遍历所有命令，取全局最长匹配，长度相同时高优先级优先。
    // 防止短关键词（如"播放"）窃取更长关键词（如"播放歌单"）的匹配。
    let bestMatch: MatchResult | null = null;
    let bestKeywordLen = 0;
    let bestPriority = 99;
    // 搜索策略会持久化，只接受独立口令，避免把歌曲名或聊天里的片段误判为设置。
    const trailingPunctuation = /[。！？.!?，,\s]+$/u;
    const standaloneQuery = query.replace(trailingPunctuation, '').trimStart();

    for (const item of enabledCommands) {
      const standalone = item.cmd.type === 'set_search_priority';
      for (const keyword of item.cmd.keywords) {
        if (!keyword) continue;
        const matchText = standalone ? keyword.replace(trailingPunctuation, '') : keyword;
        if (standalone && (!matchText || matchText !== standaloneQuery)) continue;
        const idx = query.indexOf(matchText);
        if (idx >= 0 && idx < argumentStart) {
          // 序号口令必须包含完整有效的序号，不能把“播放第一周”等名称当作跳播。
          if (item.cmd.type === 'play_index' && parseSongIndex(query.slice(idx)) <= 0) continue;
          const kwLen = Array.from(matchText).length;
          if (kwLen > bestKeywordLen || (kwLen === bestKeywordLen && item.priority < bestPriority)) {
            const argument = standalone ? '' : query.slice(idx + keyword.length).trim();
            if (item.cmd.type === 'sleep_timer' && hasNonMusicTimerSuffix(keyword, argument)) continue;
            bestKeywordLen = kwLen;
            bestPriority = item.priority;
            bestMatch = {
              command: item.cmd,
              keyword,
              argument,
            };
          }
        }
      }
    }

    if (bestMatch) {
      return bestMatch;
    }

    // 第二趟：精确匹配零命中时，跑有界跳字子序列兜底（如"我想听" ⊇ "我今天想听"）。
    // tiebreak 与第一趟一致：最长关键词 > inserted 最小 > 高优先级。
    const qRunes = Array.from(query);
    let bestInserted = Infinity;

    for (const item of enabledCommands) {
      // “播放第”不能跨过“歌单/歌曲”等文字，否则会抢占名称中含“第N”的搜索口令。
      if (item.cmd.type === 'play_index' || item.cmd.type === 'set_search_priority') continue;
      for (const keyword of item.cmd.keywords) {
        const kwRunes = Array.from(keyword);
        const m = fuzzySubseqMatch(qRunes, kwRunes, FUZZY_MAX_GAP);
        if (!m) continue;

        const kwLen = kwRunes.length;
        const better =
          kwLen > bestKeywordLen ||
          (kwLen === bestKeywordLen && m.inserted < bestInserted) ||
          (kwLen === bestKeywordLen && m.inserted === bestInserted && item.priority < bestPriority);
        if (better) {
          const argument = qRunes.slice(m.lastIdx + 1).join('').trim();
          if (item.cmd.type === 'sleep_timer' && hasNonMusicTimerSuffix(keyword, argument)) continue;
          bestKeywordLen = kwLen;
          bestInserted = m.inserted;
          bestPriority = item.priority;
          bestMatch = {
            command: item.cmd,
            keyword,
            argument,
          };
        }
      }
    }

    return bestMatch;
  }

  // ===== 私有方法 - 口令执行 =====

  /**
   * 执行匹配到的口令
   */
  private async executeCommand(result: MatchResult, accountId: string, deviceId: string, query?: string, context: CommandContext = {}): Promise<PlayedSong | null> {
    const pm = this.playlistManagerMap.get(accountId, deviceId);
    const wasPlaying = pm?.isPlaying() ?? false;
    let playedSong: PlayedSong | null = null;

    switch (result.command.type) {
      case 'custom':
        playedSong = await this.executeCustomCommand(result.command, accountId, deviceId, context);
        break;
      case 'play_playlist':
        await this.executePlayPlaylist(result.argument, accountId, deviceId);
        break;
      case 'play_index':
        await this.executePlayIndex(`${result.keyword}${result.argument}`, accountId, deviceId);
        break;
      case 'play_song':
        playedSong = await this.executePlaySong(result.argument, accountId, deviceId, undefined, isLocalSongCommand(result), { ...context, query });
        break;
      case 'play_artist':
        playedSong = await this.executePlayArtist(result.argument, accountId, deviceId, context.current);
        break;
      case 'set_play_mode':
        await this.executeSetPlayMode(accountId, deviceId, result.command.param || result.argument);
        break;
      case 'set_search_priority':
        await this.withVoiceFeedbackResume(
          accountId,
          deviceId,
          () => this.executeSetSearchPriority(result.command.param, accountId, deviceId, context.current),
          context.current,
        );
        break;
      case 'set_volume':
        await this.executeSetVolume(accountId, deviceId, result.command.param || 'absolute', result.argument);
        break;
      case 'next':
        await this.executeNext(accountId, deviceId);
        break;
      case 'previous':
        await this.executePrevious(accountId, deviceId);
        break;
      case 'stop':
        await this.executeStop(accountId, deviceId);
        break;
      case 'resume':
        await this.executeResume(accountId, deviceId);
        break;
      case 'favorite':
        await this.executeFavorite(accountId, deviceId, result.command.param || 'add');
        break;
      case 'sleep_timer':
        await this.withVoiceFeedbackResume(accountId, deviceId, () => this.executeSleepTimer(query || result.argument, accountId, deviceId, context.nativeReply), context.current);
        break;
      case 'cancel_sleep_timer':
        await this.withVoiceFeedbackResume(accountId, deviceId, () => this.executeCancelSleepTimer(accountId, deviceId), context.current);
        break;
      case 'query_sleep_timer':
        await this.withVoiceFeedbackResume(accountId, deviceId, () => this.executeQuerySleepTimer(accountId, deviceId), context.current);
        break;
      default:
        if (Array.isArray(result.command.actions) && result.command.actions.length > 0) {
          // 兜底：type 缺失/未知但带动作链的历史数据也按自定义口令执行
          playedSong = await this.executeCustomCommand(result.command, accountId, deviceId, context);
        } else {
          songloft.log.warn(`[MusicCommandService] Unknown command type: ${result.command.type}`);
        }
    }

    if (context.current?.() === false) return playedSong;
    if (result.command.type === 'custom' && this.isNonPlaybackCustomCommand(result.command)) {
      // 自定义口令只调音量/播放模式/收藏时，与内置同类口令一样在语音打断后恢复原播放。
      this.tryResumePlayback('set_volume', wasPlaying, pm, accountId, deviceId);
    } else {
      this.tryResumePlayback(result.command.type, wasPlaying, pm, accountId, deviceId);
    }
    return playedSong;
  }

  /** 动作链是否只包含不会切换播放内容的动作（音量/播放模式/收藏）。 */
  private isNonPlaybackCustomCommand(command: VoiceCommand): boolean {
    const actions = Array.isArray(command.actions) ? command.actions : [];
    return actions.length > 0 && actions.every(action =>
      action && (action.type === 'set_volume' || action.type === 'set_play_mode' || action.type === 'favorite'));
  }

  /**
   * 执行自定义口令的动作链：按配置顺序依次执行，单个动作异常只记日志、不阻断后续动作。
   * 与内置口令的差异：
   * - set_volume 直接下发目标音量（内置音量口令由小爱原生处理，插件只读回）；
   * - sleep_timer 允许纯数字（自动补「分钟」），并走与内置定时相同的播报前保护。
   */
  private async executeCustomCommand(
    command: VoiceCommand,
    accountId: string,
    deviceId: string,
    context: CommandContext = {},
  ): Promise<PlayedSong | null> {
    const actions = Array.isArray(command.actions) ? command.actions : [];
    const keyword = command.keywords?.[0] || '';
    songloft.log.info(`[MusicCommandService] custom command: keyword="${keyword}" actions=${actions.length}`);
    let playedSong: PlayedSong | null = null;
    let ok = 0;
    let bad = 0;

    for (const action of actions) {
      if (context.current?.() === false) break;
      if (!action || typeof action.type !== 'string') {
        bad++;
        continue;
      }
      const value = action.value == null ? '' : String(action.value).trim();
      try {
        switch (action.type) {
          case 'play_playlist':
            await this.executePlayPlaylist(value, accountId, deviceId);
            break;
          case 'play_artist':
            playedSong = (await this.executePlayArtist(value, accountId, deviceId, context.current)) ?? playedSong;
            break;
          case 'play_song':
            playedSong = (await this.executePlaySong(value, accountId, deviceId, action.artist)) ?? playedSong;
            break;
          case 'play_index':
            await this.executePlayIndexNumber(Number(value) || 0, accountId, deviceId);
            break;
          case 'set_play_mode':
            await this.executeSetPlayMode(accountId, deviceId, value);
            break;
          case 'set_volume': {
            const volume = Number(value);
            if (value !== '' && Number.isFinite(volume)) {
              const target = Math.max(0, Math.min(100, Math.round(volume)));
              const success = await this.minaService.setVolume(accountId, deviceId, target);
              if (context.current?.() === false) return playedSong;
              if (!success) throw new Error(`设置音量失败：${target}`);
              updateDeviceStatusCache(accountId, deviceId, { volume: target });
              await this.groupCoordinator?.fanOutSetVolume(accountId, deviceId, target);
            } else {
              await this.executeSetVolume(accountId, deviceId, 'absolute', value);
            }
            break;
          }
          case 'favorite':
            await this.executeFavorite(accountId, deviceId, value === 'remove' ? 'remove' : 'add', context.current);
            break;
          case 'next':
            await this.executeNext(accountId, deviceId);
            break;
          case 'previous':
            await this.executePrevious(accountId, deviceId);
            break;
          case 'stop':
            await this.executeStop(accountId, deviceId);
            break;
          case 'resume':
            await this.executeResume(accountId, deviceId);
            break;
          case 'sleep_timer': {
            const timer = parseCustomSleepTimer(value);
            if (!timer) throw new Error('定时参数无效或超出范围');
            const duration = timer.mode === 'time' ? `${timer.value}分钟` : `${timer.value}首`;
            await this.withVoiceFeedbackResume(
              accountId,
              deviceId,
              () => this.executeSleepTimer(duration, accountId, deviceId),
              context.current,
            );
            break;
          }
          case 'cancel_sleep_timer':
            await this.withVoiceFeedbackResume(
              accountId,
              deviceId,
              () => this.executeCancelSleepTimer(accountId, deviceId),
              context.current,
            );
            break;
          case 'query_sleep_timer':
            await this.withVoiceFeedbackResume(
              accountId,
              deviceId,
              () => this.executeQuerySleepTimer(accountId, deviceId),
              context.current,
            );
            break;
          default:
            bad++;
            songloft.log.warn(`[MusicCommandService] custom: unknown action type=${action.type}`);
            continue;
        }
        ok++;
      } catch (error) {
        bad++;
        songloft.log.warn(`[MusicCommandService] custom action failed type=${action.type} error=${String((error as any)?.message || error)}`);
      }
    }

    songloft.log.info(`[MusicCommandService] custom command done ok=${ok} bad=${bad}`);
    return playedSong;
  }

  /**
   * 执行 AI 分析结果
   */
  private async executeAIResult(result: AIAnalysisResult, accountId: string, deviceId: string, context: CommandContext = {}): Promise<PlayedSong | null> {
    songloft.log.info(`[MusicCommandService] [AI] Executing action=${result.action} params=${JSON.stringify(result.params)}`);
    const pm = this.playlistManagerMap.get(accountId, deviceId);
    const wasPlaying = pm?.isPlaying() ?? false;
    let playedSong: PlayedSong | null = null;

    switch (result.action) {
      case 'play_song': {
        const name = result.params.name || '';
        const artist = result.params.artist || '';
        if (!name && !artist) {
          songloft.log.warn('[MusicCommandService] [AI] play_song: no name or artist to play');
          return null;
        }
        // 歌名+歌手都有：歌名作主搜索词、歌手作辅助字段（多字段 cover 匹配）；
        // 只有其一：用非空者作主搜索词
        if (name && artist) {
          playedSong = await this.executePlaySong(name, accountId, deviceId, artist, false, context);
        } else {
          playedSong = await this.executePlaySong(name || artist, accountId, deviceId, undefined, false, context);
        }
        break;
      }
      case 'play_artist': {
        const artist = result.params.artist || result.params.name || '';
        if (!artist) {
          songloft.log.warn('[MusicCommandService] [AI] play_artist: no artist name');
          return null;
        }
        playedSong = await this.executePlayArtist(artist, accountId, deviceId, context.current);
        break;
      }
      case 'play_playlist': {
        const playlist = result.params.playlist || '';
        if (!playlist) {
          songloft.log.warn('[MusicCommandService] [AI] play_playlist: no playlist name');
          return null;
        }
        await this.executePlayPlaylist(playlist, accountId, deviceId);
        break;
      }
      case 'play_index': {
        const idx = result.params.index;
        if (!idx || idx <= 0) {
          songloft.log.warn('[MusicCommandService] [AI] play_index: invalid index');
          return null;
        }
        await this.executePlayIndexNumber(idx, accountId, deviceId);
        break;
      }
      case 'set_play_mode': {
        const mode = result.params.mode || '';
        if (!mode) {
          songloft.log.warn('[MusicCommandService] [AI] set_play_mode: no mode');
          return null;
        }
        await this.executeSetPlayMode(accountId, deviceId, mode);
        break;
      }
      /*case 'set_volume': {
        const direction = result.params.direction || 'absolute';
        const volume = result.params.volume;
        await this.executeSetVolume(accountId, deviceId, direction, volume !== undefined ? String(volume) : '');
        break;
      }*/
      case 'next':
        await this.executeNext(accountId, deviceId);
        break;
      case 'previous':
        await this.executePrevious(accountId, deviceId);
        break;
      case 'stop':
        await this.executeStop(accountId, deviceId);
        break;
      case 'resume':
        await this.executeResume(accountId, deviceId);
        break;
      case 'favorite':
        await this.executeFavorite(accountId, deviceId, result.params?.action || 'add');
        break;
      case 'sleep_timer':
        await this.withVoiceFeedbackResume(accountId, deviceId, () => this.executeSleepTimerFromAI(result, accountId, deviceId, context.nativeReply), context.current);
        break;
      case 'cancel_sleep_timer':
        await this.withVoiceFeedbackResume(accountId, deviceId, () => this.executeCancelSleepTimer(accountId, deviceId), context.current);
        break;
      case 'query_sleep_timer':
        await this.withVoiceFeedbackResume(accountId, deviceId, () => this.executeQuerySleepTimer(accountId, deviceId), context.current);
        break;
      default:
        songloft.log.warn(`[MusicCommandService] [AI] Unknown action: ${result.action}`);
    }

    this.tryResumePlayback(result.action, wasPlaying, pm, accountId, deviceId);
    return playedSong;
  }

  /**
   * 非播放类命令执行后，尝试恢复被小爱语音唤醒中断的 URL 播放
   */
  private tryResumePlayback(commandType: string, wasPlaying: boolean, pm: import('../player/manager').PlaylistManager | null, accountId: string, deviceId: string): void {
    const isNonPlaybackCommand = commandType === 'set_volume' || commandType === 'set_play_mode' || commandType === 'favorite';
    if (!isNonPlaybackCommand || !wasPlaying || !pm) return;

    pm.suspendForVoiceInteraction();
    songloft.log.info('[MusicCommandService] Non-playback command while playing, scheduling smart resume');
    this.scheduleSmartResume(pm, accountId, deviceId);
  }

  /**
   * 执行播放歌单
   * 通过 IndexingManager 模糊匹配歌单名，然后调用 PlaylistManager 播放
   */
  private async executePlayPlaylist(playlistName: string, accountId: string, deviceId: string): Promise<void> {
    this.cancelPendingResume(accountId, deviceId);
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);
    playlistName = playlistName.trim();
    const hasExplicitName = playlistName.length > 0;

    // 空参数 + 有活跃歌单：直接恢复播放，无需搜索和打断
    if (!playlistName && pm.hasPlaylist()) {
      songloft.log.info('[MusicCommandService] Play playlist: resume last playback');
      const ok = await pm.next();
      return;
    }

    // 立即停止定时器和重置状态，防止后续异步操作期间旧定时器触发
    pm.prepareForNewPlayback();

    // 打断音箱当前播报
    await this.interruptBroadcast(accountId, deviceId);

    // 检查索引是否就绪，未就绪则尝试按需刷新
    if (!this.indexingManager.isIndexReady()) {
      songloft.log.warn('[MusicCommandService] Playlist index not ready, attempting on-demand refresh');
      const result = await this.indexingManager.refresh();
      if (!result.success || !this.indexingManager.isIndexReady()) {
        songloft.log.warn('[MusicCommandService] Playlist index refresh failed');
        if (hasExplicitName) {
          await this.playExternalFallback(playlistName, pm, accountId, deviceId, `未找到歌单：${playlistName}`);
        }
        return;
      }
      songloft.log.info(`[MusicCommandService] Playlist index refreshed on-demand: playlists=${result.playlistCount} songs=${result.songCount}`);
    }

    // 空参数处理：使用默认歌单
    if (!playlistName) {
      // 使用第一个歌单
      const playlists = this.indexingManager.searchPlaylist('');
      if (playlists.length === 0) {
        songloft.log.warn('[MusicCommandService] No playlists available');
        return;
      }
      playlistName = playlists[0].name;
      songloft.log.info(`[MusicCommandService] No name specified, using default playlist: ${playlistName}`);
    }

    // 模糊匹配歌单（miss 时按需刷新索引，捡回运行期间新建的歌单 #84）
    const matchedPlaylist = await this.indexingManager.findPlaylistByNameWithRefresh(playlistName);
    if (!matchedPlaylist) {
      const indexStatus = this.indexingManager.getStatus();
      songloft.log.warn(`[MusicCommandService] Playlist not found: ${playlistName} (indexReady=${indexStatus.ready} playlists=${indexStatus.playlist_count} refreshing=${indexStatus.is_refreshing})`);
      if (hasExplicitName) {
        await this.playExternalFallback(playlistName, pm, accountId, deviceId, `未找到歌单：${playlistName}`);
      } else {
        await this.minaService.textToSpeech(accountId, deviceId, `未找到歌单：${playlistName}`);
      }
      return;
    }

    if (hasExplicitName && matchedPlaylist.songCount === 0) {
      songloft.log.warn(`[MusicCommandService] Playlist is empty: ${playlistName}, trying external search`);
      await this.playExternalFallback(playlistName, pm, accountId, deviceId, `歌单${playlistName}为空，外部搜索未找到可播放歌曲`);
      return;
    }

    songloft.log.info(`[MusicCommandService] Matched playlist: ${matchedPlaylist.name} (id=${matchedPlaylist.id})`);

    // 起始位置查「每设备 × 每歌单」的进度表：中途切去别的歌单再切回来，这个歌单
    // 依然从自己上次那首接着播。按 song_id 定位，歌单排序变化/增删歌后不会串歌。
    const resume = await resolvePlaylistResumeStart(this.configManager, pm.getPrimary(), matchedPlaylist.id);
    const startIndex = resume ? resume.songIndex : 0;

    // 播放歌单
    pm.setAnnounceOnSongChange(true);
    const ok = resume && resume.songId > 0
      ? await pm.playPlaylistFromSong(matchedPlaylist.id, resume.songId, undefined, startIndex, undefined, resume.positionSec)
      : await pm.play(matchedPlaylist.id, startIndex);
    if (ok) {
      songloft.log.info(`[MusicCommandService] Play playlist success: ${matchedPlaylist.name} index=${startIndex}`);
      return;
    }

    // 播放失败且因歌单 ID 已失效：刷新索引后按名字重新查找并重试一次
    if (pm.isLastPlayNotFound()) {
      songloft.log.warn(`[MusicCommandService] Stale playlist ID ${matchedPlaylist.id} in playPlaylist, refreshing index and retrying`);
      await this.indexingManager.refresh();
      // 用已匹配到的规范歌单名精确重查（比原始模糊查询更稳，能命中改了 ID 的同名歌单）
      const newPlaylist = this.indexingManager.findPlaylistByName(matchedPlaylist.name);
      if (newPlaylist) {
        songloft.log.info(`[MusicCommandService] Re-matched playlist after refresh: ${newPlaylist.name} (id=${newPlaylist.id})`);
        pm.setAnnounceOnSongChange(true);
        const retryOk = await pm.play(newPlaylist.id, 0);
        if (retryOk) {
          songloft.log.info(`[MusicCommandService] Retry play playlist success: ${newPlaylist.name}`);
          return;
        }
      }
      songloft.log.error(`[MusicCommandService] Retry play playlist failed after index refresh: ${playlistName}`);
      return;
    }

    songloft.log.error(`[MusicCommandService] Play playlist failed: ${matchedPlaylist.name}`);
  }

  /**
   * 执行"播放第 N 首"：从原始 query 中解析序号后跳到当前歌单/临时列表的对应位置。
   * 序号从 1 起；无正在播放的歌单或越界则 TTS 提示，不改变播放状态。
   */
  private async executePlayIndex(query: string, accountId: string, deviceId: string): Promise<void> {
    const target = parseSongIndex(query);
    if (target <= 0) {
      songloft.log.warn(`[MusicCommandService] play_index: 无法识别序号 query="${query}"`);
      await this.minaService.textToSpeech(accountId, deviceId, '抱歉，无法识别序号');
      return;
    }
    await this.executePlayIndexNumber(target, accountId, deviceId);
  }

  /**
   * 按 1 起序号跳到当前歌单/临时列表的第 N 首。
   * 走既有 pm 而不 getOrCreate：跳位只对已在播的歌单有意义，从零态里创建一个空 pm 不合理。
   */
  private async executePlayIndexNumber(target: number, accountId: string, deviceId: string): Promise<void> {
    const pm = this.playlistManagerMap.get(accountId, deviceId);
    if (!pm || !pm.hasPlaylist()) {
      songloft.log.warn('[MusicCommandService] play_index: 当前没有正在播放的歌单');
      await this.minaService.textToSpeech(accountId, deviceId, '当前没有正在播放的歌单，无法跳转');
      return;
    }
    const total = pm.getTotalSongs();
    if (target > total) {
      songloft.log.warn(`[MusicCommandService] play_index: 越界 target=${target} total=${total}`);
      await this.minaService.textToSpeech(accountId, deviceId, `歌单只有${total}首`);
      return;
    }
    this.cancelPendingResume(accountId, deviceId);
    await this.interruptBroadcast(accountId, deviceId);
    const ok = await pm.playAtIndex(target - 1);
    if (ok) {
      songloft.log.info(`[MusicCommandService] play_index success: index=${target} total=${total}`);
    } else {
      songloft.log.error(`[MusicCommandService] play_index failed: index=${target}`);
      await this.minaService.textToSpeech(accountId, deviceId, '跳转失败');
    }
  }

  /**
   * 执行播放歌曲
   * 通过 IndexingManager 模糊匹配歌曲名，获取所在歌单及索引，然后调用 PlaylistManager 播放
   * 翻译自 Go 版本: voicecmd/engine.go executePlaySong
   */
  private async executePlaySong(
    songName: string, accountId: string, deviceId: string, artist?: string, localOnly = false, context: CommandContext = {},
  ): Promise<PlayedSong | null> {
    this.cancelPendingResume(accountId, deviceId);
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);

    // 本地多字段搜索用歌名+歌手（配合 cover 匹配提升命中）；在线 hint / TTS 文案仍用纯歌名
    const searchTerm = artist && artist.trim() ? `${songName} ${artist.trim()}` : songName;

    // 空参数处理：继续上次播放
    if (!songName) {
      if (pm.hasPlaylist()) {
        songloft.log.info('[MusicCommandService] Play song: resume last playback');
        const ok = await pm.next();
        return null;
      }
      songloft.log.warn('[MusicCommandService] No song name specified and no active playlist');
      return null;
    }

    // 立即停止定时器和重置状态，防止后续异步操作期间旧定时器触发
    pm.prepareForNewPlayback();

    // 打断音箱当前播报（停止播放），不在此处播放 TTS 提示
    try {
      await this.minaService.stopPlay(accountId, deviceId);
    } catch (e) {
      songloft.log.warn('[MusicCommandService] Failed to interrupt broadcast: ' + String(e));
    }

    const config = await this.configManager.getConfig();
    const artistTitle = artist ? undefined : this.localArtistTitle(songName);
    const hint = this.buildExternalSearchHint(artistTitle?.title ?? songName, artistTitle?.artist ?? artist);
    const artistIntent = artist ? undefined : this.localArtistIntent(songName);
    const searchContext: SongSearchContext = {
      query: context.query || songName,
      current: context.current ?? this.isVoiceRequestCurrent ?? (() => true),
      scope: JSON.stringify([accountId, deviceId]),
      artistIntent,
    };
    const priority = localOnly ? 'local_only' : artistIntent ? 'local_first' : this.normalizeSearchPriority(config.search_priority);
    // warn 级：这是搜歌链路的入口锚点。插件日志默认都是 info，而宿主 log level 常被设为
    // error/warn，导出的日志连一条插件记录都没有，问题完全不可定位
    // （songloft-org/songloft-plugin-miot#62 的排查就卡在这）。
    songloft.log.warn(`[MusicCommandService] Play song priority=${priority} keyword="${songName}" localTerm="${searchTerm}"`);

    // 搜索提示 TTS 与搜歌并行执行
    const ttsHintEnabled = config.interrupt_tts_hint_enabled;
    const ttsHintText = config.interrupt_tts_hint_text || '正在搜索，请稍候';
    const parallelStart = Date.now();

    const searchTask = async (): Promise<PlayedSong | null> => {
      const result = await (async () => {
        switch (priority) {
          case 'local_only':
          case 'local_first':
            return this.executePlaySongLocalFirst(songName, searchTerm, hint, pm, accountId, deviceId, localOnly, searchContext);
          case 'external_first':
            return this.executePlaySongExternalFirst(songName, searchTerm, hint, pm, accountId, deviceId, searchContext);
          case 'parallel':
          default:
            return this.executePlaySongParallel(songName, searchTerm, hint, pm, accountId, deviceId, searchContext);
        }
      })();
      songloft.log.info(`[MusicCommandService] Parallel search done in ${Date.now() - parallelStart}ms result=${result !== null}`);
      return result;
    };

    const ttsTask = async (): Promise<void> => {
      if (!ttsHintEnabled) return;
      // 300ms 延迟在此处可能导致 TTS 晚于 play-url 到达音箱，
      // 使 TTS"正在搜索"覆盖歌曲播放。去掉可恢复正确时序，
      // 但打断后立即播 TTS 是否被吞需验证，原作者自行决策。
      // await new Promise(resolve => setTimeout(resolve, 300));
      try {
        await this.minaService.textToSpeech(accountId, deviceId, ttsHintText);
        songloft.log.info(`[MusicCommandService] Parallel TTS done in ${Date.now() - parallelStart}ms`);
      } catch (e) {
        songloft.log.warn('[MusicCommandService] Failed to play TTS hint: ' + String(e));
      }
    };

    const [playedSong] = await Promise.all([searchTask(), ttsTask()]);
    songloft.log.info(`[MusicCommandService] Parallel all done in ${Date.now() - parallelStart}ms played=${playedSong !== null} ttsEnabled=${ttsHintEnabled}`);

    if (playedSong) {
      return playedSong;
    }

    songloft.log.warn(`[MusicCommandService] Song not found or failed to play: ${songName}`);
    if (searchContext.current()) {
      await this.minaService.textToSpeech(accountId, deviceId, localOnly ? `本地没有找到可播放的歌曲：${songName}` : `未找到歌曲：${songName}`);
    }
    return null;
  }

  private hasLocalArtist(artist: string): boolean {
    return this.indexingManager.findArtistSongIds(artist, true).length > 0;
  }

  private localArtistIntent(argument: string): string | undefined {
    return explicitArtistQuery(argument) || (this.hasLocalArtist(argument) ? argument : undefined);
  }

  private localArtistTitle(argument: string): { artist: string; title: string } | undefined {
    return artistTitleQueries(argument).find(({ artist }) => this.hasLocalArtist(artist));
  }

  private stripArtistSuffix(argument: string): string {
    const clean = argument.trim();
    if (/^的?(?:所有歌|全部歌|歌曲|歌儿|歌|音乐|曲子|曲)$/u.test(clean)) return '';
    const explicit = explicitArtistQuery(clean);
    if (explicit) return explicit;
    const suffix = clean.match(/^(.+?)(所有歌|全部歌|歌曲|歌儿|音乐|曲子|歌|曲)$/u);
    if (!suffix || this.hasLocalArtist(clean)) return clean;
    const shortened = suffix[1].trim();
    return this.hasLocalArtist(shortened) || /^(?:所有歌|全部歌|歌曲|歌儿)$/u.test(suffix[2]) ? shortened : clean;
  }

  private async executePlayArtist(
    artistName: string, accountId: string, deviceId: string, current?: () => boolean,
  ): Promise<PlayedSong | null> {
    this.cancelPendingResume(accountId, deviceId);
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);

    const cleanArtist = this.stripArtistSuffix(artistName);
    if (!cleanArtist) {
      songloft.log.warn('[MusicCommandService] play_artist: empty artist name after cleanup');
      return null;
    }

    pm.prepareForNewPlayback();

    try {
      await this.minaService.stopPlay(accountId, deviceId);
    } catch (e) {
      songloft.log.warn('[MusicCommandService] Failed to interrupt broadcast: ' + String(e));
    }

    if (!(await this.indexingManager.waitForReady(INDEX_READY_WAIT_MS))) {
      if (current?.() === false) return null;
      songloft.log.warn('[MusicCommandService] Index not ready for play_artist');
      return this.playExternalFallback(cleanArtist, pm, accountId, deviceId, `未找到歌手${cleanArtist}的歌曲`, cleanArtist);
    }

    const fullSongs = await this.indexingManager.loadSongsByArtist(cleanArtist, current);
    if (current?.() === false) return null;
    if (fullSongs.length === 0) {
      songloft.log.warn(`[MusicCommandService] play_artist: no playable songs found for "${cleanArtist}"`);
      return this.playExternalFallback(cleanArtist, pm, accountId, deviceId, `未找到歌手${cleanArtist}的歌曲`, cleanArtist);
    }

    return this.playArtistSongs(cleanArtist, pm, fullSongs);
  }

  private async playArtistSongs(
    cleanArtist: string, pm: PlaylistManager, fullSongs: Awaited<ReturnType<IndexingManager['loadSongsByArtist']>>,
  ): Promise<PlayedSong | null> {
    const startIndex = Math.floor(Math.random() * fullSongs.length);


    pm.setAnnounceOnSongChange(true);
    const ok = await pm.playWithSongs(fullSongs, startIndex, 'random', '歌手: ' + cleanArtist, cleanArtist);
    if (!ok) {
      songloft.log.error(`[MusicCommandService] play_artist failed for "${cleanArtist}"`);
      return null;
    }

    songloft.log.info(`[MusicCommandService] play_artist success: "${cleanArtist}" ${fullSongs.length} songs, start=${startIndex}`);
    const currentSong = pm.getCurrentSong();
    return {
      songName: currentSong?.title || cleanArtist,
      artist: currentSong?.artist || cleanArtist,
      artistIntent: true,
    };
  }

  /** 本地歌手/歌单无结果时复用歌曲点播的外部搜索与播放路径，不重复打断音箱。 */
  private async playExternalFallback(
    keyword: string,
    pm: PlaylistManager,
    accountId: string,
    deviceId: string,
    failureText: string,
    artist?: string,
  ): Promise<PlayedSong | null> {
    songloft.log.warn(`[MusicCommandService] Local artist/playlist unavailable, trying external search: "${keyword}"`);
    try {
      // 歌手/歌单名称仅作 keyword，不伪装成具体歌名 hint，避免限制 topone 的候选。
      const candidate = await this.findExternalSongCandidate(keyword, null, undefined, { artist });
      if (candidate) {
        const played = await this.playSongCandidate(candidate, pm, keyword, keyword, accountId, deviceId);
        if (played) return played;
      }
    } catch (e) {
      songloft.log.warn(`[MusicCommandService] External fallback failed for "${keyword}": ${String(e)}`);
    }
    if (this.isVoiceRequestCurrent?.() !== false) await this.minaService.textToSpeech(accountId, deviceId, failureText);
    return null;
  }

  private async executeSetSearchPriority(param: string | undefined, accountId: string, deviceId: string, current?: () => boolean): Promise<void> {
    const priority = this.normalizeSearchPriority(param);
    if (param !== priority) {
      await this.minaService.textToSpeech(accountId, deviceId, '无法识别要切换的搜索策略', current);
      return;
    }

    try {
      await this.configManager.updateConfig({ search_priority: priority }, current);
    } catch (error) {
      await this.minaService.textToSpeech(accountId, deviceId, '搜索策略保存失败，请稍后再试', current);
      throw error;
    }
    if (current?.() !== false) {
      await this.minaService.textToSpeech(accountId, deviceId, `好，搜索策略已切到${SEARCH_PRIORITY_LABELS[priority]}`, current);
    }
  }

  private normalizeSearchPriority(priority: unknown): SearchPriority {
    return priority === 'local_first' || priority === 'external_first' || priority === 'parallel'
      ? priority
      : 'parallel';
  }

  private buildExternalSearchHint(songName: string, artist?: string): { title: string; artist?: string; duration?: number } | null {
    const title = songName.trim();
    if (!title) return null;
    const artistName = artist?.trim();
    return artistName ? { title, artist: artistName } : { title };
  }

  private async executePlaySongLocalFirst(
    songName: string,
    searchTerm: string,
    hint: { title: string; artist?: string; duration?: number } | null,
    pm: PlaylistManager,
    accountId: string,
    deviceId: string,
    localOnly = false,
    context?: SongSearchContext,
  ): Promise<PlayedSong | null> {
    const explicit = context?.artistIntent && explicitArtistQuery(songName);
    const preferArtist = !!explicit && this.hasLocalArtist(explicit);
    const local = preferArtist ? null : await this.findLocalSongCandidate(searchTerm);
    const localTitle = local?.source === 'local_index' ? local.loc.songTitle : local?.song.title;
    if (context && !context.current()) return null;
    const artist = context?.artistIntent ??
      (context && !hint?.artist && this.hasLocalArtist(songName) ? songName : undefined);
    if (local && (!artist || sameSongTitle(songName, localTitle || ''))) {
      return await this.playSongCandidate(local, pm, searchTerm, songName, accountId, deviceId);
    }

    const indexedArtist = !!artist && this.hasLocalArtist(artist);
    if (artist && indexedArtist) {
      const songs = await this.indexingManager.loadSongsByArtist(artist, context?.current, true);
      if (context && !context.current()) return null;
      if (songs.length > 0) return this.playArtistSongs(artist, pm, songs);
    }
    if (localOnly) return null;

    songloft.log.warn(`[MusicCommandService] Song not found locally: ${songName}, trying online search`);
    const literalTitle = explicit && !indexedArtist ? songName : undefined;
    const external = artist
      ? await this.findExternalSongCandidate(literalTitle || artist, null, context, { artist, literalTitle })
      : await this.findExternalSongCandidate(songName, hint, context);
    if (!external) {
      return null;
    }
    const played = await this.playSongCandidate(external, pm, searchTerm, songName, accountId, deviceId);
    if (played && artist) played.artistIntent = true;
    return played;
  }

  private async executePlaySongExternalFirst(
    songName: string,
    searchTerm: string,
    hint: { title: string; artist?: string; duration?: number } | null,
    pm: PlaylistManager,
    accountId: string,
    deviceId: string,
    context?: SongSearchContext,
  ): Promise<PlayedSong | null> {
    let localSearch: Promise<SongSearchCandidate | null> | undefined;
    const getLocal = () => localSearch ??= this.findLocalSongCandidate(searchTerm);
    const external = await this.findExternalSongCandidate(songName, hint, context, { shouldRewrite: async () => !await getLocal() });
    if (external) {
      const played = await this.playSongCandidate(external, pm, searchTerm, songName, accountId, deviceId);
      if (played) {
        return played;
      }
      songloft.log.warn(`[MusicCommandService] External search found result but failed to play, falling back to local: ${songName}`);
    }

    if (context?.current() === false) return null;
    const local = await getLocal();
    if (!local || context?.current() === false) {
      return null;
    }
    return await this.playSongCandidate(local, pm, searchTerm, songName, accountId, deviceId);
  }

  /** 并行获取两端候选，按匹配分降序播放；同分优先本地，播放失败复用剩余候选。 */
  private async executePlaySongParallel(
    songName: string,
    searchTerm: string,
    hint: { title: string; artist?: string; duration?: number } | null,
    pm: PlaylistManager,
    accountId: string,
    deviceId: string,
    context?: SongSearchContext,
  ): Promise<PlayedSong | null> {
    // Search once per source, then compare quality before any importing or playback side effects.
    const local = this.findLocalSongCandidate(searchTerm);
    const tasks = this.pendingCandidateTasks([
      local,
      this.findExternalSongCandidate(songName, hint, context, {
        shouldRewrite: async () => !await local.catch(() => null),
      }),
    ]);
    const results = await Promise.all(tasks.map(task => task.promise));
    const score = (candidate: SongSearchCandidate): number => candidate.matchScore ?? (candidate.source === 'local_index'
      ? songMatchScore(searchTerm, candidate.loc.songTitle, candidate.loc.artist)
      : songMatchScore(searchTerm, candidate.song.title, candidate.song.artist));
    const candidates = results.map(result => result.candidate).filter((candidate): candidate is SongSearchCandidate => !!candidate);
    candidates.sort((a, b) => score(b) - score(a)); // Stable ties retain local preference.
    let pending = this.pendingCandidateTasks(candidates.map(candidate => Promise.resolve(candidate)));

    // 上一个试过但播放失败的源；null 表示当前这次是首选而非回落。
    let failedSource: SongSearchCandidate['source'] | null = null;

    while (pending.length > 0) {
      const race = await this.firstSuccessfulSongCandidate(pending);
      if (!race || context?.current() === false) {
        break;
      }
      pending = race.rest;

      if (failedSource === null) {
        // warn 级：这一行直接回答「为什么播的是外部搜索结果而不是本地歌曲」。
        songloft.log.warn(`[MusicCommandService] Parallel search selected source=${race.candidate.source} score=${score(race.candidate).toFixed(1)}`);
      } else {
        // warn 级：回落必须能只凭 warn 日志看出「从哪个源换到哪个源、为什么换」。插件日志
        // 默认走 info，而宿主 log level 常被设成 error/warn，导出的日志里一条插件记录都没有
        // （songloft-org/songloft-plugin-miot#62 的排查就卡在这）。
        songloft.log.warn(`[MusicCommandService] Parallel fallback: source=${failedSource} found a candidate but failed to play, retrying with source=${race.candidate.source} keyword="${songName}"`);
      }

      const played = await this.playSongCandidate(race.candidate, pm, searchTerm, songName, accountId, deviceId);
      if (played) {
        return played;
      }
      failedSource = race.candidate.source;
    }

    if (failedSource !== null) {
      songloft.log.warn(`[MusicCommandService] Parallel search exhausted all sources, last failed source=${failedSource} keyword="${songName}"`);
    }
    return null;
  }

  /**
   * 把搜索任务包成带 slot 的竞速单元。搜索任务自身抛异常按「无候选」处理（只 warn 不上抛），
   * 否则一个源挂掉会连带另一个源已经拿到的候选一起丢掉。
   */
  private pendingCandidateTasks(
    tasks: Array<Promise<SongSearchCandidate | null>>,
  ): PendingCandidateTask[] {
    return tasks.map((task, slot) => ({
      slot,
      promise: task
        .then(candidate => ({ slot, candidate }))
        .catch(e => {
          songloft.log.warn('[MusicCommandService] Search task failed: ' + String(e));
          return { slot, candidate: null as SongSearchCandidate | null };
        }),
    }));
  }

  /**
   * 竞速取一个可用候选，并把尚未 settle 的其余任务随结果交回调用方（供播放失败时回落）。
   *
   * 不做成 async generator「按 settle 顺序逐个 yield」：URL 体检判死的候选是要**丢弃**而不是
   * yield 的（一次调用可能吃掉多个 settle），生成器表达这段就得把体检逻辑漏到调用方；
   * 而且 async generator 依赖 Symbol.asyncIterator，QuickJS 沙盒里不值得为此赌一把。
   * 传入/返回同一种 PendingCandidateTask[] 则可被反复调用，控制流全留在调用方一个 while 里。
   */
  private async firstSuccessfulSongCandidate(
    tasks: PendingCandidateTask[],
  ): Promise<SongCandidateRaceResult | null> {
    let pending = tasks;

    while (pending.length > 0) {
      const settled = await Promise.race(pending.map(p => p.promise));
      const rest = pending.filter(p => p.slot !== settled.slot);
      if (settled.candidate) {
        if (await this.isCandidateUrlHealthy(settled.candidate)) {
          return { candidate: settled.candidate, rest };
        }
        // URL 不健康：有其他候选在跑则继续等，没有则死马当活马医
        if (rest.length === 0) {
          songloft.log.warn(`[MusicCommandService] Candidate ${settled.candidate.source} URL unhealthy, no fallback available, will try anyway`);
          return { candidate: settled.candidate, rest };
        }
        songloft.log.warn(`[MusicCommandService] Candidate ${settled.candidate.source} URL unhealthy, waiting for other sources`);
      }
      pending = rest;
    }

    return null;
  }

  /**
   * 检查候选歌曲的 URL 是否有效——只对**外部直链**做，防止过期链接推送给音箱。
   * 本地索引歌曲（local_index）与指向自家服务端的 URL 都直接放行。
   *
   * 这个函数以前恒定返回 false，是「响应优先总是播外部搜索结果」的直接原因
   * （songloft-org/songloft-plugin-miot#62）。三个坑按顺序记下来，别再踩回去：
   *
   * 1. 不要用 AbortController：QuickJS 沙盒里没有这个全局（宿主 polyfill 只提供 fetch /
   *    setTimeout / URL 等，见 internal/jsruntime/polyfill.go）。`new AbortController()` 会抛
   *    ReferenceError，被本函数的 catch 吞掉后**恒定返回 false**，于是并行搜歌里每个
   *    remote_song 候选都被判死，不做体检的外部搜索结果无条件胜出。改用
   *    X-Fetch-Timeout-Ms 头 + Promise.race，与 online_searcher.ts 的带超时 fetch 同一套写法。
   *
   * 2. 不要探测自家服务端的 URL。后端 MarshalJSON 对所有类型都输出相对路径
   *    `/api/v1/songs/{id}/play`，所以库里的歌**永远**走这一支，探它有两个害处：
   *    - 未缓存的网络歌曲上，`Range: bytes=0-0` 会命中服务端的 206 分支并触发
   *      `go onCacheMiss()`（internal/handlers/proxy.go:388），把整首歌后台下载完——
   *      哪怕这个候选最终落败、这首歌根本没播；
   *    - 竞速是 await 体检的，慢源会把整整 3 秒加到语音响应延迟上。
   *    自家服务端能不能出声，交给真正播放时判断（playCurrent 失败会返回 false）。
   *
   * 3. 若将来真要探测，探针必须走本机 API 地址（getHostAPIBaseUrl）而不是给音箱用的
   *    server_host——外网部署下后者是一次 hairpin NAT 出网回环，容易失败或超过预算。
   *    并且探针不能带 format=mp3 / normalize=1，那会让服务端为一次探针启动 ffmpeg 冷启动。
   */
  private async isCandidateUrlHealthy(candidate: SongSearchCandidate): Promise<boolean> {
    if (candidate.source !== 'remote_song') return true;

    return !!candidate.song.url && await this.probeDirectUrl(candidate.song.url, 3000);
  }

  private async probeDirectUrl(url: string, timeoutMs = URL_HEALTH_CHECK_TIMEOUT_MS): Promise<boolean> {
    if (!/^https?:\/\//i.test(url)) return true;
    const headers = { Range: 'bytes=0-0' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stream: HTTPStream | undefined;
    try {
      // 只读取响应头。源站忽略 Range 并返回 200 时也不需要下载整个响应体。
      stream = songloft.net?.httpStream?.(url, { method: 'GET', headers, timeoutMs });
      const resp = await Promise.race([
        stream?.response ?? fetch(url, {
          method: 'GET',
          headers: { ...headers, 'X-Fetch-Timeout-Ms': String(timeoutMs) },
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('probe timeout')), timeoutMs);
        }),
      ]);
      const ok = resp.status === 200 || resp.status === 206;
      if (!ok) {
        songloft.log.warn(`[MusicCommandService] 外部直链体检不通过 status=${resp.status}`);
      }
      return ok;
    } catch {
      songloft.log.warn('[MusicCommandService] 外部直链体检超时或请求失败');
      return false;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      void stream?.cancel().catch(() => {});
    }
  }

  private async findLocalSongCandidate(searchTerm: string): Promise<SongSearchCandidate | null> {
    if (!(await this.indexingManager.waitForReady(INDEX_READY_WAIT_MS))) {
      songloft.log.warn('[MusicCommandService] Song index not ready after wait, skip local search');
      return null;
    }

    songloft.log.info(`[MusicCommandService] Searching local song: "${searchTerm}"`);
    const threshold = normalizeSongMatchThreshold((await this.configManager.getConfig()).song_match_threshold);
    const deadline = Date.now() + VOICE_SEARCH_BUDGET_MS;
    const requested = this.localArtistTitle(searchTerm);
    this.traceSearch?.(`本地搜索：${searchTerm}`);
    const match = await this.indexingManager.findVoiceSong(searchTerm, threshold, deadline);
    if (match) {
      const title = match.source === 'local_index' ? match.loc.songTitle : match.song.title;
      const artist = match.source === 'local_index' ? match.loc.artist : match.song.artist;
      if (!requested || sameSongTitle(searchTerm, title) ||
          (matchesArtistCredit(requested.artist, artist) && songMatchScore(requested.title, title) >= threshold)) {
        this.traceSearch?.(`本地命中：${title} / ${artist}`);
        return match;
      }
    }

    // 原始标题优先。拆分“的”后分别验证歌手和歌名，所有变体共用同一个时间预算。
    for (const candidate of artistTitleQueries(searchTerm)) {
      if (Date.now() >= deadline) break;
      this.traceSearch?.(`原始查询未命中，拆分歌手：${candidate.artist}；歌名：${candidate.title}`);
      const query = `${candidate.title} ${candidate.artist}`;
      const result = await this.indexingManager.findVoiceSong(query, threshold, deadline);
      if (!result) continue;

      const title = result.source === 'local_index' ? result.loc.songTitle : result.song.title;
      const artist = result.source === 'local_index' ? result.loc.artist : result.song.artist;
      if (songMatchScore(candidate.title, title, '') < threshold ||
          songMatchScore(candidate.artist, '', artist) < threshold) continue;
      this.traceSearch?.(`本地命中：${title} / ${artist}`);
      return { ...result, searchTerm: query, matchScore: songMatchScore(query, title, artist) };
    }
    this.traceSearch?.('本地曲库未命中');
    return null;
  }

  private async findExternalSongCandidate(
    songName: string,
    hint: SearchHint | null,
    context?: SongSearchContext,
    options: { artist?: string; literalTitle?: string; shouldRewrite?: () => Promise<boolean> } = {},
  ): Promise<SongSearchCandidate | null> {
    if (!(await this.onlineSearcher.isExternalSearchConfigured())) {
      songloft.log.info('[MusicCommandService] External search not configured, skip online search');
      return null;
    }

    const current = context?.current ?? this.isVoiceRequestCurrent ?? (() => true);
    const config = await this.configManager.getConfig();
    const threshold = normalizeSongMatchThreshold(config.song_match_threshold);
    if (!current()) return null;
    const scores = new Map<OnlineSearchResult, number>();
    const search = (keyword: string, searchHint: SearchHint | null, rewritten: boolean) => {
      const sourceTimeout = config.external_search_timeout > 0 ? config.external_search_timeout * 1000 : 6000;
      const probeDeadline = Date.now() + sourceTimeout + URL_HEALTH_CHECK_TIMEOUT_MS;
      return this.onlineSearcher.searchWithStatus(keyword, searchHint, async (song, best) => {
        if (!current()) return false;
        const requiredArtist = options.artist || hint?.artist || searchHint?.artist;
        const literalMatch = options.literalTitle && sameSongTitle(options.literalTitle, song.title);
        if (requiredArtist && !literalMatch && !matchesArtistCredit(requiredArtist, song.artist || '')) return false;

        if (searchHint) {
          const query = searchHint.artist ? `${searchHint.artist} ${searchHint.title}` : searchHint.title;
          const score = songMatchScore(query, song.title, song.artist);
          const checkedScore = rewritten || requiredArtist ? songMatchScore(searchHint.title, song.title) : score;
          const themeMatch = best && !rewritten && !requiredArtist && THEME_QUERY.test(songName + ' ' + searchHint.title);
          if (!themeMatch && (checkedScore <= 0 || checkedScore < threshold)) return false;
          scores.set(song, themeMatch ? Math.max(score, threshold) : score);
        }
        const url = typeof song.url === 'string' ? song.url.trim() : '';
        const pluginSource = !!song.plugin_entry_path && !!song.source_data;
        // 入库后由宿主解析插件音源，搜索响应里的 URL 可能只是临时地址。
        if (pluginSource && (!config.external_search_no_import || !url)) return current();
        const timeoutMs = Math.min(URL_HEALTH_CHECK_TIMEOUT_MS, probeDeadline - Date.now());
        return !!url && timeoutMs > 0 && await this.probeDirectUrl(url, timeoutMs) && current();
      }, current);
    };

    this.traceSearch?.(`进入在线搜索：${songName}（按搜索优先级或本地未命中）`);
    let result = await search(songName, hint, false);
    if (result === 'miss' && hint && context && current() &&
        (!options.shouldRewrite || await options.shouldRewrite()) && current()) {
      const aiConfig = await this.configManager.getAIConfig();
      const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, '');
      const rewrite = aiConfig.enabled
        ? await this.aiAnalyzer.rewriteSongSearch(context.query, aiConfig, current, context.scope)
        : null;
      if (rewrite && current() && normalize(rewrite.keyword) !== normalize(songName)) {
        this.traceSearch?.(`AI 改写搜索词：${rewrite.keyword}`);
        result = await search(rewrite.keyword, { title: rewrite.title, artist: hint.artist || rewrite.artist }, true);
      }
    }
    if (typeof result === 'string' || !current()) return null;
    return { source: 'external_search', song: result.song, matchScore: scores.get(result.song) };
  }

  private async playSongCandidate(
    candidate: SongSearchCandidate,
    pm: PlaylistManager,
    searchTerm: string,
    requestedSongName: string,
    accountId: string,
    deviceId: string,
  ): Promise<PlayedSong | null> {
    const current = this.isVoiceRequestCurrent;
    if (current?.() === false) return null;
    pm.setAnnounceOnSongChange(true);

    switch (candidate.source) {
      case 'local_index': {
        const playedLoc = await this.playIndexedSong(candidate.loc, pm, candidate.searchTerm ?? searchTerm, requestedSongName);
        return playedLoc ? this.playedSongFromLocation(playedLoc) : null;
      }
      case 'remote_song': {
        const played = await this.playStandaloneSong(candidate.song, pm);
        return played ? {
          songId: candidate.song.id,
          songName: candidate.song.title,
          artist: candidate.song.artist,
        } : null;
      }
      case 'external_search': {
        // 外部搜索播放成功后，由 playSearchResult 增量把这首歌加入索引（见 addImportedSong），
        // 后续可直接本地命中，无需为一首独立远程歌曲重建全部歌单缓存。
        // 传入 pm：若已配置导入歌单，接管为完整歌单播放，播完自动续播（issue #53）。
        const played = await this.onlineSearcher.playSearchResult(
          candidate.song, accountId, deviceId, this.minaService, this.indexingManager, pm, current,
        );
        return played ? {
          songName: candidate.song.title,
          artist: candidate.song.artist || '',
        } : null;
      }
    }
  }

  private playedSongFromLocation(loc: SongLocation): PlayedSong {
    return {
      songId: loc.songId,
      songName: loc.songTitle,
      artist: loc.artist,
      playlistId: loc.playlistId,
      playlistName: loc.playlistName,
      songIndex: loc.songIndex,
    };
  }

  /**
   * 播放一首独立歌曲（不在任何歌单里）。
   *
   * 交给 PlaylistManager 建立「点播歌曲在前」的临时歌手列表——playCurrent 已经把
   * 「读 config 拿 force_mp3/normalize → 构 URL → 分组扇出 → 注册切歌定时器 → 预热 → 更新
   * 播放状态」全做了。旧实现手写直推，漏掉 force_mp3 后音箱拿到不能解码的流就亮灯不出声
   * （songloft-org/songloft-plugin-miot#62），也不注册定时器、网页端看不到在播什么。
   */
  private async playStandaloneSong(
    standalone: StandaloneSongCandidate,
    pm: PlaylistManager,
  ): Promise<boolean> {
    const ok = await pm.playStandaloneSong(standalone as any, this.indexingManager);
    if (!ok) {
      songloft.log.error('[MusicCommandService] Failed to play standalone song: ' + standalone.title + ' - ' + standalone.artist);
      return false;
    }

    songloft.log.info(`[MusicCommandService] 独立歌曲接入临时歌手队列: "${standalone.title}" - ${standalone.artist} id=${standalone.id} type=${standalone.type}`);
    return true;
  }

  private async playIndexedSong(
    loc: SongLocation,
    pm: PlaylistManager,
    searchTerm: string,
    requestedSongName: string,
  ): Promise<SongLocation | null> {
    songloft.log.info(`[MusicCommandService] Matched song: ${loc.songTitle} - ${loc.artist} playlist="${loc.playlistName}" playlistId=${loc.playlistId} songIndex=${loc.songIndex}`);

    // 按 songId 定位播放：songIndex 来自缓存快照，歌单增删歌曲后会错位（#420）；
    // songId 是稳定标识，playPlaylistFromSong 在重新加载歌单后按 ID 精确定位。
    const ok = loc.songId
      ? await pm.playPlaylistFromSong(loc.playlistId, loc.songId, undefined, loc.songIndex)
      : await pm.play(loc.playlistId, loc.songIndex);
    if (ok) {
      songloft.log.info(`[MusicCommandService] Play song success: ${loc.songTitle} playlist="${loc.playlistName}" index=${loc.songIndex}`);
      return loc;
    }

    // 播放失败且因歌单 ID 已失效（扫描后 auto-create 歌单 ID 变化）：刷新索引后重试一次
    if (pm.isLastPlayNotFound()) {
      songloft.log.warn(`[MusicCommandService] Stale playlist ID ${loc.playlistId}, refreshing index and retrying`);
      await this.indexingManager.refresh();
      const threshold = normalizeSongMatchThreshold((await this.configManager.getConfig()).song_match_threshold);
      const newLoc = await this.indexingManager.findSongByName(searchTerm, threshold);
      if (newLoc) {
        songloft.log.info(`[MusicCommandService] Re-matched after refresh: ${newLoc.songTitle} playlist="${newLoc.playlistName}" playlistId=${newLoc.playlistId} songIndex=${newLoc.songIndex}`);
        const retryOk = newLoc.songId
          ? await pm.playPlaylistFromSong(newLoc.playlistId, newLoc.songId, undefined, newLoc.songIndex)
          : await pm.play(newLoc.playlistId, newLoc.songIndex);
        if (retryOk) {
          songloft.log.info(`[MusicCommandService] Retry play song success: ${newLoc.songTitle}`);
          return newLoc;
        }
      }
      songloft.log.error(`[MusicCommandService] Retry play song failed after index refresh: ${requestedSongName}`);
      return null;
    }

    songloft.log.error(`[MusicCommandService] Play song failed: ${loc.songTitle}`);
    return null;
  }

  /**
   * 执行设置播放模式
   * @param modeParam - 播放模式参数（来自 command.param 或 argument）
   */
  private async executeSetPlayMode(accountId: string, deviceId: string, modeParam: string): Promise<void> {
    if (!modeParam) {
      songloft.log.warn('[MusicCommandService] Set play mode: missing mode param');
      return;
    }

    // 尝试从参数中提取播放模式
    const modeMap: Record<string, PlayMode> = {
      '顺序': 'order',
      '顺序播放': 'order',
      '随机': 'random',
      '随机播放': 'random',
      '单曲循环': 'single',
      '单曲': 'single',
      '单曲播放': 'singlePlay',
      '只播放这首': 'singlePlay',
      '播完这首停止': 'singlePlay',
      '列表循环': 'loop',
      '循环': 'loop',
      'order': 'order',
      'random': 'random',
      'single': 'single',
      'singlePlay': 'singlePlay',
      'single_play': 'singlePlay',
      'loop': 'loop',
    };

    const playMode = modeMap[modeParam];
    if (!playMode) {
      songloft.log.warn(`[MusicCommandService] Unknown play mode: ${modeParam}`);
      return;
    }

    // 用 getOrCreate 解析到（分组则为共享）manager，保证分组下模式落到共享 manager 及其主设备配置，
    // 不会误写到非主成员的配置而丢失。
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);
    await pm.setPlayMode(playMode);


    songloft.log.info(`[MusicCommandService] Play mode set to: ${playMode}`);
  }

  /**
   * 音量口令后等固件把音量落定再读回的时间。
   *
   * 对话记录本身已比用户说话晚 1~2 秒（实测 addMessage 比 ts 晚约 1.3s），加上这一拍基本能保证
   * 读到的是小爱调整后的值。万一读早了也只是这一轮缓存偏旧，4 秒后 /mina/status 穿透会自我纠正。
   */
  private static readonly VOLUME_SETTLE_MS = 800;

  /**
   * 处理音量口令：**不下发音量，只读回设备真实值**。
   *
   * 「大声/小声一点」「音量调到 X」这类口令小爱固件原生就会处理（f81e0fe 把音量从 AI 分析里
   * 摘掉时已经认定「音响本身可实现」，只是规则匹配这条漏了）。插件再算一次 ±10 下发 player_set_volume
   * 就成了同一条口令调两次音量，用户听到小爱播报 15% 而界面显示插件自己算出的 25%
   * ——因为旧实现把**目标值**而非设备真实值写进了状态缓存并锁定 10 秒
   * （songloft-org/songloft-plugin-miot#61 问题 2）。这条多余的 player_set_volume 同时也是
   * 「调音量后静音」的触发点之一（同 issue 问题 3）。
   *
   * 分组仍需显式对齐：固件只调了听到口令的那台，组内其他成员靠 fanOutSetVolume 跟上。
   *
   * @param param - 音量方向："absolute"|"up"|"down"（保留入参用于日志，行为已不依赖它）
   * @param argument - 口令关键词后的文本（同上，仅日志）
   */
  private async executeSetVolume(accountId: string, deviceId: string, param: string, argument: string): Promise<void> {
    await new Promise(r => setTimeout(r, MusicCommandService.VOLUME_SETTLE_MS));

    const volume = await this.minaService.syncVolumeFromDevice(accountId, deviceId);
    if (volume < 0) {
      songloft.log.warn(`[MusicCommandService] Volume command handled by 小爱, but reading it back failed (param=${param} argument="${argument}")`);
      return;
    }

    // 读回值就是设备真相，不需要 lockVolume 去挡云端「旧值」——那把锁是为了保护
    // 「插件刚下发、云端还没同步」的窗口，现在没有下发这一步了。
    updateDeviceStatusCache(accountId, deviceId, { volume });
    await this.groupCoordinator?.fanOutSetVolume(accountId, deviceId, volume);
    songloft.log.info(`[MusicCommandService] Volume synced from device: ${volume} (handled by 小爱, not re-applied; param=${param})`);
  }

  /**
   * 执行下一首
   */
  private async executeNext(accountId: string, deviceId: string): Promise<void> {
    this.cancelPendingResume(accountId, deviceId);
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);
    // 设备回拨检测到「下一首」时已经推进过一次；迟到的云端口令不能再跳一首。
    // 只在刚自动推进过的短窗口内消费，且只消费一次。
    if (pm.consumeVoiceRestartAdvance?.()) {
      songloft.log.info('[MusicCommandService] Next song already applied by device restart detection, skipping late command');
      return;
    }
    pm.setAnnounceOnSongChange(true);
    const ok = await pm.next();
    if (ok) {
      songloft.log.info(`[MusicCommandService] Next song success`);
    } else {
      songloft.log.warn(`[MusicCommandService] Next song failed or no next`);
    }
  }

  /**
   * 执行上一首
   */
  private async executePrevious(accountId: string, deviceId: string): Promise<void> {
    this.cancelPendingResume(accountId, deviceId);
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);
    pm.setAnnounceOnSongChange(true);
    const ok = await pm.previous();
    if (ok) {
      songloft.log.info(`[MusicCommandService] Previous song success`);
    } else {
      songloft.log.warn(`[MusicCommandService] Previous song failed or no previous`);
    }
  }

  /**
   * 执行停止播放
   */
  private async executeStop(accountId: string, deviceId: string): Promise<void> {
    this.cancelPendingResume(accountId, deviceId);
    // 主动停止时清除 sleep timer
    this.cancelSleepTimer(accountId, deviceId);
    const pm = await this.playlistManagerMap.getOrCreate(accountId, deviceId);
    await pm.stop();
    songloft.log.info(`[MusicCommandService] Playback stopped`);
  }

  /**
   * 恢复播放：paused/playing(voice suspended) 走 resumePlayback，
   * stopped 且有歌单走 playCurrent 重推当前歌曲（与 POST /player/toggle 同策略）。
   */
  private async executeResume(accountId: string, deviceId: string): Promise<void> {
    this.cancelPendingResume(accountId, deviceId);
    const pm = this.playlistManagerMap.get(accountId, deviceId);
    if (!pm || !pm.hasPlaylist()) {
      songloft.log.warn('[MusicCommandService] Resume: no playlist loaded');
      await this.minaService.textToSpeech(accountId, deviceId, '没有正在播放的内容');
      return;
    }

    const status = pm.getStatus();

    if (status.state === 'paused' || status.state === 'playing') {
      const ok = await pm.resumePlayback();
      if (ok) {
        songloft.log.info('[MusicCommandService] Playback resumed');
        return;
      }
    }

    if (status.state === 'stopped' || status.state === 'paused') {
      pm.setAnnounceOnSongChange(false);
      const position = status.state === 'stopped'
        ? await pm.getSavedPositionForCurrentSong()
        : 0;
      const ok = await pm.replayCurrent(position);
      if (ok) {
        songloft.log.info('[MusicCommandService] Playback restarted from current song');
        return;
      }
    }

    songloft.log.warn('[MusicCommandService] Resume failed');
    await this.minaService.textToSpeech(accountId, deviceId, '恢复播放失败');
  }

  /**
   * 执行收藏/取消收藏当前歌曲
   */
  private async executeFavorite(accountId: string, deviceId: string, action: string, current?: () => boolean): Promise<void> {
    const pm = this.playlistManagerMap.get(accountId, deviceId);
    const song = pm?.getCurrentSong();
    if (!song) {
      songloft.log.warn('[MusicCommandService] Favorite: no song playing');
      await this.minaService.textToSpeech(accountId, deviceId, '当前没有播放歌曲');
      return;
    }

    try {
      const playlists = await songloft.playlists.list();
      if (current?.() === false) return;
      const favPlaylist = findFavoritesPlaylist(playlists);
      if (!favPlaylist) {
        songloft.log.warn('[MusicCommandService] Favorite: built-in favorites playlist not found');
        await this.minaService.textToSpeech(accountId, deviceId, '未找到收藏歌单');
        return;
      }

      const songTitle = song.title || '未知歌曲';
      if (action === 'remove') {
        await songloft.playlists.removeSongs(favPlaylist.id, [song.id]);
        songloft.log.info(`[MusicCommandService] Unfavorited: ${songTitle} (id=${song.id})`);
        await this.minaService.textToSpeech(accountId, deviceId, `已取消收藏${songTitle}`);
      } else {
        await songloft.playlists.addSongs(favPlaylist.id, [song.id]);
        songloft.log.info(`[MusicCommandService] Favorited: ${songTitle} (id=${song.id})`);
        await this.minaService.textToSpeech(accountId, deviceId, `已收藏${songTitle}`);
      }
    } catch (e) {
      if (current?.() === false) return;
      songloft.log.error(`[MusicCommandService] Favorite failed: ${String(e)}`);
      await this.minaService.textToSpeech(accountId, deviceId, '收藏操作失败');
    }
  }

  /** 关闭整点续播配置后，立即作废所有设备的恢复任务。 */
  cancelHourlyResumes(): void {
    this.playlistManagerMap.cancelHourlyResumes();
  }

  private voiceResume?: VoiceResumeCoordinator;
  private getVoiceResume(): VoiceResumeCoordinator {
    return this.voiceResume ||= new VoiceResumeCoordinator(this.configManager, this.minaService, () => this.enabled);
  }
  cancelPendingResume(accountId?: string, deviceId?: string): void { this.getVoiceResume().cancel(accountId, deviceId); }
  private scheduleSmartResume(pm: PlaylistManager, accountId: string, deviceId: string): void { this.getVoiceResume().schedule(pm, accountId, deviceId); }

  /**
   * 搜索前打断音箱正在播报的语音，可选播 TTS 提示
   */
  private async interruptBroadcast(accountId: string, deviceId: string): Promise<void> {
    songloft.log.info('[MusicCommandService] Interrupting speaker broadcast before search');
    try {
      await this.minaService.stopPlay(accountId, deviceId);
    } catch (e) {
      songloft.log.warn('[MusicCommandService] Failed to interrupt broadcast: ' + String(e));
    }

    const config = await this.configManager.getConfig();
    if (config.interrupt_tts_hint_enabled) {
      const text = config.interrupt_tts_hint_text || '正在搜索，请稍候';
      try {
        await new Promise(resolve => setTimeout(resolve, 300));
        await this.minaService.textToSpeech(accountId, deviceId, text);
      } catch (e) {
        songloft.log.warn('[MusicCommandService] Failed to play TTS hint: ' + String(e));
      }
    }
  }

  // ===== 辅助方法 =====

  /**
   * 从设备ID反查 accountId
   * 遍历所有账号的设备列表，找到包含该 deviceId 的账号
   */
  private async findAccountForDevice(deviceId: string): Promise<string | null> {
    const accounts = await this.accountManager.getAccounts();
    for (const acc of accounts) {
      const devices = await this.configManager.getDevices(acc.id);
      if (devices.some(d => d.device_id === deviceId)) {
        return acc.id;
      }
    }
    return null;
  }

  // ===== SleepTimer 相关方法 =====

  /** 播报前保护当前流，播报后交给现有协调器确认续播。 */
  private async withVoiceFeedbackResume(accountId: string, deviceId: string, execute: () => Promise<void>, current?: () => boolean): Promise<void> {
    if (current?.() === false) return;
    const pm = this.playlistManagerMap.get(accountId, deviceId);
    const wasPlaying = pm?.isPlaying() ?? false;
    if (wasPlaying) pm!.suspendForVoiceInteraction();
    const revision = wasPlaying ? pm!.getPlaybackRevision() : undefined;
    try {
      await execute();
    } finally {
      // 到期停止、新暂停/切歌或新对话优先；TTS 失败仍需恢复被唤醒打断的歌曲。
      if (wasPlaying && pm && this.enabled && current?.() !== false && pm.isPlaying() && pm.getPlaybackRevision() === revision) {
        this.scheduleSmartResume(pm, accountId, deviceId);
      }
    }
  }

  private async confirmSleepTime(accountId: string, deviceId: string, minutes: number, nativeReply = ''): Promise<void> {
    // 只复用明确且参数相同的原生确认。复合时长、失败或不明回答仍由插件确认。
    const confirmed = nativeReply.trim().match(/^(?:好的?|没问题)[，,\s]*([0-9零一二两三四五六七八九十百千半个.]+(?:小时|分钟))后(?:我会|将会|将|会)?(?:自动)?(?:停止|暂停|关闭)播放[。！!\s]*$/);
    if (confirmed && parseTimeDuration(confirmed[1]) === minutes) {
      songloft.log.info('[MusicCommandService] [SleepTimer] Native confirmation matches; skipping duplicate TTS');
      return;
    }
    const desc = minutes >= 60
      ? (minutes % 60 === 0 ? `${minutes / 60}小时` : `${Math.floor(minutes / 60)}小时${minutes % 60}分钟`)
      : `${minutes}分钟`;
    await this.minaService.textToSpeech(accountId, deviceId, `好的，${desc}后将停止播放`);
  }

  private setupSleepTimer(accountId: string, deviceId: string, mode: 'time' | 'songs', value: number): void { this.setSleepTimer(accountId, deviceId, mode, value); }

  /**
   * 规则匹配路径：从原始 query 中提取时间/曲目参数并设置定时器
   * @param query 原始语音文本（如 "30分钟后停止播放"、"再听3首后停"）
   */
  private async executeSleepTimer(query: string, accountId: string, deviceId: string, nativeReply?: string): Promise<void> {
    const mode = detectSleepTimerMode(query);
    if (!mode) {
      songloft.log.warn(`[MusicCommandService] [SleepTimer] 无法识别定时模式 query="${query}"`);
      await this.minaService.textToSpeech(accountId, deviceId, '抱歉，无法识别定时时间');
      return;
    }

    if (mode === 'songs') {
      const count = parseSongsCount(query);
      if (count <= 0) {
        songloft.log.warn(`[MusicCommandService] [SleepTimer] 无法解析曲目数 query="${query}"`);
        await this.minaService.textToSpeech(accountId, deviceId, '抱歉，无法识别曲目数');
        return;
      }
      this.setupSleepTimer(accountId, deviceId, 'songs', count);
      songloft.log.info(`[MusicCommandService] [SleepTimer] 设置曲目定时: ${count}首后停止`);
      await this.minaService.textToSpeech(accountId, deviceId, `好的，再播${count}首后将停止播放`);
    } else {
      const minutes = parseTimeDuration(query);
      if (minutes <= 0) {
        songloft.log.warn(`[MusicCommandService] [SleepTimer] 无法解析时间 query="${query}"`);
        await this.minaService.textToSpeech(accountId, deviceId, '抱歉，无法识别定时时间');
        return;
      }
      this.setupSleepTimer(accountId, deviceId, 'time', minutes);
      songloft.log.info(`[MusicCommandService] [SleepTimer] 设置时间定时: ${minutes}分钟后停止`);
      await this.confirmSleepTime(accountId, deviceId, minutes, nativeReply);
    }
  }

  /**
   * AI 分析路径：从 AI 结果中提取参数并设置定时器
   */
  private async executeSleepTimerFromAI(result: AIAnalysisResult, accountId: string, deviceId: string, nativeReply?: string): Promise<void> {
    const { duration, songs_count } = result.params;

    if (songs_count && songs_count > 0) {
      this.setupSleepTimer(accountId, deviceId, 'songs', songs_count);
      songloft.log.info(`[MusicCommandService] [SleepTimer] [AI] 设置曲目定时: ${songs_count}首后停止`);
      await this.minaService.textToSpeech(accountId, deviceId, `好的，再播${songs_count}首后将停止播放`);
    } else if (duration && duration > 0) {
      this.setupSleepTimer(accountId, deviceId, 'time', duration);
      songloft.log.info(`[MusicCommandService] [SleepTimer] [AI] 设置时间定时: ${duration}分钟后停止`);
      await this.confirmSleepTime(accountId, deviceId, duration, nativeReply);
    } else {
      songloft.log.warn(`[MusicCommandService] [SleepTimer] [AI] 参数无效: ${JSON.stringify(result.params)}`);
      await this.minaService.textToSpeech(accountId, deviceId, '抱歉，无法识别定时时间');
    }
  }

  /**
   * 取消定时器
   */
  private async executeCancelSleepTimer(accountId: string, deviceId: string): Promise<void> {
    if (this.cancelSleepTimer(accountId, deviceId)) {
      songloft.log.info(`[MusicCommandService] [SleepTimer] 已取消定时停止`);
      await this.minaService.textToSpeech(accountId, deviceId, '已取消定时停止');
    } else {
      await this.minaService.textToSpeech(accountId, deviceId, '当前没有定时任务');
    }
  }

  /**
   * 查询定时器剩余
   */
  private async executeQuerySleepTimer(accountId: string, deviceId: string): Promise<void> {
    const state = this.getSleepTimers().get(accountId, deviceId);
    if (state.active) {
      const text = formatRemaining({ ...state, mode: state.mode as 'time' | 'songs', startedAt: 0 });
      await this.minaService.textToSpeech(accountId, deviceId, text);
    } else {
      await this.minaService.textToSpeech(accountId, deviceId, '当前没有定时任务');
    }
  }

}

// extractNumber / parseChineseNumber 随 executeSetVolume 改为「只读回不下发」一并删除：
// 它们唯一的用途是从「音量调到五十/百分之五十」里解析目标值，而现在目标值由小爱固件自己决定，
// 插件不再需要理解口令里的数字（含 songloft-org/songloft#166 那个「百分之X」被解析成 100 的修复）。
// 若将来发现某型号固件确实不原生处理音量、需要插件兜底下发，从 git 历史取回即可。
