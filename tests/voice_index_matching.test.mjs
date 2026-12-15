import { loader as dependencyLoader } from './chat_loader.mjs';
const loadDependency = dependencyLoader();
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');

function loadSource(path, dependencies = {}) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const exports = {};
  new Function('require', 'exports', outputText)(name => {
    if (name === './library_playlist' || name === '../player/library_playlist') {
      return loadSource('../src/player/library_playlist.ts', {});
    }
    if (name.endsWith('/song_match')) return loadDependency('../src/indexing/song_match.ts');
    assert.ok(Object.hasOwn(dependencies, name), `unexpected dependency: ${name}`);
    return dependencies[name];
  }, exports);
  return exports;
}

const defaults = loadSource('../src/voicecmd/defaults.ts');
const sleepTimer = loadSource('../src/sleep_timer/index.ts');
const indexing = loadDependency('../src/indexing/manager.ts');
const { IndexingManager } = indexing;
const { MusicCommandService: VoiceEngine } = loadSource('../src/music/service.ts', {
  '../conversation/query': loadSource('../src/conversation/query.ts'),
  './guards': loadSource('../src/music/guards.ts'),
  '../playback/voice_resume': loadSource('../src/playback/voice_resume.ts', {
    './device_state': loadSource('../src/playback/device_state.ts'),
  }),
  '../playback/sleep_timer': loadSource('../src/playback/sleep_timer.ts', { '../sleep_timer': sleepTimer }),
  '../config/manager': {},
  '../account/manager': {},
  '../service/service': {},
  '../player/manager': { resolvePlaylistResumeStart: async () => null },
  '../indexing/manager': indexing,
  '../group/coordinator': {},
  '../player/url_builder': {},
  '../voicecmd/ai_analyzer': {},
  '../voicecmd/online_searcher': {},
  '../handlers/playlist': {},
  '../utils/http': {},
  '../utils/favorites': {},
  '../memory': {},
  '../sleep_timer': sleepTimer,
  '../voicecmd/defaults': defaults,
  '../voicecmd/custom': loadSource('../src/voicecmd/custom.ts', { '../sleep_timer': sleepTimer }),
  '../voicecmd/timer_intent': loadSource('../src/voicecmd/timer_intent.ts'),
});

globalThis.songloft = { log: { info() { }, warn() { }, error() { } } };

function createEngine(commands = defaults.getDefaultVoiceCommands()) {
  const actions = [];
  const engine = Object.create(VoiceEngine.prototype);
  engine.enabled = true;
  engine.configManager = {
    getVoiceCommands: async () => commands,
    getConfig: async () => ({ voice_memory_enabled: false }),
    getAIConfig: async () => ({ enabled: false }),
    getDevices: async () => [{ device_id: 'speaker' }],
  };
  engine.accountManager = { getAccounts: async () => [{ id: 'account' }] };
  engine.memoryService = { setMaxRecords: async () => { } };
  engine.onlineSearcher = { isExternalSearchConfigured: async () => false };
  engine.playlistManagerMap = { get: () => undefined, cancelHourlyResumes: () => { } };
  engine.indexingManager = {
    waitForReady: async () => true,
    findPlaylistByNameWithRefresh: async name => ({ name, songCount: 3 }),
    findSongByName: async () => null,
    findArtistSongIds: () => [],
    loadSongsByArtist: async () => [],
    findVoiceSong: async () => null,
  };
  engine.executePlayPlaylist = async name => { actions.push({ type: 'play_playlist', name }); };
  engine.executePlaySong = async name => { actions.push({ type: 'play_song', name }); return null; };
  engine.executePlayArtist = async name => { actions.push({ type: 'play_artist', name }); return null; };
  engine.executePlayIndexNumber = async index => { actions.push({ type: 'play_index', index }); };
  engine.executeNext = async () => { actions.push({ type: 'next' }); };
  engine.executeStop = async () => { actions.push({ type: 'stop' }); };
  engine.executeResume = async () => { actions.push({ type: 'resume' }); };
  engine.executeSetVolume = async () => { actions.push({ type: 'set_volume' }); };
  engine.executeSetPlayMode = async () => { actions.push({ type: 'set_play_mode' }); };
  engine.executeSleepTimer = async () => { actions.push({ type: 'sleep_timer' }); };
  return { engine, actions };
}

