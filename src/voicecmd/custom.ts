// MIoT 智能音箱插件 - 自定义语音口令校验与归一化
// 自定义口令独立存储在 custom_voice_commands，结构为：
//   { type: 'custom', keywords: string[], actions: Array<{ type, value?, artist? }>, enabled, note? }
// 一句口令可触发一串按顺序执行的动作（如：播放歌单 → 设置音量 → 开启定时停止）。

import type { CustomVoiceAction, VoiceCommand } from '../types';
import { parseCustomSleepTimer } from '../sleep_timer';

/** 自定义口令支持的动作类型（与 MusicCommandService.executeCustomCommand 的分派保持一致）。 */
export const CUSTOM_ACTION_TYPES = [
  'play_playlist',
  'play_artist',
  'play_song',
  'play_index',
  'set_play_mode',
  'set_volume',
  'favorite',
  'next',
  'previous',
  'stop',
  'resume',
  'sleep_timer',
  'cancel_sleep_timer',
  'query_sleep_timer',
] as const;

const ACTION_TYPE_SET = new Set<string>(CUSTOM_ACTION_TYPES);

const PLAY_MODE_ALIASES: Record<string, string> = {
  order: 'order',
  '顺序': 'order',
  '顺序播放': 'order',
  random: 'random',
  '随机': 'random',
  '随机播放': 'random',
  single: 'single',
  '单曲': 'single',
  '单曲循环': 'single',
  loop: 'loop',
  '循环': 'loop',
  '列表循环': 'loop',
  singlePlay: 'singlePlay',
  single_play: 'singlePlay',
  '单曲播放': 'singlePlay',
  '只播放这首': 'singlePlay',
  '播完这首停止': 'singlePlay',
};

const FAVORITE_ALIASES: Record<string, string> = {
  '': 'add',
  add: 'add',
  '收藏': 'add',
  '收藏当前歌曲': 'add',
  remove: 'remove',
  '取消收藏': 'remove',
  '取消收藏当前歌曲': 'remove',
};

function normalizeKeywords(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const keyword = item.trim();
    if (!keyword || seen.has(keyword)) continue;
    seen.add(keyword);
    keywords.push(keyword);
  }
  return keywords;
}

function normalizeAction(input: unknown): { action: CustomVoiceAction } | { error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: '动作必须是对象' };
  }
  const raw = input as Record<string, unknown>;
  const type = typeof raw.type === 'string' ? raw.type.trim() : '';
  if (!ACTION_TYPE_SET.has(type)) {
    return { error: `不支持的动作类型：${type || '(空)'}` };
  }
  const rawValue = raw.value == null ? '' : String(raw.value).trim();
  const action: CustomVoiceAction = { type };

  switch (type) {
    case 'play_artist':
    case 'play_song':
    case 'play_playlist': {
      if (!rawValue) return { error: `${type} 需要填写名称` };
      action.value = rawValue;
      if (type === 'play_song' && typeof raw.artist === 'string' && raw.artist.trim()) {
        action.artist = raw.artist.trim();
      }
      break;
    }
    case 'play_index': {
      const index = Number(rawValue);
      if (!/^\d+$/.test(rawValue) || !Number.isSafeInteger(index) || index <= 0) {
        return { error: 'play_index 的 value 必须是从 1 开始的整数（第几首）' };
      }
      action.value = String(index);
      break;
    }
    case 'set_play_mode': {
      const canonical = PLAY_MODE_ALIASES[rawValue];
      if (typeof canonical !== 'string') {
        return { error: 'set_play_mode 的 value 必须是 order/random/single/loop/singlePlay 之一' };
      }
      action.value = canonical;
      break;
    }
    case 'set_volume': {
      const volume = Number(rawValue);
      if (rawValue === '' || !Number.isFinite(volume) || volume < 0 || volume > 100) {
        return { error: 'set_volume 的 value 必须是 0-100 的数字' };
      }
      action.value = String(Math.round(volume));
      break;
    }
    case 'favorite': {
      const canonical = FAVORITE_ALIASES[rawValue];
      if (typeof canonical !== 'string') return { error: 'favorite 的 value 只能是 add 或 remove' };
      action.value = canonical;
      break;
    }
    case 'sleep_timer': {
      if (!parseCustomSleepTimer(rawValue)) {
        return { error: '定时停止需要填写 1–999 分钟（如 30 或 30分钟）或 1–99 首（如 3首）' };
      }
      action.value = rawValue;
      break;
    }
    default: {
      // next / previous / stop / resume / cancel_sleep_timer / query_sleep_timer 无参数
      if (rawValue) action.value = rawValue;
      break;
    }
  }
  return { action };
}

