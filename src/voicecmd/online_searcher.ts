// MIoT 智能音箱插件 - 在线歌曲搜索器
// 当本地索引找不到歌曲时，调用用户配置的外部搜索 API 搜索并推送到音箱

/// <reference types="@songloft/plugin-sdk" />

import { MinaService } from '../service/service';
import { getHostAPIBaseUrl, getHostBaseUrl } from '../utils/http';
import { URLBuilder, playbackOptionsOf } from '../player/url_builder';
import { ConfigManager } from '../config/manager';
import { IndexingManager } from '../indexing/manager';
import { GroupCoordinator } from '../group/coordinator';
import type { ExternalSearchSource } from '../types';
import type { PlaylistManager } from '../player/manager';

/**
 * 直链里的临时签名/鉴权参数名（小写）。命中即视为「签名链」：音箱端直连这些 CDN 常失败，
 * 需服务端 /api/v1/proxy 代拉。覆盖常见音源签名参数，新增音源只需往这里加名字。
 * 注意不放通用无意义参数（如 t/ts/_），避免误伤带普通时间戳的可直连裸链。
 */
const SIGNED_URL_PARAMS = new Set([
  'vkey', 'guid', 'authkey', 'auth_key', 'token', 'accesstoken', 'access_token',
  'sign', 'signature', 'secretkey', 'secret_key', 'uin',
  'expires', 'expire', 'expiretime', 'expire_time', 'deadline',
  'x-cos-security-token', 'x-amz-security-token', 'temp-token', 'tempkey',
]);

// 外部搜索 API 请求体
interface SearchOneRequest {
  keyword: string;
  hint?: { title?: string; artist?: string; duration?: number };
  quality?: string;
}

export type SearchHint = NonNullable<SearchOneRequest['hint']> & { title: string };

// 外部搜索 API 成功响应 data（provider 中立，不解读内部字段）
export interface OnlineSearchResult {
  title: string;
  artist: string;
  album?: string;
  duration?: number;
  cover_url?: string;
  url?: string;                                      // 直链型 provider 提供
  plugin_entry_path?: string;                        // provider 自身 entryPath；缺省纯外链
  source_data?: string | Record<string, unknown>;   // 不透明；对象则由 MIoT 序列化
  dedup_key?: string;
  lyric?: string;
  lyric_source?: string;
}

// 外部搜索 API 响应
interface SearchOneResponse {
  code: number;
  msg: string;
  data: OnlineSearchResult | null;
}

type SearchOutcome = { song: OnlineSearchResult; best: boolean; fallback?: () => Promise<SearchOutcome> } | 'miss' | 'unavailable';

// songloft /api/v1/songs/remote 请求体（provider 中立）
interface RemoteSongItem {
  title: string;
  artist: string;
  album: string;
  cover_url: string;
  duration: number;
  url: string;               // 直链型 provider 有；解析型为空
  plugin_entry_path: string; // provider 自身 entryPath；缺省 '' 表示纯外链
  source_data: string;
  dedup_key: string;
  lyric?: string;
  lyric_source?: string;
}

// songloft /api/v1/songs/remote 响应
interface RemoteSongsResponse {
  count: number;
  songs: Array<{
    id: number;
    type: string;
    title: string;
    artist: string;
    album: string;
    duration: number;
    url: string;
    cover_url: string;
    plugin_entry_path: string;
    source_data: string;
    dedup_key: string;
  }>;
}

/**
 * 在线歌曲搜索器
 * 调用用户配置的外部搜索 API，原样传递提供方的 source_data。
 */
export class OnlineSearcher {
  private configManager: ConfigManager;
  private groupCoordinator?: GroupCoordinator;

  constructor(configManager: ConfigManager, groupCoordinator?: GroupCoordinator) {
    this.configManager = configManager;
    this.groupCoordinator = groupCoordinator;
  }

  /**
   * 检查是否配置了外部搜索源（总开关开启且至少有一个启用且有 url 的源）
   */
  async isExternalSearchConfigured(): Promise<boolean> {
    const sources = await this.getEnabledSources();
    return sources.length > 0;
  }