async function handleQuery(engine, query) {
  await engine.handleMessage({
    device_id: 'speaker',
    message: { response: { answer: [{ question: query }] } },
  });
}

for (const keyword of ['播放歌单', '播放列表', '放歌单']) {
  for (const name of ['第一周', '启蒙第一周', 'sss第二周', '第3周', '第三首', '第三']) {
    test(`playlist voice and test commands preserve the name: ${keyword}${name}`, async () => {
      const { engine, actions } = createEngine();
      await handleQuery(engine, `${keyword}${name}`);
      assert.deepEqual(actions, [{ type: 'play_playlist', name }]);
      const result = await engine.testCommand(`${keyword}${name}`, 'speaker');
      assert.equal(result.commandType, 'play_playlist');
      assert.equal(result.argument, name);
      assert.equal(result.search.found, true);
      assert.deepEqual(actions[1], { type: 'play_playlist', name });
    });
  }
}

test('song names containing ordinals reach song search', async () => {
  const { engine, actions } = createEngine();
  await handleQuery(engine, '播放歌曲第一天');
  assert.deepEqual(actions, [{ type: 'play_song', name: '第一天' }]);
});

test('the local song keyword alone uses the existing empty song name behavior', async () => {
  const { engine, actions } = createEngine();
  await handleQuery(engine, '播放本地歌曲');
  assert.deepEqual(actions, [{ type: 'play_song', name: '' }]);
  const result = await engine.testCommand('播放本地歌曲', 'speaker');
  assert.equal(result.keyword, '播放本地歌曲');
  assert.equal(result.argument, '');
});

test('invalid ordinal names fall through to a configured song keyword', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'play_song').keywords.push('播放');
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '播放第一周');
  assert.deepEqual(actions, [{ type: 'play_song', name: '第一周' }]);
});

for (const [query, index] of [
  ['播放第三首', 3],
  ['播放第300首', 300],
  ['请播放第一百二十首歌。', 120],
  ['跳到第 50 首', 50],
  ['切到第1首', 1],
  ['跳转到第500', 500],
  ['跳到第三百', 300],
]) {
  test(`valid index commands still execute through both entries: ${query}`, async () => {
    const { engine, actions } = createEngine();
    await handleQuery(engine, query);
    assert.deepEqual(actions, [{ type: 'play_index', index }]);
    const result = await engine.testCommand(query, 'speaker');
    assert.equal(result.commandType, 'play_index');
    assert.deepEqual(actions[1], { type: 'play_index', index });
  });
}

test('custom contiguous index keywords remain supported', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'play_index').keywords = ['定位到第'];
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '定位到第五首');
  assert.deepEqual(actions, [{ type: 'play_index', index: 5 }]);
});

test('index execution uses the matched command instead of an earlier ordinal', async () => {
  const { engine, actions } = createEngine();
  await handleQuery(engine, '第一周听过了，请播放第三首');
  assert.deepEqual(actions, [{ type: 'play_index', index: 3 }]);
});

for (const query of ['播放第几首', '播放第0首', '播放第1.5首', '播放第几首然后第三首']) {
  test(`invalid index commands do not execute: ${query}`, async () => {
    const { engine, actions } = createEngine();
    await handleQuery(engine, query);
    assert.deepEqual(actions, []);
    const result = await engine.testCommand(query, 'speaker');
    assert.equal(result.matched, false);
  });
}

test('disabled index commands do not execute', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'play_index').enabled = false;
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '播放第三首');
  assert.deepEqual(actions, []);
});

test('search commands retain fuzzy matching', async () => {
  const { engine, actions } = createEngine();
  await handleQuery(engine, '我今天想听晴天');
  assert.deepEqual(actions, [{ type: 'play_song', name: '晴天' }]);
});

