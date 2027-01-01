// MIoT 智能音箱插件 - 设备控制 Handler
// 翻译自 Go 源码: plugins/songloft-plugin-xiaomi/handlers/device_handler.go

import { jsonResponse, parseQuery } from '@songloft/plugin-sdk';
import type { Router, HTTPRequest } from '@songloft/plugin-sdk';
import { MinaService } from '../service/service';
import { AccountManager } from '../account/manager';
import { ConversationMonitor } from '../conversation/monitor';
import { GroupCoordinator } from '../group/coordinator';
import { updateDeviceStatusCache, getDeviceStatusCache, getOrFetchDeviceStatus, DEVICE_STATUS_TTL } from './playlist';

/** 解析请求体（兼容 Uint8Array 和 string） */
function parseBody(req: HTTPRequest): any {
  if (!req.body) return {};
  try {
    const str = typeof req.body === 'string'
      ? req.body
      : String.fromCharCode.apply(null, Array.from(req.body as Uint8Array));
    return JSON.parse(str);
  } catch {
    return {};
  }
}

/**
 * 注册设备控制相关路由
 * GET  /mina/devices         → 获取设备列表
 * POST /mina/volume          → 设置音量
 * POST /mina/play-url        → 播放URL
 * POST /mina/pause           → 暂停播放
 * POST /mina/resume          → 恢复播放
 * POST /mina/stop            → 停止播放
 * POST /mina/interrupt       → 中断回答（间隔两秒停止两次）
 * POST /mina/device/managed  → 更新管理状态
 * POST /mina/last_selection  → 记录最后选中设备
 */