  /**
   * 获取当前生效的外部搜索源列表（总开关关闭返回空；数组顺序即优先级）
   */
  private async getEnabledSources(): Promise<ExternalSearchSource[]> {
    const config = await this.configManager.getConfig();
    if (!config.external_search_enabled) return [];
    return config.external_search_sources.filter((s) => s.enabled && (s.url || '').trim() !== '');
  }

  /**
   * 解析单个源的完整地址
   * 支持两种输入：
   * 1. 完整 URL（以 http:// 或 https:// 开头）直接返回
   * 2. 相对路径（以 / 开头）拼接宿主 loopback 地址（调用其他已安装插件）
   */
  private async resolveSourceUrl(source: ExternalSearchSource): Promise<string> {
    const searchUrl = (source.url || '').trim();
    if (!searchUrl) return '';
    if (searchUrl.startsWith('http://') || searchUrl.startsWith('https://')) {
      return searchUrl;
    }
    // 相对路径 = 内部插件/宿主接口，走 loopback API 地址（避免 hairpin NAT）
    const host = await getHostAPIBaseUrl();
    return host + searchUrl;
  }

  /**
   * 解析单个源的认证 Token
   * 源自定义的 token 优先，否则使用插件 token
   */
  private async resolveSourceToken(source: ExternalSearchSource): Promise<string> {
    const userToken = (source.token || '').trim();
    if (userToken) {
      return userToken;
    }
    const pluginToken = await songloft.plugin.getToken();
    return `Bearer ${pluginToken}`;
  }

  /**
   * 判断直链是否音箱可直接播放。音箱（player_play_url）只可靠播放 mp3；
   * webm/opus/ogg/flac/mka/mkv/m4a/wav 等需经 songloft 转码代理（/proxy/transcode）。
   * 判据：URL 的 mime 查询参数（youtube CDN 带 mime=audio/webm）优先，否则看扩展名。
   */
  private isSpeakerPlayableUrl(rawUrl: string): boolean {
    let u: URL;
    try {
      u = new URL(rawUrl);
    } catch {
      return false;
    }
    const mime = (u.searchParams.get('mime') || '').toLowerCase();
    if (mime === 'audio/mpeg' || mime === 'audio/mp3') return true;
    if (mime.startsWith('audio/')) return false; // webm/opus/ogg/flac/mp4/aac/mka 等
    const ext = (u.pathname.split('.').pop() || '').toLowerCase();
    return ext === 'mp3'; // 无 mime（如 go-music-dl 的 .mp3 直链）→ 仅 .mp3 直推
  }

  /**
   * 直链是否带临时签名/鉴权参数。签名 CDN 直链在插件侧能解析、但音箱端直连往往拉不到
   * （实测 status=2/position=0，与格式/会员无关），需交给服务端代拉。
   * 用「URL 含签名参数」而非音源别名做判据：同一音源不同 API 源返回的链形态不同（有的裸链可直连），
   * 且签名与否才是决定音箱能否直连的本质。
   */
  private hasSignedQuery(rawUrl: string): boolean {
    try {
      const u = new URL(rawUrl);
      for (const key of u.searchParams.keys()) {
        if (SIGNED_URL_PARAMS.has(key.toLowerCase())) return true;
      }
    } catch {
      // 解析不了的 URL 交给后续按格式判断，不在这里误判
    }
    return false;
  }

