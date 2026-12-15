const REQUEST_PREFIX = /^(?:(?:请问|请你?|麻烦你?|能不能|能|可不可以|可以|帮我|给我|自动|记得|(?:我)?(?:想要?|希望|需要)|到时|自己)[，,\s]*)+/;
const RELATIVE_TIME = /^(?:再?(?:等|过)\s*)?(?:[0-9零一二两三四五六七八九十百千半个.]+\s*(?:分钟?|小时|刻钟|秒钟?)\s*)+(?:以后|之后|后|内)?[，,\s]*(?:然后|就|再)?\s*(.+)$/;
const AFTER_SONGS = /^(?:再?(?:听完?|播放?|放)\s*)?[0-9零一二两三四五六七八九十百千]+\s*首(?:歌曲?)?[，,\s]*(?:以后|之后|后|就)\s*(.+)$/;
const MUSIC_TARGET = /^(?:当前的?|现在的?|正在播放?的)?(?:播放|(?:播放)?(?:背景音乐|音乐|音频|歌曲|歌单|歌|这首(?:歌|曲子)?)(?:的?播放)?)$/;

function isNonMusicTarget(text: string): boolean {
  const target = text.split(/[，。！？,.!?]|然后|并且/, 1)[0].trim()
    .replace(/^一下\s*/, '').replace(/(?:一下)?[吧啊呀呢了吗\s]*$/, '');
  return !!target && !MUSIC_TARGET.test(target);
}

/** 包含匹配命中通用动词后，检查关键词未覆盖的宾语。 */
export function hasNonMusicTimerSuffix(keyword: string, suffix: string): boolean {
  return /(?:分钟|小时|首(?:歌)?)后(?:关闭|停止|暂停)$/.test(keyword) && isNonMusicTarget(suffix);
}

// 识别相对时间及曲目数，防止普通暂停/停止口令抢占延时请求。
export function hasTimerDelay(query: string): boolean {
  const delayedAction = /(?:分钟?|小时|刻钟|秒钟?|首(?:歌曲?)?)[，,\s]*(?:以后|之后|然后|后|内|就|再)/;
  const waitForDuration = /^(?:再?(?:过|等)\s*[0-9零一二两三四五六七八九十百千半个.]+\s*(?:分钟?|小时|刻钟|秒钟?)|等会儿?|待会儿?|稍后|晚点|到点)/;
  return delayedAction.test(query) || waitForDuration.test(query.trim().replace(REQUEST_PREFIX, ''))
    || /(?:听完|播完)[^，。！？]*首/.test(query);
}

/** 让家居定时、提醒和明确拒绝停播的请求通过音箱原有流程。 */
export function shouldIgnoreTimerRequest(query: string): boolean {
  const request = query.trim().replace(REQUEST_PREFIX, '');
  const afterDelay = (request.match(RELATIVE_TIME) ?? request.match(AFTER_SONGS))?.[1];
  if (!afterDelay) return false;
  const action = afterDelay.replace(REQUEST_PREFIX, '').split(/[，。！？,.!?]/, 1)[0].trim();
  if (/^(?:提醒我|叫醒?我|喊我|设(?:置|个)?闹钟)/.test(action)) return true;
  if (/(?:别|不要|不用|无需|不想)(?:再)?(?:停止|暂停|停播|停掉|停下|关闭|关掉|把)/.test(action)) return true;

  // 分别处理“关闭电视”“把电视关闭”和“电视停止播放”。
  const direct = action.match(/(?:关闭|关掉|关上|打开|开启|停止|暂停|停掉|^关)(.*)$/);
  if (direct && isNonMusicTarget(direct[1])) return true;
  if (direct?.index === 0) return false;

  const subject = action.match(/^(?:[把将让]\s*)?(.+?)(?:关闭|关掉|关上|关了|打开|停止|暂停|停掉|停下?|关)(?:一下)?(?:播放)?(?=$|[吧啊呀呢了吗\s]|然后|再|并)/)?.[1].trim();
  return !!subject && !MUSIC_TARGET.test(subject);
}

/** 用原始口令确认停播动作。 */
export function hasSleepTimerIntent(query: string): boolean {
  const text = query.trim().replace(/[吧啊呀呢，。！？,.!?\s]+$/, '');
  const explicitStop = /(?:停止|暂停|关闭|结束|停掉|关掉)(?:一下)?(?:当前|现在的)?(?:播放|背景音乐|音乐|音频|歌曲)|把(?:当前的?)?(?:音乐|歌曲|歌)(?:关了|关闭|关掉|停掉|停止|暂停)/;
  const timedStop = /(?:分钟?|小时|刻钟|秒钟?|首(?:歌曲?)?|等会儿?|待会儿?|稍后|晚点|到点)[，,\s]*(?:之后|以后|后)?\s*(?:然后|就|再)?\s*(?:(?:请|帮我|给我|自动)\s*)*(?:停止|暂停|停下(?:来)?|停掉|停|歇会儿?|别播(?:放)?)(?:一下)?了?$/;
  return explicitStop.test(text) || timedStop.test(text);
}
