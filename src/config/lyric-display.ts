export const lyricDisplaySettings = {
  lyric_font_size: { min: 12, max: 30, defaultValue: 18 },
  lyric_line_spacing: { min: 0, max: 40, defaultValue: 20 },
} as const;

export type LyricDisplaySetting = keyof typeof lyricDisplaySettings;

export function normalizeLyricDisplaySetting(
  key: LyricDisplaySetting,
  value: unknown,
): number {
  const { min, max, defaultValue } = lyricDisplaySettings[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return defaultValue;
  return Math.max(min, Math.min(max, Math.round(value)));
}