  /**
   * 解析 no-import 直推 URL，分三种情况：
   *   1. 格式不可播（webm/opus 等）→ /api/v1/proxy/transcode 服务端转码成 mp3；
   *   2. 格式可播（mp3）但带签名参数 → /api/v1/proxy 服务端纯转发（绕开音箱直连 CDN 失败）；
   *   3. 裸 mp3 无签名 → 原样直推。
   *
   * 用 server_host（音箱可达地址）而非 loopback 的 getHostAPIBaseUrl。access_token 必须是首个
   * 查询参数——部分音箱固件会把 URL 里的 & 替换为空格，导致后续参数被合并进 token 值
   * （见 url_builder.ts 同款处理）。URLSearchParams 按 set 顺序输出，故先 set access_token；
   * url 值会被自动 percent-encode，签名直链里的 & 不会污染参数分隔。
   */
  private async resolveDirectPushUrl(directUrl: string, duration?: number): Promise<string> {
    const playable = this.isSpeakerPlayableUrl(directUrl);
    const signed = this.hasSignedQuery(directUrl);
    // 裸、可播、无签名：直推，不额外绕服务端
    if (playable && !signed) return directUrl;

    const base = await getHostBaseUrl(); // 音箱可达地址（server_host），非 loopback 的 getHostAPIBaseUrl
    if (!base) {
      // server_host 未配：无法构造代理 URL，回退原样（签名链大概率播不出，但不构造坏 URL）
      songloft.log.warn('[OnlineSearcher] server_host 未配置，无法走服务端代理，原样直推（可能无法播放）');
      return directUrl;
    }
    const token = await songloft.plugin.getToken();
    const params = new URLSearchParams();
    params.set('access_token', token); // 必须第一
    params.set('url', directUrl);
    if (!playable) {
      // 格式不可解码：ffmpeg 实时转码（不入库不落盘）
      params.set('format', 'mp3');
      if (duration && duration > 0) params.set('duration', String(duration));
      return `${base}/api/v1/proxy/transcode?${params.toString()}`;
    }
    // 格式可播但带签名：服务端纯转发代拉（保 mp3 原样，不转码）
    return `${base}/api/v1/proxy?${params.toString()}`;
  }

  /**
   * 在线搜索歌曲：并发向所有启用源派发请求，但严格按列表顺序采纳结果
   * （源0 命中即用源0，否则看源1……）。仅返回候选，不导入也不播放。
   *
   * @param keyword       搜索关键词
   * @param hint         可选的歌曲提示（title/artist/duration）
   * @returns 搜索候选，全部未命中或请求失败返回 null
   */
  async search(
    keyword: string,
    hint: SearchHint | null,
  ): Promise<OnlineSearchResult | null> {
    const result = await this.searchWithStatus(keyword, hint);
    return typeof result === 'string' ? null : result.song;
  }

  async searchWithStatus(
    keyword: string,
    hint: SearchHint | null,
    accept?: (song: OnlineSearchResult, best: boolean) => Promise<boolean>,
    current = () => true,
  ): Promise<SearchOutcome> {
    // 保留正常词间空格；去空白变体仅在源明确未命中后尝试。
    const normalize = (value: string): string => value.replace(/\s+/g, ' ').trim();
    keyword = normalize(keyword);
    if (!keyword) return 'unavailable';
    hint = hint ? { ...hint, title: normalize(hint.title), ...(hint.artist !== undefined ? { artist: normalize(hint.artist) } : {}) } : null;
    const sources = await this.getEnabledSources();
    if (sources.length === 0) return 'unavailable';

    const config = await this.configManager.getConfig();
    const timeoutSec = config.external_search_timeout > 0 ? config.external_search_timeout : 6;
    const timeoutMs = timeoutSec * 1000;

    if (!current()) return 'unavailable';
    // 搜索并发发出，只为实际考察的候选占用宿主的 HTTP 流。
    const tasks = sources.map(source => this.searchOne(source, keyword, hint, timeoutMs, config.external_search_no_import, current));

    // 按优先级顺序消费。候选被拒和请求失败不能作为搜索词需要改写的证据。
    let missed = true;
    for (let i = 0; i < tasks.length; i++) {
      let result = await tasks[i];
      if (!current()) return 'unavailable';
      if (result === 'miss') continue;
      missed = false;
      while (typeof result !== 'string' && current()) {
        if (!accept || await accept(result.song, result.best).catch(() => false)) {
          if (!current()) return 'unavailable';
          songloft.log.info(`[OnlineSearcher] Hit from source[${i}] "${sources[i].name || sources[i].url}" for keyword: ${keyword}`);
          return result;
        }
        result = result.fallback && current() ? await result.fallback() : 'unavailable';
      }
    }
    songloft.log.warn('[OnlineSearcher] No source matched for keyword: ' + keyword);
    return missed ? 'miss' : 'unavailable';
  }