export function registerDeviceHandlers(
  router: Router,
  minaService: MinaService,
  accountManager: AccountManager,
  conversationMonitor: ConversationMonitor,
  groupCoordinator: GroupCoordinator,
): void {

  // GET /mina/devices - 获取设备列表（按账号分组）
  router.get('/mina/devices', async (req: HTTPRequest) => {
    try {
      const query = parseQuery(req.query);
      const accountId = query.account_id;

      if (accountId) {
        const devices = await minaService.getDevices(accountId);
        return jsonResponse({ success: true, data: [{ account_id: accountId, devices }] });
      }

      // 所有账号的设备
      const accounts = await accountManager.getAccounts();
      if (!accounts || accounts.length === 0) {
        // 未配置账号时返回空数组，不报错
        return jsonResponse({ success: true, data: [] });
      }

      const result = [];
      for (const acc of accounts) {
        result.push({
          account_id: acc.id,
          account_name: acc.account,
          devices: await minaService.getDevices(acc.id),
          last_selected_device_id: (await accountManager.getLastSelectedDevice(acc.id)) || '',
        });
      }
      return jsonResponse({ success: true, data: result });
    } catch (e: any) {
      return jsonResponse({ success: false, error: e.message || String(e) });
    }
  });

  // POST /mina/volume - 设置音量
  router.post('/mina/volume', async (req: HTTPRequest) => {
    try {
      const body = parseBody(req);
      const { account_id, device_id, volume } = body;
      if (!account_id) {
        return jsonResponse({ success: false, error: 'account_id is required' });
      }
      if (!device_id) {
        return jsonResponse({ success: false, error: 'device_id is required' });
      }
      if (volume === undefined || volume === null) {
        return jsonResponse({ success: false, error: 'volume is required' });
      }
      const vol = Number(volume);
      const ok = await minaService.setVolume(account_id, device_id, vol);
      if (!ok) {
        return jsonResponse({ success: false, error: 'failed to set volume' });
      }
      updateDeviceStatusCache(account_id, device_id, { volume: vol, lockVolume: true });
      await groupCoordinator.fanOutSetVolume(account_id, device_id, vol);
      return jsonResponse({ success: true, data: { message: 'success' } });
    } catch (e: any) {
      return jsonResponse({ success: false, error: e.message || String(e) });
    }
  });

  // POST /mina/play-url - 播放URL
  router.post('/mina/play-url', async (req: HTTPRequest) => {
    try {
      const body = parseBody(req);
      const { account_id, device_id, url, song_name, singer, artist, title } = body;
      if (!account_id) {
        return jsonResponse({ success: false, error: 'account_id is required' });
      }
      if (!device_id || !url) {
        return jsonResponse({ success: false, error: 'device_id and url are required' });
      }
      // 透传外部插件（如洛雪音源）带来的曲目元数据：有元数据时 client.preparePlayByUrl()
      // 会走 searchAudioId()，把「歌名-歌手」匹配成小米云端曲库 audioID，触屏音箱据此显示
      // 正确的曲名/歌手/封面并拉取本机歌词。云端无收录时仍回退 default_cover_id，
      // 行为与旧版一致（不带元数据的调用完全等价）。
      const songTitle = String(title || song_name || '').trim();
      const songArtist = String(artist || singer || '').trim();
      const song = songTitle ? { title: songTitle, artist: songArtist } : undefined;
      const ok = await groupCoordinator.playURL(account_id, device_id, url, song);
      if (!ok) {
        return jsonResponse({ success: false, error: 'failed to play url' });
      }
      return jsonResponse({ success: true, data: { message: 'playing url' } });
    } catch (e: any) {
      return jsonResponse({ success: false, error: e.message || String(e) });
    }
  });

  // POST /mina/play-meta - 登记下一首待播放曲目（供不带元数据的 /mina/play-url 补全）
  // 外部插件的主投送走后端，只发 {account_id, device_id, url}；设备据此只能拿到
  // default_cover_id 占位曲库 ID，触屏显示占位曲目且无歌词。前端在起投前先登记
  // 「歌名/歌手」，play-url 到来时会消费一条，进而匹配云端曲库真实 audioID。
  router.post('/mina/play-meta', async (req: HTTPRequest) => {
    try {
      const body = parseBody(req);
      const { account_id, device_id } = body;
      const title = String(body.title || body.song_name || body.name || '').trim();
      const artist = String(body.artist || body.singer || '').trim();
      if (!account_id) {
        return jsonResponse({ success: false, error: 'account_id is required' });
      }
      if (!device_id) {
        return jsonResponse({ success: false, error: 'device_id is required' });
      }
      if (!title) {
        return jsonResponse({ success: false, error: 'title is required' });
      }
      const queued = minaService.pushPlayMeta(account_id, device_id, { title, artist });
      songloft.log.info(`[/mina/play-meta] queued=${queued} device=${device_id} song=${artist ? title + '-' + artist : title}`);
      return jsonResponse({ success: true, data: { queued } });
    } catch (e: any) {
      return jsonResponse({ success: false, error: e.message || String(e) });
    }
  });

  // POST /mina/tts - 让音箱播报指定文字（TTS）
  router.post('/mina/tts', async (req: HTTPRequest) => {
    try {
      const body = parseBody(req);
      const { account_id, device_id, text } = body;
      const textLength = typeof text === 'string' ? text.length : 0;
      songloft.log.info(`[/mina/tts] request account_id=${account_id || ''} device_id=${device_id || ''} text_length=${textLength}`);
      if (!account_id) {
        songloft.log.warn('[/mina/tts] rejected: account_id is required');
        return jsonResponse({ success: false, error: 'account_id is required' });
      }
      if (!device_id || !text) {
        songloft.log.warn(`[/mina/tts] rejected: device_id/text missing device_id=${device_id || ''} text_length=${textLength}`);
        return jsonResponse({ success: false, error: 'device_id and text are required' });
      }
      const ok = await minaService.textToSpeech(account_id, device_id, text);
      if (ok === null)
        return jsonResponse({ success: false, status: 'unknown', error: 'TTS delivery unconfirmed; the device may already be speaking' });
      if (!ok) {
        songloft.log.warn(`[/mina/tts] failed account_id=${account_id} device_id=${device_id} text_length=${textLength}`);
        return jsonResponse({ success: false, error: 'failed to play tts' });
      }
      songloft.log.info(`[/mina/tts] success account_id=${account_id} device_id=${device_id} text_length=${textLength}`);
      return jsonResponse({ success: true, data: { message: 'tts playing' } });
    } catch (e: any) {
      songloft.log.error('[/mina/tts] error: ' + String(e));
      return jsonResponse({ success: false, error: e.message || String(e) });
    }
  });

  // POST /mina/pause - 暂停播放
  router.post('/mina/pause', async (req: HTTPRequest) => {
    try {
      const body = parseBody(req);
      const { account_id, device_id } = body;
      if (!account_id) {
        return jsonResponse({ success: false, error: 'account_id is required' });
      }
      if (!device_id) {
        return jsonResponse({ success: false, error: 'device_id is required' });
      }
      const ok = await minaService.pausePlay(account_id, device_id);
      if (!ok) {
        return jsonResponse({ success: false, error: 'failed to pause' });
      }
      updateDeviceStatusCache(account_id, device_id, { state: 'paused' });
      const followers = await groupCoordinator.fanOutPause(account_id, device_id);
      for (const m of followers) {
        updateDeviceStatusCache(m.account_id, m.device_id, { state: 'paused' });
      }
      return jsonResponse({ success: true, data: { message: 'paused' } });
    } catch (e: any) {
      return jsonResponse({ success: false, error: e.message || String(e) });
    }
  });

  // POST /mina/resume - 恢复播放
  router.post('/mina/resume', async (req: HTTPRequest) => {
    try {
      const body = parseBody(req);
      const { account_id, device_id } = body;
      if (!account_id) {
        return jsonResponse({ success: false, error: 'account_id is required' });
      }
      if (!device_id) {
        return jsonResponse({ success: false, error: 'device_id is required' });
      }
      const ok = await minaService.resumePlay(account_id, device_id);
      if (!ok) {
        return jsonResponse({ success: false, error: 'failed to resume' });
      }
      updateDeviceStatusCache(account_id, device_id, { state: 'playing' });
      const followers = await groupCoordinator.fanOutResume(account_id, device_id);
      for (const m of followers) {
        updateDeviceStatusCache(m.account_id, m.device_id, { state: 'playing' });
      }
      return jsonResponse({ success: true, data: { message: 'resumed' } });
    } catch (e: any) {
      return jsonResponse({ success: false, error: e.message || String(e) });
    }
  });

  // POST /mina/stop - 停止播放
  router.post('/mina/stop', async (req: HTTPRequest) => {
    try {
      const body = parseBody(req);
      const { account_id, device_id } = body;
      if (!account_id) {
        return jsonResponse({ success: false, error: 'account_id is required' });
      }
      if (!device_id) {
        return jsonResponse({ success: false, error: 'device_id is required' });
      }
      const ok = await minaService.stopPlay(account_id, device_id);
      if (!ok) {
        return jsonResponse({ success: false, error: 'failed to stop' });
      }
      updateDeviceStatusCache(account_id, device_id, { state: 'stopped', position: 0 });
      const followers = await groupCoordinator.fanOutStop(account_id, device_id);
      for (const m of followers) {
        updateDeviceStatusCache(m.account_id, m.device_id, { state: 'stopped', position: 0 });
      }
      return jsonResponse({ success: true, data: { message: 'stopped' } });
    } catch (e: any) {
      return jsonResponse({ success: false, error: e.message || String(e) });
    }
  });

  // POST /mina/interrupt - 两轮停止中断回答；指令应答不代表已核验静音。
  router.post('/mina/interrupt', async (req: HTTPRequest) => {
    try {
      const { account_id, device_id } = parseBody(req);
      if (typeof account_id !== 'string' || !account_id.trim()) {
        return jsonResponse({ success: false, error: 'account_id is required' });
      }
      if (typeof device_id !== 'string' || !device_id.trim()) {
        return jsonResponse({ success: false, error: 'device_id is required' });
      }
      const result = await minaService.interruptAnswer(account_id, device_id);
      if (result.status !== 'accepted') {
        return jsonResponse({
          success: false,
          error: result.status === 'cancelled' ? 'interrupt superseded by a newer operation' : 'failed to interrupt',
          data: { stop_rounds: result.stop_rounds, cancelled: result.status === 'cancelled' },
        });
      }
      return jsonResponse({ success: true, data: { message: 'interrupt commands accepted', stop_rounds: result.stop_rounds, cancelled: false } });
    } catch (e: any) {
      return jsonResponse({ success: false, error: e.message || String(e) });
    }
  });

  // POST /mina/device/managed - 更新设备管理状态
  router.post('/mina/device/managed', async (req: HTTPRequest) => {
    try {
      const body = parseBody(req);
      const { account_id, device_id, managed } = body;
      if (!account_id) {
        return jsonResponse({ success: false, error: 'account_id is required' });
      }
      if (!device_id) {
        return jsonResponse({ success: false, error: 'device_id is required' });
      }
      const ok = await minaService.updateManagedStatus(account_id, device_id, !!managed);
      if (!ok) {
        return jsonResponse({ success: false, error: 'failed to update managed status' });
      }

      // 同步刷新监听器设备列表：即使监听器已在管理列表变更前启动，
      // 也能立即发现新加入 / 移除的设备，无需手动重新开关监听（修复关联问题）
      try {
        await conversationMonitor.refresh();
      } catch (e) {
        songloft.log.warn('[/mina/device/managed] refresh conversation monitor failed: ' + String(e));
      }

      return jsonResponse({
        success: true,
        data: { message: 'device managed status updated', account_id, device_id, managed: !!managed },
      });
    } catch (e: any) {
      return jsonResponse({ success: false, error: e.message || String(e) });
    }
  });

  // POST /mina/last_selection - 记录最后选中设备
  router.post('/mina/last_selection', async (req: HTTPRequest) => {
    try {
      const body = parseBody(req);
      const { account_id, device_id } = body;
      if (!account_id) {
        return jsonResponse({ success: false, error: 'account_id is required' });
      }
      if (!device_id) {
        return jsonResponse({ success: false, error: 'device_id is required' });
      }
      const ok = await minaService.updateLastSelection(account_id, device_id);
      if (!ok) {
        return jsonResponse({ success: false, error: 'failed to update last selection' });
      }
      return jsonResponse({ success: true, data: { message: 'last selection updated', account_id, device_id } });
    } catch (e: any) {
      return jsonResponse({ success: false, error: e.message || String(e) });
    }
  });

  // =====================================================================================
  // GET /mina/status - 纯物理状态探针 (Physical Telemetry Probe)
  // =====================================================================================
  // 核心原则：
  //   1. 读写分离：本接口属于数据平面 (Data Plane)，纯只读，绝不改变系统及硬件状态。
  //   2. 绝对真实：穿透一切业务逻辑掩盖，如实反馈硬件底层状态。
  //
  // 【集成指南 (Integration Guide)】：给第三方插件开发者的务实建议
  //
  // 1. 状态降级处理 (State Degradation)：
  //    - `state` 可能返回 "unknown"（如网络抖动、云端 502）。消费端切勿在遇到 unknown 时销毁核心上下文，应保持轮询直至恢复。
  //
  // 2. 音量空值处理 (Nullable Volume)：
  //    - `volume` 为 0-100 的整数，或者在无法获取时返回 `null`（而非 -1）。
  //    - 强烈建议消费端使用可选链/空值合并语法：`const v = data.volume ?? lastKnown;`
  //
  // 3. 轮询频率节流 (Polling Throttling)：
  //    - 接口底层设有 5 秒的物理查询缓存，云端查询统一节流并在失败后退避。
  //    - 最佳实践：轮询频率（Interval）建议设置在 1000ms ~ 2000ms。过度高频轮询只会命中缓存，无法获得更高精度的状态。
  //    - 缓存命中时，`position` 字段会自动基于系统时钟进行毫秒级外推，保证进度条平滑。
  //
  // 4. 时长弃用声明 (Duration Deprecation)：
  //    - 接口故意不返回 `duration`。因为不同厂商/不同音频格式的硬件解码器推算的 duration 极度不可靠。
  //    - 消费端应该自行从上游（如音乐源数据）获取准确时长，而不是依赖探针。
  // =====================================================================================
  router.get('/mina/status', async (req: HTTPRequest) => {
    try {
      const query = parseQuery(req.query);
      const { account_id, device_id } = query;
      
      if (!account_id || !device_id) {
        return jsonResponse({ success: false, error: 'account_id and device_id are required' });
      }

      // 检查 5 秒物理缓存，防止高频轮询刷爆云端 API
      const cached = getDeviceStatusCache(account_id, device_id);
      const now = Date.now();
      
      if (cached && (now - cached.timestamp) < DEVICE_STATUS_TTL) {
        // 命中缓存，直接返回缓存数据
        let position = cached.position;
        if (cached.state === 'playing') {
          // 基于时间戳做平滑预估，让客户端进度条更顺滑
          const elapsed = (now - cached.timestamp) / 1000;
          position = cached.position + elapsed;
        }

        // 音量：直接使用缓存值。用户设定的新音量已经写入缓存并带有锁定期，
        // 缓存有效时，直接返回该值即可，无需冗余判断。
        const volume = cached.volume;

        return jsonResponse({
          success: true,
          data: {
            state: cached.state,
            position: position,
            volume: volume,
            is_playing: cached.state === 'playing'
          }
        });
      }

      // 缓存过期，穿透到云端查询真实物理状态
      const raw = await getOrFetchDeviceStatus(account_id, device_id, () => minaService.getPlayerStatus(account_id, device_id));
      const info = raw?.data?.info;
      
      let state = 'unknown';
      let position = 0;
      let positionFromDevice = false; // 设备是否真的上报了 play_song_detail.position
      let volume = cached?.volume ?? null; // 保留上次已知音量作为兜底，无数据时严格返回 null

      if (typeof info === 'string') {
        try {
          const parsed = JSON.parse(info);

          // 音量：尊重锁定期，防止用户刚设完音量就被云端旧值覆盖
          if (typeof parsed.volume === 'number') {
            if (!cached?.volumeLockedUntil || now > cached.volumeLockedUntil) {
              volume = parsed.volume;
            }
          }

          // 状态枚举映射（硬件底层协议：1=playing, 2=paused, 0=stopped）
          if (parsed.status === 1) state = 'playing';
          else if (parsed.status === 2) state = 'paused';
          else if (parsed.status === 0) state = 'stopped';
          
          // 播放进度（云端返回毫秒，转换为秒）
          if (parsed.play_song_detail) {
            const d = parsed.play_song_detail;
            if (typeof d.position === 'number') {
              position = Math.floor(d.position / 1000);
              positionFromDevice = true;
            }
          }
        } catch (e: any) {
          songloft.log.warn('[/mina/status] 获取物理状态解析失败，触发降级保护: ' + String(e));
        }
      }

      // 同步给宿主内部缓存（与旧接口共享同一个缓存池）。本端点定位是「物理探针」，
      // 响应里的 position 保持设备裸值不加 seek 偏移；positionFromDevice 让共享缓存的
      // 另一个消费者（resolvePlayerStatus）知道该值需要补偏移才是曲内绝对位置。
      // 无信号不写入物理缓存；晚到采样不能覆盖操作后主动更新的状态。
      if (typeof info === 'string' && state !== 'unknown' && getDeviceStatusCache(account_id, device_id) === cached) {
        updateDeviceStatusCache(account_id, device_id, {
          state, position, positionFromDevice, volume: volume ?? undefined,
          timestamp: typeof raw.sampledAt === 'number' ? raw.sampledAt : Date.now(),
        });
      }

      return jsonResponse({
        success: true,
        data: {
          state,
          position,
          volume,
          is_playing: state === 'playing'
        },
      });
    } catch (e: any) {
      return jsonResponse({ success: false, error: e.message || String(e) });
    }
  });
}