for (const query of ['继续播放', '恢复播放', '继续', '接着播', '接着放', 'resume']) {
  test(`resume commands execute through the voice and test entries: ${query}`, async () => {
    const { engine, actions } = createEngine();
    await handleQuery(engine, query);
    assert.deepEqual(actions, [{ type: 'resume' }]);
    const result = await engine.testCommand(query, 'speaker');
    assert.equal(result.commandType, 'resume');
    assert.deepEqual(actions[1], { type: 'resume' });
  });
}

test('custom resume keywords remain supported', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'resume').keywords = ['接着听音乐'];
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '接着听音乐');
  await handleQuery(engine, '继续播放');
  assert.deepEqual(actions, [{ type: 'resume' }]);
});

test('disabled resume commands do not execute', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'resume').enabled = false;
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '继续播放');
  assert.deepEqual(actions, []);
  assert.equal((await engine.testCommand('继续播放', 'speaker')).matched, false);
});

test('resume is handled before memory and AI fallback', async () => {
  const { engine, actions } = createEngine();
  const fallbacks = [];
  engine.configManager.getConfig = async () => { fallbacks.push('memory'); return { voice_memory_enabled: false }; };
  engine.configManager.getAIConfig = async () => { fallbacks.push('AI'); return { enabled: false }; };
  await handleQuery(engine, '继续播放');
  assert.deepEqual(actions, [{ type: 'resume' }]);
  assert.deepEqual(fallbacks, []);
});

for (const [query, type] of [
  ['下一首', 'next'],
  ['停止播放', 'stop'],
  ['音量调到30', 'set_volume'],
  ['随机播放', 'set_play_mode'],
  ['30分钟后停止播放', 'sleep_timer'],
  ['30分钟后关闭', 'sleep_timer'],
]) {
  test(`other fixed controls remain effective: ${query}`, async () => {
    const { engine, actions } = createEngine();
    await handleQuery(engine, query);
    assert.deepEqual(actions, [{ type }]);
  });
}

for (const [keyword, type] of [
  ['播放歌单', 'play_playlist'],
  ['放歌单', 'play_playlist'],
  ['播放列表', 'play_playlist'],
  ['播放歌曲', 'play_song'],
  ['播放本地歌曲', 'play_song'],
  ['播放歌手', 'play_artist'],
]) {
  for (const name of ['继续听', '恢复播放', '下一首', '暂停', '随机播放', '取消收藏歌曲', '30分钟后停止播放', '十分钟后关闭电视', '播放歌曲晴天']) {
    test(`explicit search protects control words in the name through both entries: ${keyword}${name}`, async () => {
      const { engine, actions } = createEngine();
      await handleQuery(engine, `${keyword}${name}`);
      assert.deepEqual(actions, [{ type, name }]);
      const result = await engine.testCommand(`${keyword}${name}`, 'speaker');
      assert.equal(result.commandType, type);
      assert.equal(result.argument, name);
      assert.deepEqual(actions[1], { type, name });
    });
  }
}

test('an overlapping resume prefix cannot intercept an explicit playlist request', async () => {
  const { engine, actions } = createEngine();
  await handleQuery(engine, '继续播放歌单某某');
  const result = await engine.testCommand('继续播放歌单某某', 'speaker');
  assert.equal(result.commandType, 'play_playlist');
  assert.equal(result.argument, '某某');
  assert.deepEqual(actions, [
    { type: 'play_playlist', name: '某某' },
    { type: 'play_playlist', name: '某某' },
  ]);
});

test('custom search keywords protect their argument from longer control keywords', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'play_playlist').keywords = ['听列表'];
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '请听列表30分钟后停止播放');
  const result = await engine.testCommand('请听列表30分钟后停止播放', 'speaker');
  assert.equal(result.commandType, 'play_playlist');
  assert.equal(result.argument, '30分钟后停止播放');
  assert.deepEqual(actions, [
    { type: 'play_playlist', name: '30分钟后停止播放' },
    { type: 'play_playlist', name: '30分钟后停止播放' },
  ]);
});