  /**
   * 向单个源搜索，所有查询共用最初的期限。
   */
  private async searchOne(
    source: ExternalSearchSource,
    keyword: string,
    hint: { title: string; artist?: string; duration?: number } | null,
    timeoutMs: number,
    noImport: boolean,
    current: () => boolean,
  ): Promise<SearchOutcome> {
    const reqBody: SearchOneRequest = {
      keyword,
      hint: hint || undefined,
      quality: '320k',
    };

    const compactBody: SearchOneRequest = {
      ...reqBody,
      keyword: keyword.replace(/\s+/g, ''),
      hint: hint ? {
        ...hint,
        title: hint.title.replace(/\s+/g, ''),
        ...(hint.artist !== undefined ? { artist: hint.artist.replace(/\s+/g, '') } : {}),
      } : undefined,
    };
    const hasVariant = JSON.stringify(compactBody) !== JSON.stringify(reqBody);
    const deadline = Date.now() + timeoutMs;
    const withinDeadline = async (request: (active: () => boolean) => Promise<SearchOutcome>): Promise<SearchOutcome> => {
      const remainingMs = deadline - Date.now();
      if (!current() || remainingMs <= 0) return 'unavailable';
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<SearchOutcome>(resolve => {
        timer = setTimeout(() => {
          finished = true;
          songloft.log.warn(`[OnlineSearcher] Search timeout (>${timeoutMs / 1000}s) keyword: ` + keyword);
          resolve('unavailable');
        }, remainingMs);
      });
      try {
        return await Promise.race([request(() => !finished && current()), timeout]);
      } catch {
        songloft.log.warn('[OnlineSearcher] Search request failed for keyword: ' + keyword);
        return 'unavailable';
      } finally {
        finished = true;
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    return withinDeadline(async active => {
      const baseUrl = await this.resolveSourceUrl(source);
      if (!baseUrl || !active()) return 'unavailable';
      const authToken = await this.resolveSourceToken(source);
      const lxbridgeTopone = /^(https?:\/\/[^?#]+\/neo-lxbridge\/api\/search\/)topone(?=[?#]|$)/;
      const bestPath = /^(https?:\/\/[^?#]+\/api\/search\/)best(?=[?#]|$)/;
      const useBest = lxbridgeTopone.test(baseUrl) || bestPath.test(baseUrl);
      const toponeUrl = baseUrl.replace(bestPath, '$1topone');
      const bestUrl = baseUrl.replace(lxbridgeTopone, '$1best');

      const fetchCandidate = async (url: string, body: SearchOneRequest, best: boolean, canRequest: () => boolean): Promise<SearchOutcome> => {
        const remainingMs = deadline - Date.now();
        if (!canRequest() || remainingMs <= 0) return 'unavailable';
        const fetchResp = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: authToken,
            'X-Fetch-Timeout-Ms': String(remainingMs),
            ...(!noImport && { 'X-Songloft-Resolve-Url': 'false' }),
          },
          body: JSON.stringify(body),
        });
        if (!canRequest()) return 'unavailable';
        const notFound = fetchResp.status === 404;
        if (notFound && best) return 'miss';
        if (!notFound && (fetchResp.status < 200 || fetchResp.status >= 300)) return 'unavailable';
        let resp: SearchOneResponse | null;
        try {
          resp = JSON.parse(await fetchResp.text());
        } catch {
          songloft.log.warn('[OnlineSearcher] Invalid search response JSON');
          return 'unavailable';
        }
        if (!canRequest()) return 'unavailable';
        if (resp?.code === 404) return 'miss';
        if (notFound) return 'unavailable';
        if (resp?.code === 0 && resp.data == null) return 'miss';
        if (resp?.code === 0 && typeof resp.data?.title === 'string' && resp.data.title.trim() &&
            (resp.data.artist == null || typeof resp.data.artist === 'string')) {
          return { song: resp.data, best };
        }
        return 'unavailable';
      };

      const searchTopone = async (canRequest: () => boolean): Promise<SearchOutcome> => {
        const result = await fetchCandidate(toponeUrl, reqBody, false, canRequest);
        if (result !== 'miss' || !hasVariant) return result;
        songloft.log.info('[OnlineSearcher] Retrying whitespace-free keyword: ' + compactBody.keyword);
        return fetchCandidate(toponeUrl, compactBody, false, canRequest);
      };

      if (useBest) {
        const result = await fetchCandidate(bestUrl, reqBody, true, active).catch(() => 'unavailable' as const);
        if (typeof result !== 'string') return { ...result, fallback: () => withinDeadline(searchTopone) };
      }
      return searchTopone(active);
    });
  }

  /**
   * 将外部搜索候选导入到 Songloft，并推送到音箱播放。
   */
  async playSearchResult(
    song: OnlineSearchResult,
    accountId: string,
    deviceId: string,
    minaService: MinaService,
    indexingManager?: IndexingManager,
    pm?: PlaylistManager,
    current = () => true,
  ): Promise<boolean> {
    const config = await this.configManager.getConfig();
    if (!current()) return false;

    // 不入库直接播放：仅对「直链型」结果生效（song.url 是 http(s) 直链）。
    // 临时链接（签名 CDN 直链）入库后很快失效、堆成死条目，此模式趁链接新鲜时把原始 URL
    // 直接推给音箱（底层 player_play_url），跳过入库/追加歌单/加索引。
    // 解析型结果（url 为空、靠 plugin_entry_path 让宿主运行时解析）无法脱离曲库播放，回退到入库。
    const directUrl = (song.url || '').trim();
    const isDirectLink = directUrl.startsWith('http://') || directUrl.startsWith('https://');
    if (config.external_search_no_import) {
      if (isDirectLink) {
        // 音箱只可靠播放 mp3；webm/opus 等不可解码格式走 songloft 转码代理（songloft-org/songloft#394）
        const pushUrl = await this.resolveDirectPushUrl(directUrl, song.duration);
        if (!current()) return false;
        const transcoded = pushUrl !== directUrl;
        const songName = song.artist ? `${song.title}-${song.artist}` : song.title;
        songloft.log.info('[OnlineSearcher] [Diag] No-import direct push: songName="' + songName + '" url="' + pushUrl + '"' + (transcoded ? ' (transcoded)' : ''));
        if (pm && indexingManager) {
          // id=0 只存在于临时队列，不写曲库，也不对它发送已播放/收藏请求。
          return pm.playStandaloneSong({ ...song, id: 0, url: pushUrl, type: 'remote', duration: song.duration || 0 } as any, indexingManager);
        }
        const played = await (this.groupCoordinator || minaService).playURL(accountId, deviceId, pushUrl, {
          title: song.title,
          artist: song.artist,
        });
        if (!played) {
          songloft.log.error('[OnlineSearcher] No-import: failed to push URL to device: ' + pushUrl);
          return false;
        }
        songloft.log.info('[OnlineSearcher] Playing online song (no-import)' + (transcoded ? ' [transcoded]' : '') + ': ' + song.title + ' - ' + song.artist + ' url=' + pushUrl);
        return true;
      }
      songloft.log.info('[OnlineSearcher] No-import enabled but result is resolution-type (no direct url), falling back to import: ' + song.title);
    }

    // 同步导入到 songloft 数据库，直接拿到 songloft 分配的 id 和 url
    const imported = await this.importSong(song, current);
    if (!current()) return false;
    if (!imported) {
      songloft.log.error('[OnlineSearcher] Failed to import song, cannot play: ' + song.title);
      return false;
    }

    // 入库后追加到目标歌单（可选，由配置决定）
    const pid = (config.external_search_playlist_id || '').trim();
    let appendedPlaylistId: number | undefined;
    if (pid) {
      const pidNum = Number(pid);
      if (!Number.isInteger(pidNum) || pidNum <= 0) {
        songloft.log.warn(`[OnlineSearcher] 目标歌单 ID 无效，跳过追加: "${pid}"`);
      } else if (await this.appendSongToPlaylist(pidNum, imported.id)) {
        appendedPlaylistId = pidNum;
      } else {
        songloft.log.warn(`[OnlineSearcher] 追加歌单失败 playlist=${pidNum} song=${imported.id}，改为单曲播放`);
      }
    }
    if (!current()) return false;

    // 已追加到目标歌单且提供了播放管理器：接管为完整歌单播放，从这首新歌
    // 开始，播完后由 PlaylistManager 的切歌定时器自动续播歌单其余歌曲。
    // （直接 playURL 单曲推送不会注册切歌定时器，播完即停，见 issue #53）
    if (pm && appendedPlaylistId !== undefined) {
      const ok = await pm.playPlaylistFromSong(appendedPlaylistId, imported.id);
      if (!current()) return false;
      if (ok) {
        // 增量把这首独立远程歌曲加入内存索引，避免为一首歌重建全部歌单缓存。
        if (indexingManager) {
          indexingManager.addImportedSong(
            { id: imported.id, title: song.title, artist: song.artist, album: song.album },
            appendedPlaylistId,
          );
        }
        songloft.log.info(`[OnlineSearcher] Playing online song via playlist ${appendedPlaylistId} (auto-continue): ${song.title} - ${song.artist}`);
        return true;
      }
      songloft.log.warn(`[OnlineSearcher] Playlist takeover failed for playlist ${appendedPlaylistId}, falling back to single URL push`);
    }

    // 没有目标歌单时，导入歌曲与已入库的独立歌曲共用临时歌手队列。
    if (pm && indexingManager) {
      indexingManager.addImportedSong({ id: imported.id, title: song.title, artist: song.artist, album: song.album });
      let fullSong: any = { ...song, id: imported.id, url: imported.url, type: 'remote' };
      try {
        fullSong = await songloft.songs.getById(imported.id) || fullSong;
      } catch (e) {
        songloft.log.warn('[OnlineSearcher] Failed to read imported song detail: ' + String(e));
      }
      return current() && await pm.playStandaloneSong(fullSong, indexingManager);
    }

    // 用返回的 url 构造完整播放 URL（相对路径，URLBuilder 会拼接 server_host 和 token）。
    // 必须带上 force_mp3 / volume_normalize：直推路径漏了这些选项时，音箱会拿到不能解码的
    // 源格式流而亮灯不出声（songloft-org/songloft-plugin-miot#62）。
    const playUrl = await URLBuilder.buildSongURL({ id: imported.id, url: imported.url }, playbackOptionsOf(config));
    if (!current()) return false;
    if (!playUrl) {
      songloft.log.error('[OnlineSearcher] Failed to build URL for song id=' + imported.id);
      return false;
    }

    // 推送 URL 到音箱（传「歌名-歌手」供触屏歌词模式匹配曲库）
    const songName = song.artist ? `${song.title}-${song.artist}` : song.title;
    songloft.log.info('[OnlineSearcher] [Diag] Push to device: songName="' + songName + '" importedUrl="' + imported.url + '" playUrl="' + playUrl + '"');
    const played = await (this.groupCoordinator || minaService).playURL(accountId, deviceId, playUrl, {
      title: song.title,
      artist: song.artist,
    });
    if (!played) {
      songloft.log.error('[OnlineSearcher] Failed to push URL to device: ' + playUrl);
      return false;
    }

    // 增量把这首独立远程歌曲加入内存索引，避免为一首歌重建全部歌单缓存。
    if (indexingManager) {
      indexingManager.addImportedSong(
        { id: imported.id, title: song.title, artist: song.artist, album: song.album },
        appendedPlaylistId,
      );
    }

    songloft.log.info('[OnlineSearcher] Playing online song: ' + song.title + ' - ' + song.artist + ' url=' + playUrl);
    return true;
  }

  /**
   * 把导入的歌曲追加到目标歌单，只有确认写入成功才返回 true。
   *
   * 优先走宿主 SDK（songloft.playlists.addSongs，带插件权限并返回 added/skipped）；
   * SDK 不可用、报错或未写入时再尝试 HTTP 接口，且两条路径都校验结果。旧实现直接
   * fetch 且不看响应，接口失败时仍把目标歌单当成已追加去接管播放，导致歌曲没有进
   * 歌单、播放也落到单曲回退路径。
   */
  private async appendSongToPlaylist(playlistId: number, songId: number): Promise<boolean> {
    const playlists: any = songloft.playlists;
    if (playlists && typeof playlists.addSongs === 'function') {
      try {
        const result = await playlists.addSongs(playlistId, [songId]);
        const added = Number(result?.added) || 0;
        const skipped = Number(result?.skipped) || 0;
        if (added > 0) {
          songloft.log.info(`[OnlineSearcher] 已追加到歌单 playlist=${playlistId} song=${songId} added=${added} skipped=${skipped}`);
          return true;
        }
        // skipped 既可能是「已在歌单中」也可能是「类型不兼容」，必须回查歌单确认。
        if (await this.playlistContainsSong(playlistId, songId)) {
          songloft.log.info(`[OnlineSearcher] 歌曲已在目标歌单中 playlist=${playlistId} song=${songId} skipped=${skipped}`);
          return true;
        }
        songloft.log.warn(`[OnlineSearcher] 宿主 SDK 追加歌单未写入歌曲 playlist=${playlistId} song=${songId} result=${JSON.stringify(result)}，尝试 HTTP 接口`);
      } catch (e) {
        songloft.log.warn(`[OnlineSearcher] 宿主 SDK 追加歌单失败 playlist=${playlistId} song=${songId}: ${String(e)}，尝试 HTTP 接口`);
      }
    }
    try {
      const plToken = await songloft.plugin.getToken();
      const apiBase = await getHostAPIBaseUrl();
      const resp = await fetch(`${apiBase}/api/v1/playlists/${playlistId}/songs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${plToken}` },
        body: JSON.stringify({ song_ids: [songId] }),
      });
      if (resp && resp.ok === false) {
        const text = typeof resp.text === 'function' ? await resp.text().catch(() => '') : '';
        songloft.log.warn(`[OnlineSearcher] HTTP 追加歌单失败 playlist=${playlistId} song=${songId} status=${resp.status} body=${String(text).slice(0, 200)}`);
        return false;
      }
      let bodyText = '';
      try {
        if (resp && typeof resp.text === 'function') bodyText = await resp.text();
      } catch {}
      if (await this.playlistContainsSong(playlistId, songId)) {
        songloft.log.info(`[OnlineSearcher] 已通过 HTTP 追加到歌单 playlist=${playlistId} song=${songId}`);
        return true;
      }
      if (bodyText) {
        try {
          const parsed = JSON.parse(bodyText);
          if (Number(parsed?.added) > 0) {
            songloft.log.info(`[OnlineSearcher] 已通过 HTTP 追加到歌单 playlist=${playlistId} song=${songId} added=${parsed.added}`);
            return true;
          }
          songloft.log.warn(`[OnlineSearcher] HTTP 追加歌单未写入歌曲 playlist=${playlistId} song=${songId} body=${bodyText.slice(0, 200)}`);
          return false;
        } catch {
          // 非 JSON 响应体继续按 2xx 成功处理
        }
      }
      songloft.log.info(`[OnlineSearcher] HTTP 追加歌单返回成功 playlist=${playlistId} song=${songId} status=${resp?.status}`);
      return true;
    } catch (e) {
      songloft.log.warn(`[OnlineSearcher] HTTP 追加歌单失败 playlist=${playlistId} song=${songId}: ${String(e)}`);
      return false;
    }
  }

  private async playlistContainsSong(playlistId: number, songId: number): Promise<boolean> {
    try {
      const songs = await songloft.playlists.getSongs(playlistId, { limit: 100000 } as any);
      return Array.isArray(songs) && songs.some((song: any) => Number(song?.id) === songId);
    } catch (e) {
      songloft.log.warn(`[OnlineSearcher] 回查目标歌单失败 playlist=${playlistId}: ${String(e)}`);
      return false;
    }
  }

  /**
   * 在线搜索歌曲并推送到音箱播放，同时导入到本地数据库
   *
   * @param keyword       搜索关键词
   * @param hint         可选的歌曲提示（title/artist/duration）
   * @param accountId    平台账号ID
   * @param deviceId     设备ID
   * @param minaService  MinaService 实例（用于推送URL）
   * @returns 是否成功推送播放
   */
  async searchAndPlay(
    keyword: string,
    hint: { title: string; artist?: string; duration?: number } | null,
    accountId: string,
    deviceId: string,
    minaService: MinaService,
  ): Promise<boolean> {
    const song = await this.search(keyword, hint);
    if (!song) {
      return false;
    }
    return await this.playSearchResult(song, accountId, deviceId, minaService);
  }

  /**
   * 导入歌曲到 songloft 数据库
   * @returns 导入成功后包含歌曲 id 和 url 的对象，失败返回 null
   */
  private async importSong(song: OnlineSearchResult, current: () => boolean): Promise<{ id: number; url: string } | null> {
    // provider 字段原样映射，不解读、不补插件名
    const remoteItem: RemoteSongItem = {
      title: song.title,
      artist: song.artist || '',
      album: song.album || '',
      cover_url: song.cover_url || '',
      duration: song.duration || 0,
      url: song.url || '',                              // 直链型 provider 有；解析型为空
      plugin_entry_path: song.plugin_entry_path || '',  // 中立缺省 ''，绝不写死任何插件名
      source_data: typeof song.source_data === 'string'
        ? song.source_data
        : (song.source_data ? JSON.stringify(song.source_data) : ''),   // 对象则序列化，不窥内部
      dedup_key: song.dedup_key || '',
      lyric: song.lyric || '',
      lyric_source: song.lyric_source || '',
    };

    try {
      const pluginToken = await songloft.plugin.getToken();
      const serverHost = await getHostAPIBaseUrl();
      if (!current()) return null;
      const fetchResp = await fetch(serverHost + '/api/v1/songs/remote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pluginToken}` },
        body: JSON.stringify([remoteItem]),
      });
      const text = await fetchResp.text();
      if (!current()) return null;
      let result: RemoteSongsResponse;
      try {
        result = JSON.parse(text) as RemoteSongsResponse;
      } catch {
        songloft.log.warn('[OnlineSearcher] Failed to parse remote songs response: ' + text);
        // 导入失败（可能是 UNIQUE 约束冲突），尝试查找已存在的歌曲
        return await this.findExistingSong(song.title, song.artist);
      }

      if (!result.songs || result.songs.length === 0) {
        songloft.log.warn('[OnlineSearcher] Remote import returned no songs: ' + text);
        // 导入失败，尝试查找已存在的歌曲
        return await this.findExistingSong(song.title, song.artist);
      }

      const imported = result.songs[0];
      songloft.log.info('[OnlineSearcher] Import success: ' + song.title + ' - ' + song.artist + ', songloft id=' + imported.id);
      return { id: imported.id, url: imported.url };
    } catch (e: any) {
      songloft.log.warn('[OnlineSearcher] Remote import fetch error: ' + String(e));
      return null;
    }
  }

