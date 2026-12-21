import { segmentQuery, toPinyin } from './segmenter';
import { traditionalToSimplifiedMap } from '../data/traditional-to-simplified-map';

/** Voice matching score, not a statistical probability. */
export const DEFAULT_SONG_MATCH_THRESHOLD = 70;
export const VOICE_SEARCH_BUDGET_MS = 6000;

const CHINESE_DIGITS: Record<string, string> = {
  零: '0', 〇: '0', 一: '1', 二: '2', 两: '2', 三: '3',
  四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9',
};

export function normalizeSongMatchThreshold(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(100, value)) : DEFAULT_SONG_MATCH_THRESHOLD;
}

function normalize(text: string): string {
  return Array.from(text || '', ch => traditionalToSimplifiedMap[ch] ?? ch).join('')
    .toLowerCase().replace(/[零〇一二两三四五六七八九]/g, ch => CHINESE_DIGITS[ch])
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

export function sameSongTitle(left: string, right: string): boolean {
  const key = normalize(left);
  return !!key && key === normalize(right);
}

export function artistCreditKeys(artist: string): string[] {
  const keys = new Set([normalize(artist)]);
  for (const credit of (artist || '').split(/[/,，、;；&＆]/u)) keys.add(normalize(credit));
  keys.delete('');
  return [...keys];
}

export function matchesArtistCredit(name: string, artist: string): boolean {
  const [full, ...credits] = artistCreditKeys(name);
  const actual = artistCreditKeys(artist);
  return !!full && (actual.includes(full) || (credits.length > 1 && credits.every(credit => actual.includes(credit))));
}

function similarity(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  let next = new Array<number>(b.length + 1);
  for (let i = 0; i < a.length; i++) {
    next[0] = i + 1;
    for (let j = 0; j < b.length; j++) {
      next[j + 1] = Math.min(next[j] + 1, row[j + 1] + 1, row[j] + (a[i] === b[j] ? 0 : 1));
    }
    const previous = row;
    row = next;
    next = previous;
  }
  return 1 - row[b.length] / Math.max(a.length, b.length);
}

function unitMask(units: string[]): number {
  let mask = 0;
  for (const unit of units) {
    const first = unit.charCodeAt(0);
    const last = unit.charCodeAt(unit.length - 1);
    mask |= 1 << (17 * first + 8 * last + unit.length);
  }
  return mask;
}

function countBits(bits: number): number {
  let count = 0;
  while (bits) {
    bits &= bits - 1;
    count++;
  }
  return count;
}

export interface VoiceField {
  text: string;
  characters: string[];
  syllables: string[];
  characterMask: number;
  syllableMask: number;
  /** 歌手署名拆分后的归一化键（含完整署名），用于限制部分命中。 */
  credits?: string[];
}

function prepareField(text: string, credits?: string[]): VoiceField {
  const characters = Array.from(text);
  const syllables = toPinyin(text).split(' ');
  return { text, characters, syllables, characterMask: unitMask(characters), syllableMask: unitMask(syllables), credits };
}

export function prepareVoiceField(text: string, credits?: string[]): VoiceField {
  const normalized = normalize(text);
  const segments = new Set<string>();
  if (normalized) segments.add(normalized);
  for (const credit of credits ?? [text || '']) {
    const whole = normalize(credit);
    if (whole) segments.add(whole);
    for (const part of (credit || '').split(/[/,，、;；&＆]/u)) {
      const key = normalize(part);
      if (key) segments.add(key);
    }
  }
  return prepareField(normalized, segments.size ? [...segments] : undefined);
}

function similarityScore(
  query: string[], field: string[], queryMask: number, fieldMask: number, weight: number, minimum: number,
): number {
  if (minimum > 0) {
    const length = Math.max(query.length, field.length);
    // Each missing bit requires at least one edit. Hash collisions can only lower the bound.
    const minEdits = Math.max(
      Math.abs(query.length - field.length),
      countBits(queryMask & ~fieldMask),
      countBits(fieldMask & ~queryMask),
    );
    if ((1 - minEdits / length) * weight + 1e-9 < minimum) return 0;
  }
  return similarity(query, field) * weight;
}

const CJK_ONLY_RE = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+$/;
const SCRIPT_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+|[a-z0-9]+/g;

/**
 * 歌手名包含查询词时的得分。
 * 完整命中某个署名（如「周杰伦 / 王力宏」中的一位）或双语署名里的完整中文名
 * （如「Jay周杰伦」里的「周杰伦」）仍按 95 分计；只覆盖歌手名一部分时要求覆盖
 * 大部分字符，避免「传奇」命中「凤凰传奇」。英文/混合词保留原有包含匹配。
 */
function artistContainmentScore(query: VoiceField, field: VoiceField): number {
  if (!CJK_ONLY_RE.test(query.text)) return 95;
  if (query.characters.length < 2) return 0;
  const covered = (value: string): boolean => {
    if (value === query.text) return true;
    if (!value.includes(query.text)) return false;
    return query.characters.length / Array.from(value).length >= 2 / 3;
  };
  for (const credit of field.credits?.length ? field.credits : [field.text]) {
    if (covered(credit)) return 95;
    for (const run of credit.match(SCRIPT_RUN_RE) ?? []) {
      if (covered(run)) return 95;
    }
  }
  return 0;
}

function fieldScore(query: VoiceField, field: VoiceField, minimum: number, artist = false): number {
  if (!query.text || !field.text) return 0;
  if (query.text === field.text) return 100;
  if (field.text.includes(query.text)) return artist ? artistContainmentScore(query, field) : 95;
  const q = query.characters, f = field.characters;
  // A returned short title must cover the requested title, rather than win by substring alone.
  if (query.text.includes(field.text)) return 90 * f.length / q.length;
  if (q.length < 2 || f.length < 2) return 0;
  const literal = similarityScore(q, f, query.characterMask, field.characterMask, 100, minimum);
  const phonetic = similarityScore(query.syllables, field.syllables, query.syllableMask, field.syllableMask, 95, Math.max(literal, minimum));
  return Math.max(literal, phonetic);
}

export function prepareVoiceQuery(query: string) {
  const tokens = segmentQuery(query).map(normalize).filter(Boolean).map(text => prepareField(text));
  const wholeQuery = normalize(query);
  const exactKeys = new Set<string>();
  if (tokens.length) {
    exactKeys.add(wholeQuery);
    if (tokens.every(token => token.text === tokens[0].text)) exactKeys.add(tokens[0].text);
  }

  function score(title: VoiceField, artist: VoiceField, minimum = 0): number {
    if (!tokens.length) return 0;
    const t = title.text, a = artist.text;
    if (wholeQuery === t || (a && (wholeQuery === t + a || wholeQuery === a + t))) return 100;
    let total = 0;
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      const needed = Math.max(0, minimum * tokens.length - total - (tokens.length - index - 1) * 100 - 1e-9);
      const combined = a && (token.text === t + a || token.text === a + t) ? 95 : 0;
      const value = token.text === t ? 100 : Math.max(fieldScore(token, title, needed), fieldScore(token, artist, needed / 0.9, true) * 0.9, combined);
      if (value < needed || (value === 0 && token.characters.length >= 2)) return 0;
      total += value;
    }
    return total / tokens.length;
  }
  return { exactKeys, score };
}

