import assert from 'node:assert/strict';
import test from 'node:test';
import { getDefaultVoiceCommands } from '../src/voicecmd/defaults.ts';
import { loader } from './chat_loader.mjs';

const { ConfigManager } = loader()('../src/config/manager.ts');
const storage = new Map();

globalThis.songloft = {
  log: { info: () => {}, warn: () => {}, error: () => {} },
  storage: {
    get: async key => storage.get(key),
    set: async (key, value) => storage.set(key, value),
  },
};

async function mergeWithDefaults(commands) {
  const config = new ConfigManager();
  await config.saveVoiceCommands(commands);
  return config.getVoiceCommands();
}

// 场景 1：老配置里没有 play_index，应被补齐
{
  const old = [
    { type: 'play_playlist', keywords: ['播放歌单'], enabled: true },
    { type: 'play_song', keywords: ['播放歌曲'], enabled: true },
    { type: 'stop', keywords: ['停止'], enabled: true },
  ];
  const merged = await mergeWithDefaults(old);
  const playIndex = merged.find(c => c.type === 'play_index');
  assert.ok(playIndex, 'play_index should be appended');
  assert.ok(playIndex.keywords.includes('播放第'));
  // 老配置在前，新条目在末尾追加，不影响原顺序
  assert.equal(merged[0].type, 'play_playlist');
  assert.equal(merged[1].type, 'play_song');
  assert.equal(merged[2].type, 'stop');
}

// 场景 2：老配置已经含 play_index（例如用户改过关键词），不应重复添加
{
  const old = getDefaultVoiceCommands().map(c => ({ ...c }));
  const customIdx = old.findIndex(c => c.type === 'play_index');
  old[customIdx] = { ...old[customIdx], keywords: ['我的自定义'], enabled: false };
  const merged = await mergeWithDefaults(old);
  const playIndexEntries = merged.filter(c => c.type === 'play_index');
  assert.equal(playIndexEntries.length, 1, 'no duplicate play_index');
  assert.deepEqual(playIndexEntries[0].keywords, ['我的自定义']);
  assert.equal(playIndexEntries[0].enabled, false);
}

// 场景 3：set_play_mode 多 param 条目必须按 param 区分，用户禁用了一条不能把其他条丢掉
{
  const old = [
    { type: 'set_play_mode', keywords: ['随机'], param: 'random', enabled: false },
  ];
  const merged = await mergeWithDefaults(old);
  const modes = merged.filter(c => c.type === 'set_play_mode');
  const params = modes.map(m => m.param).sort();
  // 默认包含 random/single/singlePlay/loop/order 五个，用户已有 random，另外四个应被补齐
  assert.deepEqual(params.sort(), ['loop', 'order', 'random', 'single', 'singlePlay']);
  // 用户的 random 保留原样（enabled=false）
  const userRandom = modes.find(m => m.param === 'random');
  assert.equal(userRandom.enabled, false);
  assert.deepEqual(userRandom.keywords, ['随机']);
}

// 场景 4：空配置回退到完整默认列表
{
  const merged = await mergeWithDefaults([]);
  const defaults = getDefaultVoiceCommands();
  assert.equal(merged.length, defaults.length);
}

console.log('All voice_commands merge tests passed!');

test('upgrade adds the local song keyword once and keeps saved customizations', async () => {
  storage.clear();
  const config = new ConfigManager();
  const playSong = { type: 'play_song', keywords: ['播放歌曲', '听我点歌'], enabled: false };
  const stop = { type: 'stop', keywords: ['停止'], enabled: true };
  await config.saveVoiceCommands([playSong, stop]);

  await config.migratePlayLocalSongKeyword();
  await new ConfigManager().migratePlayLocalSongKeyword();
  const upgraded = await config.getVoiceCommands();
  assert.deepEqual(upgraded.slice(0, 2), [
    { ...playSong, keywords: [...playSong.keywords, '播放本地歌曲'] },
    stop,
  ]);

  await config.saveVoiceCommands([playSong, stop]);
  const restarted = new ConfigManager();
  await restarted.migratePlayLocalSongKeyword();
  assert.deepEqual((await restarted.getVoiceCommands()).slice(0, 2), [playSong, stop]);

  await restarted.saveVoiceCommands([]);
  const defaultPlaySong = (await restarted.getVoiceCommands()).find(command => command.type === 'play_song');
  assert.ok(defaultPlaySong.keywords.includes('播放本地歌曲'));
});

test('upgrade keeps an existing local song keyword in place', async () => {
  storage.clear();
  const config = new ConfigManager();
  const playSong = { type: 'play_song', keywords: ['播放本地歌曲', '播放歌曲'], enabled: true };
  await config.saveVoiceCommands([playSong]);

  await config.migratePlayLocalSongKeyword();
  assert.deepEqual((await config.getVoiceCommands())[0], playSong);
});

test('concurrent settings updates preserve both the search priority and unrelated fields', async t => {
  storage.clear();
  const originalSet = songloft.storage.set;
  t.after(() => { songloft.storage.set = originalSet; });
  let releaseWrite;
  const blocked = new Promise(resolve => { releaseWrite = resolve; });
  let notifyWrite;
  const writing = new Promise(resolve => { notifyWrite = resolve; });
  songloft.storage.set = async (key, value) => {
    if (JSON.parse(value).search_priority === 'external_first') {
      notifyWrite();
      await blocked;
    }
    await originalSet(key, value);
  };

  const config = new ConfigManager();
  const voiceUpdate = config.updateConfig({ search_priority: 'external_first' });
  await writing;
  const webUpdate = config.updateConfig({ volume_normalize: true });
  releaseWrite();
  await Promise.all([voiceUpdate, webUpdate]);
  const reloaded = await new ConfigManager().getConfig();
  assert.equal(reloaded.search_priority, 'external_first');
  assert.equal(reloaded.volume_normalize, true);
});
