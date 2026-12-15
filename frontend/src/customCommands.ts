// 自定义语音口令的前端元数据与草稿校验（与设置页解耦，便于单测）
import type { CustomVoiceAction, VoiceCommand } from "./types";
import { parseCustomSleepTimer } from "../../src/sleep_timer";

export type CustomActionValueKind = "none" | "text" | "number" | "mode" | "favorite";

export interface CustomActionMeta {
  type: string;
  label: string;
  valueKind: CustomActionValueKind;
  placeholder?: string;
}

/** 动作类型清单与顺序（与后端 CUSTOM_ACTION_TYPES 对应） */
export const CUSTOM_ACTION_META: CustomActionMeta[] = [
  { type: "play_playlist", label: "播放歌单", valueKind: "text", placeholder: "歌单名" },
  { type: "play_artist", label: "播放歌手", valueKind: "text", placeholder: "歌手名" },
  { type: "play_song", label: "播放歌曲", valueKind: "text", placeholder: "歌名" },
  { type: "play_index", label: "跳到第几首", valueKind: "number", placeholder: "从 1 开始的序号" },
  { type: "set_volume", label: "设置音量", valueKind: "number", placeholder: "0 - 100" },
  { type: "set_play_mode", label: "播放模式", valueKind: "mode" },
  { type: "favorite", label: "收藏当前歌曲", valueKind: "favorite" },
  { type: "sleep_timer", label: "定时停止", valueKind: "text", placeholder: "如 30 分钟或 3 首" },
  { type: "next", label: "下一首", valueKind: "none" },
  { type: "previous", label: "上一首", valueKind: "none" },
  { type: "stop", label: "停止播放", valueKind: "none" },
  { type: "resume", label: "继续播放", valueKind: "none" },
  { type: "cancel_sleep_timer", label: "取消定时", valueKind: "none" },
  { type: "query_sleep_timer", label: "查询定时剩余", valueKind: "none" },
];

export const CUSTOM_PLAY_MODE_OPTIONS = [
  { value: "random", label: "随机播放" },
  { value: "single", label: "单曲循环" },
  { value: "loop", label: "列表循环" },
  { value: "order", label: "顺序播放" },
  { value: "singlePlay", label: "单曲播放" },
];

export const CUSTOM_FAVORITE_OPTIONS = [
  { value: "add", label: "收藏当前歌曲" },
  { value: "remove", label: "取消收藏当前歌曲" },
];

const PLAY_MODE_LABELS: Record<string, string> = {
  random: "随机播放",
  single: "单曲循环",
  loop: "列表循环",
  order: "顺序播放",
  singlePlay: "单曲播放",
};

export function customActionMeta(type: string): CustomActionMeta {
  return (
    CUSTOM_ACTION_META.find((item) => item.type === type) || {
      type,
      label: type || "未知动作",
      valueKind: "none",
    }
  );
}

/** 口令词输入框 → 关键词数组（支持中英文逗号、顿号、换行分隔并去重） */
export function splitCustomKeywords(text: string): string[] {
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const part of String(text || "").split(/[,，、\n]+/)) {
    const keyword = part.trim();
    if (!keyword || seen.has(keyword)) continue;
    seen.add(keyword);
    keywords.push(keyword);
  }
  return keywords;
}

export interface CustomActionDraft {
  type: string;
  value: string;
  artist?: string;
}

export interface CustomCommandDraft {
  keywordsText: string;
  note: string;
  actions: CustomActionDraft[];
}

export function buildCustomCommand(
  draft: CustomCommandDraft,
  enabled = true,
): { command?: VoiceCommand; error?: string } {
  const keywords = splitCustomKeywords(draft.keywordsText);
  if (keywords.length === 0) return { error: "请至少填写一个口令词" };
  if (!Array.isArray(draft.actions) || draft.actions.length === 0) {
    return { error: "请至少添加一个动作" };
  }
  const actions: CustomVoiceAction[] = [];
  for (let index = 0; index < draft.actions.length; index++) {
    const raw = draft.actions[index];
    const type = (raw?.type || "").trim();
    const meta = CUSTOM_ACTION_META.find((item) => item.type === type);
    if (!meta) return { error: `第 ${index + 1} 个动作类型不支持：${type || "空"}` };
    const value = raw.value == null ? "" : String(raw.value).trim();
    if (meta.valueKind === "none") {
      actions.push({ type });
      continue;
    }
    if (!value) {
      return { error: `第 ${index + 1} 个动作「${meta.label}」需要填写内容` };
    }
    if (type === "set_volume") {
      const volume = Number(value);
      if (!Number.isFinite(volume) || volume < 0 || volume > 100) {
        return { error: `第 ${index + 1} 个动作「设置音量」需为 0-100 的数字` };
      }
      actions.push({ type, value: String(Math.round(volume)) });
      continue;
    }
    if (type === "play_index") {
      const position = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(position) || position <= 0) {
        return { error: `第 ${index + 1} 个动作「跳到第几首」需为从 1 开始的整数` };
      }
      actions.push({ type, value: String(position) });
      continue;
    }
    if (type === "sleep_timer" && !parseCustomSleepTimer(value)) {
      return { error: `第 ${index + 1} 个动作「定时停止」需为 1–999 分钟或 1–99 首` };
    }
    if (type === "set_play_mode") {
      if (typeof PLAY_MODE_LABELS[value] !== "string") {
        return { error: `第 ${index + 1} 个动作「播放模式」取值无效` };
      }
      actions.push({ type, value });
      continue;
    }
    if (type === "favorite") {
      actions.push({ type, value: value === "remove" ? "remove" : "add" });
      continue;
    }
    if (type === "play_song") {
      const artist = (raw.artist || "").trim();
      actions.push(artist ? { type, value, artist } : { type, value });
      continue;
    }
    actions.push({ type, value });
  }
  const note = (draft.note || "").trim();
  const command: VoiceCommand = {
    type: "custom",
    keywords,
    actions,
    enabled,
    ...(note ? { note } : {}),
  };
  return { command };
}

export function describeCustomAction(action: CustomVoiceAction): string {
  const meta = customActionMeta(action.type);
  const value = action.value == null ? "" : String(action.value).trim();
  if (meta.valueKind === "none") return meta.label;
  if (action.type === "set_play_mode") {
    return `${meta.label} ${PLAY_MODE_LABELS[value] || value}`;
  }
  if (action.type === "favorite") {
    return value === "remove" ? "取消收藏当前歌曲" : "收藏当前歌曲";
  }
  if (action.type === "sleep_timer") {
    return `${meta.label} ${/^\d+$/.test(value) ? `${value} 分钟` : value}`;
  }
  if (action.type === "play_song" && action.artist) {
    return `${meta.label} ${value} - ${action.artist}`;
  }
  return `${meta.label} ${value}`.trim();
}

export function describeCustomCommand(command: VoiceCommand): string {
  if (!Array.isArray(command.actions) || command.actions.length === 0) return "（暂无动作）";
  return command.actions.map(describeCustomAction).join(" → ");
}

export function customCommandTitle(command: VoiceCommand): string {
  if (command.note && command.note.trim()) return command.note.trim();
  const keywords = Array.isArray(command.keywords) ? command.keywords : [];
  return keywords[0] || "未命名口令";
}