export function prepareSongMatch(query: string): (title: string, artist: string, artistRaw?: string) => number {
  const matcher = prepareVoiceQuery(query);
  const fields = new Map<string, VoiceField>();
  const artistFields = new Map<string, VoiceField>();
  const field = (text: string): VoiceField => {
    let prepared = fields.get(text);
    if (!prepared) {
      prepared = prepareVoiceField(text);
      fields.set(text, prepared);
    }
    return prepared;
  };
  const artistField = (text: string, raw: string): VoiceField => {
    const key = raw + '\n' + text;
    let prepared = artistFields.get(key);
    if (!prepared) {
      prepared = prepareVoiceField(text, [raw]);
      artistFields.set(key, prepared);
    }
    return prepared;
  };
  return (title, artist, artistRaw = artist) => matcher.score(field(title), artistField(artist, artistRaw));
}

export function songMatchScore(query: string, title: string, artist: string = ''): number {
  return prepareSongMatch(query)(title, artist);
}

/** 最多尝试三个连接词位置；原始标题优先，保留“的”属于歌名的可能。 */
export function artistTitleQueries(text: string): { artist: string; title: string }[] {
  const result: { artist: string; title: string }[] = [];
  if (text.length > 120) return result;
  for (let i = 1; i < text.length - 1 && result.length < 3; i++) {
    if (text[i] !== '的') continue;
    const artist = text.slice(0, i).trim(), title = text.slice(i + 1).trim();
    if (artist && title) result.push({ artist, title });
  }
  return result;
}