test('disabled search commands do not protect names from enabled controls', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'play_playlist').enabled = false;
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '播放歌单继续听');
  const result = await engine.testCommand('播放歌单继续听', 'speaker');
  assert.equal(result.commandType, 'resume');
  assert.deepEqual(actions, [{ type: 'resume' }, { type: 'resume' }]);
});

test('built-in stop remains available through both entries when configured stop is disabled', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'stop').enabled = false;
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '暂停');
  const result = await engine.testCommand('暂停', 'speaker');
  assert.equal(result.commandType, 'stop');
  assert.deepEqual(actions, [{ type: 'stop' }, { type: 'stop' }]);
});

test('built-in stop does not intercept an enabled search command', async () => {
  const commands = defaults.getDefaultVoiceCommands();
  commands.find(command => command.type === 'stop').enabled = false;
  const { engine, actions } = createEngine(commands);
  await handleQuery(engine, '播放歌单暂停');
  const result = await engine.testCommand('播放歌单暂停', 'speaker');
  assert.equal(result.commandType, 'play_playlist');
  assert.deepEqual(actions, [
    { type: 'play_playlist', name: '暂停' },
    { type: 'play_playlist', name: '暂停' },
  ]);
});

async function createPlaylistEngine(t, playlists) {
  const previousHost = globalThis.songloft;
  t.after(() => { globalThis.songloft = previousHost; });
  const warnings = [];
  const speech = [];
  const plays = [];
  globalThis.songloft = {
    log: { info() { }, warn: line => warnings.push(line), error() { } },
    playlists: { list: async () => playlists, getSongs: async () => [] },
    songs: { list: async () => [] },
  };
  const index = new IndexingManager();
  assert.equal((await index.refresh()).success, true);
  assert.equal(await index.waitForPlaylistCache(), true);
  const { engine, actions } = createEngine();
  engine.indexingManager = index;
  delete engine.executePlayPlaylist;
  engine.playlistManagerMap.getOrCreate = async () => ({
    prepareForNewPlayback() { },
    getPrimary: () => ({ account_id: 'account', device_id: 'speaker' }),
    setAnnounceOnSongChange() { },
    play: async (...args) => { plays.push(args); return true; },
  });
  engine.minaService = {
    stopPlay: async () => true,
    textToSpeech: async (_account, _device, text) => { speech.push(text); },
  };
  return { engine, actions, warnings, speech, plays };
}

for (const name of ['继续听', '取消收藏歌曲', '不存在的歌单']) {
  test(`playlist voice request uses the real index and playback handler: ${name}`, async t => {
    const { engine, actions, warnings, speech, plays } = await createPlaylistEngine(t, [
      { id: 7, name: '继续听', song_count: 3 },
      { id: 8, name: '取消收藏歌曲', song_count: 4 },
    ]);
    await handleQuery(engine, `播放歌单${name}`);
    assert.deepEqual(actions, []);
    if (name === '不存在的歌单') {
      assert.deepEqual(plays, []);
      assert.deepEqual(speech, [`未找到歌单：${name}`]);
      assert.ok(warnings.includes(`[MusicCommandService] Playlist not found: ${name} (indexReady=true playlists=2 refreshing=false)`));
    } else {
      assert.deepEqual(plays, [[name === '继续听' ? 7 : 8, 0]]);
      assert.deepEqual(speech, []);
    }
  });
}

test('numbered story playlists use the complete number in voice playback and command testing', async t => {
  const volumeTen = '10_米小圈上学记十-小顽皮和老顽童';
  const volumeSixteen = '16_米小圈上学记十六-遇见猫先生';
  const { engine, plays, speech } = await createPlaylistEngine(t, [
    { id: 16, name: volumeSixteen, song_count: 4 },
    { id: 10, name: volumeTen, song_count: 3 },
  ]);

  await handleQuery(engine, '播放列表米小圈上学记十');
  assert.deepEqual(plays, [[10, 0]]);
  const result = await engine.testCommand('播放列表米小圈上学记十', 'speaker');
  assert.deepEqual(result.search, { kind: 'playlist', found: true, detail: `${volumeTen}（3 首）` });
  await handleQuery(engine, '播放列表米小圈上学记十六');
  assert.deepEqual(plays, [[10, 0], [10, 0], [16, 0]]);
  assert.deepEqual(speech, []);
});