export type NormalizeCustomCommandsResult =
  | { commands: VoiceCommand[]; error?: undefined }
  | { commands?: undefined; error: string };

/**
 * 校验并归一化 POST /custom-commands 的 commands 数组。
 * 非法条目整批拒绝并返回可读错误，避免保存半残配置。
 */
export function normalizeCustomVoiceCommands(input: unknown): NormalizeCustomCommandsResult {
  if (!Array.isArray(input)) {
    return { error: 'commands array is required' };
  }
  const commands: VoiceCommand[] = [];
  for (let index = 0; index < input.length; index++) {
    const raw = input[index];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { error: `第 ${index + 1} 条口令必须是对象` };
    }
    const item = raw as Record<string, unknown>;
    const keywords = normalizeKeywords(item.keywords);
    if (keywords.length === 0) {
      return { error: `第 ${index + 1} 条口令至少需要一个非空口令词` };
    }
    if (!Array.isArray(item.actions) || item.actions.length === 0) {
      return { error: `第 ${index + 1} 条口令至少需要一个动作` };
    }
    const actions: CustomVoiceAction[] = [];
    for (let actionIndex = 0; actionIndex < item.actions.length; actionIndex++) {
      const normalized = normalizeAction(item.actions[actionIndex]);
      if ('error' in normalized) {
        return { error: `第 ${index + 1} 条口令的第 ${actionIndex + 1} 个动作：${normalized.error}` };
      }
      actions.push(normalized.action);
    }
    const note = typeof item.note === 'string' ? item.note.trim() : '';
    commands.push({
      type: 'custom',
      keywords,
      actions,
      enabled: item.enabled !== false,
      ...(note ? { note } : {}),
    });
  }
  return { commands };
}

/**
 * 读取历史配置时的防御式过滤：跳过结构不完整的条目，不让一条坏数据阻断全部自定义口令。
 */
export function sanitizeStoredCustomVoiceCommands(input: unknown): VoiceCommand[] {
  if (!Array.isArray(input)) return [];
  const result: VoiceCommand[] = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const keywords = normalizeKeywords(raw.keywords);
    if (keywords.length === 0 || !Array.isArray(raw.actions) || raw.actions.length === 0) continue;
    const actions: CustomVoiceAction[] = [];
    for (const rawAction of raw.actions) {
      if (!rawAction || typeof rawAction !== 'object') continue;
      const action = rawAction as Record<string, unknown>;
      const type = typeof action.type === 'string' ? action.type.trim() : '';
      if (!ACTION_TYPE_SET.has(type)) continue;
      const value = action.value == null ? undefined : String(action.value).trim();
      const sanitized: CustomVoiceAction = { type };
      if (value) sanitized.value = value;
      if (type === 'play_song' && typeof action.artist === 'string' && action.artist.trim()) {
        sanitized.artist = action.artist.trim();
      }
      actions.push(sanitized);
    }
    if (actions.length === 0) continue;
    const note = typeof raw.note === 'string' ? raw.note.trim() : '';
    result.push({
      type: 'custom',
      keywords,
      actions,
      enabled: raw.enabled !== false,
      ...(note ? { note } : {}),
    });
  }
  return result;
}