  /**
   * 在 Songloft 数据库中查找已存在的外部导入歌曲
   * 当 /api/v1/songs/remote 因唯一键约束冲突等无法重复导入时作为回退
   */
  private async findExistingSong(title: string, artist: string): Promise<{ id: number; url: string } | null> {
    if (!title) return null;
    try {
      // 以前用 songs.list() 把整个曲库（最多 10 万首）拉进内存再 find 一首歌。
      // 改走宿主 keyword 过滤：它同时 LIKE title/artist/album/标签/参与歌手，先筛到几十条
      // 再精确比对，单次开销从 O(曲库) 降到 O(50)。显式 none 与索引用 SDK 桥接的口径对齐
      // （那条桥不排除隐藏歌单，REST 缺省会排除 hidden）。
      const pluginToken = await songloft.plugin.getToken();
      const serverHost = await getHostAPIBaseUrl();
      const path = `/api/v1/songs?keyword=${encodeURIComponent(title)}`
        + `&limit=50&offset=0&exclude_playlist_labels=none`;
      const resp = await fetch(serverHost + path, {
        headers: { Authorization: `Bearer ${pluginToken}` },
      });
      if (!resp.ok) {
        songloft.log.warn(`[OnlineSearcher] findExistingSong failed status=${resp.status}`);
        return null;
      }
      const page = JSON.parse(await resp.text()) as { songs?: any[] };
      const rows = Array.isArray(page?.songs) ? page.songs : [];
      const match = rows.find(s =>
        s.title === title &&
        s.artist === artist &&
        (s.type === 'remote' || s.url?.startsWith('http'))
      );
      if (match && match.id && match.url) {
        songloft.log.info('[OnlineSearcher] Found existing remote song: ' + title + ' - ' + artist + ', id=' + match.id);
        return { id: match.id, url: match.url };
      }
    } catch (e) {
      songloft.log.warn('[OnlineSearcher] Failed to search existing songs: ' + String(e));
    }
    return null;
  }
}