test('a standalone playlist title ranks ahead of a shorter incidental substring', async t => {
  const { engine, plays } = await createPlaylistEngine(t, [
    { id: 25, name: '故事十周年', song_count: 4 },
    { id: 10, name: '10_故事十-一段更长的副标题', song_count: 3 },
  ]);

  await handleQuery(engine, '播放列表故事十');
  assert.deepEqual(plays, [[10, 0]]);
  await handleQuery(engine, '播放列表故事十周年');
  await handleQuery(engine, '播放列表十周年');
  assert.deepEqual(plays, [[10, 0], [25, 0], [25, 0]]);
});

test('a longer volume number alone does not satisfy a numbered playlist request', async t => {
  const { engine, plays, speech } = await createPlaylistEngine(t, [
    { id: 16, name: '16_故事十六-遇见猫先生', song_count: 4 },
    { id: 100, name: '100_童话集', song_count: 5 },
  ]);

  await handleQuery(engine, '播放歌单故事十');
  const result = await engine.testCommand('播放歌单童话集 10', 'speaker');
  assert.equal(result.search.found, false);
  assert.deepEqual(plays, []);
  assert.deepEqual(speech, ['未找到歌单：故事十', '未找到歌单：童话集 10']);
});

test('a numbered playlist request cannot use edit distance to substitute another episode', async t => {
  const { engine, plays, speech } = await createPlaylistEngine(t, [
    { id: 18, name: '故事十八', song_count: 4 },
    { id: 19, name: '故事第十九集', song_count: 5 },
    { id: 20, name: '17_故事二十-第十七集回顾', song_count: 6 },
    { id: 21, name: '第十八集', song_count: 2 },
  ]);

  await handleQuery(engine, '播放列表故事十七');
  const result = await engine.testCommand('播放列表故事第十七集。', 'speaker');
  await handleQuery(engine, '播放列表第十七集');
  assert.equal(result.search.found, false);
  assert.deepEqual(plays, []);
  assert.deepEqual(speech, ['未找到歌单：故事十七', '未找到歌单：故事第十七集。', '未找到歌单：第十七集']);
});

test('playlist episode numbers match across spoken and written formats', async t => {
  const volumeSeventeen = '17_童话故事第十七集-寻找森林里的朋友';
  const { engine, plays, speech } = await createPlaylistEngine(t, [
    { id: 18, name: '童话故事第18集', song_count: 4 },
    { id: 17, name: volumeSeventeen, song_count: 3 },
    { id: 105, name: '睡前故事105', song_count: 2 },
    { id: 10, name: '10_儿童故事', song_count: 2 },
  ]);

  await handleQuery(engine, '播放列表童话故事第 １７ 集。');
  const result = await engine.testCommand('播放列表童话故事17', 'speaker');
  assert.deepEqual(result.search, { kind: 'playlist', found: true, detail: `${volumeSeventeen}（3 首）` });
  await handleQuery(engine, '播放列表睡前故事一百零五');
  await handleQuery(engine, '播放列表儿童故事 10');
  assert.deepEqual(plays, [[17, 0], [17, 0], [105, 0], [10, 0]]);
  assert.deepEqual(speech, []);
});

test('playlist episode checks handle title separators and preserve literal weekday names', async t => {
  const { engine, plays, speech } = await createPlaylistEngine(t, [
    { id: 18, name: '冒险故事：第十八集', song_count: 4 },
    { id: 19, name: '冒险故事-19', song_count: 3 },
    { id: 1, name: '周一摇滚', song_count: 2 },
  ]);

  await handleQuery(engine, '播放列表冒险故事：第十七集');
  await handleQuery(engine, '播放列表冒险故事：第19集');
  await handleQuery(engine, '播放列表周一');
  assert.deepEqual(plays, [[19, 0], [1, 0]]);
  assert.deepEqual(speech, ['未找到歌单：冒险故事：第十七集']);
});
