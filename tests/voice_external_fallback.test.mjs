import assert from 'node:assert/strict';
import test from 'node:test';
import { loader } from './chat_loader.mjs';

const load = loader({
  '../playback/voice_resume': {},
  '../playback/sleep_timer': {},
  '../config/manager': {},
  '../account/manager': {},
  '../service/service': {},
  '../player/manager': { resolvePlaylistResumeStart: async () => null },
  '../group/coordinator': {},
  '../player/url_builder': {
    playbackOptionsOf: config => ({ forceMP3: config.force_mp3 }),
    URLBuilder: { buildSongURL: async song => `http://host${song.url}` },
  },
  '../voicecmd/ai_analyzer': {},
  '../handlers/playlist': {},
  '../utils/http': {
    getHostAPIBaseUrl: async () => 'http://host',
    getHostBaseUrl: async () => 'http://host',
  },
  '../utils/favorites': {},
  '../memory': {},
  '../sleep_timer': {},
});
const { MusicCommandService } = load('../src/music/service.ts');
const { OnlineSearcher } = load('../src/voicecmd/online_searcher.ts');
const song = { title: '忘情水', artist: '刘德华', url: 'https://source/song.mp3', duration: 240 };

function fixture(t, options = {}) {
  const previous = { songloft: globalThis.songloft, fetch: globalThis.fetch };
  t.after(() => { Object.assign(globalThis, previous); });
  const requests = [], pushes = [], speech = [], localPlays = [], queuePlays = [], events = [];
  const config = {
    search_priority: options.priority || 'parallel',
    external_search_enabled: options.enabled ?? true,
    external_search_sources: [
      { name: 'topone', enabled: true, url: 'https://topone/search', token: 'fixture-token' },
      { name: 'backup', enabled: true, url: 'https://backup/search', token: 'fixture-token' },
    ],
    external_search_timeout: 0.01,
    external_search_no_import: options.noImport || false,
    external_search_playlist_id: options.append || '',
    interrupt_tts_hint_enabled: false,
  };
  globalThis.songloft = {
    log: { info() { }, warn() { }, error() { } },
    plugin: { getToken: async () => 'fixture-token' },
    playlists: { getSongs: async () => options.localSongs || [] },
  };
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body });
    if (url.endsWith('/search')) {
      if (options.searchError) throw new Error('source unavailable');
      if (options.whitespaceMiss && /\s/.test(body.keyword)) return { status: 200, text: async () => JSON.stringify({ code: 404, data: null }) };
      return { status: 200, text: async () => JSON.stringify({ code: 0, data: options.miss || (options.firstMiss && url.includes('topone')) ? null : (options.searchSong || song) }) };
    }
    if (url === 'http://host/api/v1/songs/remote') {
      events.push('import');
      if (options.importError) throw new Error('import unavailable');
      return { text: async () => JSON.stringify({ songs: [{ id: 42, url: '/api/v1/songs/42/play' }] }) };
    }
    if (url === 'http://host/api/v1/playlists/7/songs') return {};
    assert.fail(`unexpected URL ${url}`);
  };
  const pm = {
    isPlaying: () => false,
    hasPlaylist: () => options.active || false,
    next: async () => { localPlays.push('next'); return true; },
    prepareForNewPlayback: () => events.push('prepare'),
    setAnnounceOnSongChange() { },
    getPrimary: () => ({ account_id: 'account', device_id: 'speaker' }),
    play: async (...args) => { localPlays.push(args); return true; },
    playPlaylistFromSong: async (...args) => { localPlays.push(args); return true; },
    playWithSongs: async (...args) => { localPlays.push(args); return true; },
    playStandaloneSong: async (track, index) => {
      assert.equal(index, engine.indexingManager);
      queuePlays.push(track); events.push('queue'); return options.playOK ?? true;
    },
    getCurrentSong: () => options.localSongs?.[0],
  };
  const engine = Object.create(MusicCommandService.prototype);
  engine.cancelPendingResume = () => events.push('cancel');
  engine.configManager = { getConfig: async () => config, getDevices: async () => [] };
  engine.playlistManagerMap = { get: () => pm, getOrCreate: async () => pm };
  engine.minaService = {
    stopPlay: async () => { events.push('stop'); return true; },
    textToSpeech: async (_account, _device, text) => speech.push(text),
    playURL: async (...args) => { events.push('push'); pushes.push(args); return options.playOK ?? true; },
  };
  engine.indexingManager = {
    isIndexReady: () => options.ready ?? true,
    waitForReady: async () => options.ready ?? true,
    refresh: async () => ({ success: options.ready ?? true }),
    waitForPlaylistCache: async () => true,
    isPlaylistCacheReady: () => true,
    findArtistSongIds: () => options.artistIds || [],
    loadSongsByArtist: async () => options.localSongs || [],
    findSongByName: async () => null,
    findVoiceSong: async () => null,
    findPlaylistByNameWithRefresh: async () => options.playlist || null,
    searchPlaylist: () => options.defaults || [],
    getStatus: () => ({ ready: true, playlist_count: 0, is_refreshing: false }),
    addImportedSong: (...args) => events.push(['index', ...args]),
  };
  engine.onlineSearcher = new OnlineSearcher(engine.configManager);
  return { engine, requests, pushes, speech, localPlays, queuePlays, events };
}

async function execute(engine, action, name, entry = 'ai') {
  if (entry === 'rule') {
    return engine.executeCommand({ command: { type: action }, keyword: '播放', argument: name }, 'account', 'speaker');
  }
  return engine.executeAIResult({ action, params: { [action === 'play_artist' ? 'artist' : 'playlist']: name }, confidence: 'high' }, 'account', 'speaker');
}

for (const [action, name] of [['play_artist', '刘德华'], ['play_playlist', '抖音热门榜']]) {
  for (const entry of ['ai', 'rule']) {
    for (const priority of ['local_first', 'external_first', 'parallel']) {
      test(`${entry} ${action} falls back to import and push (${priority})`, async t => {
        const f = fixture(t, { priority, firstMiss: true });
        const played = await execute(f.engine, action, name, entry);
        const searches = f.requests.filter(r => r.url.endsWith('/search'));
        assert.equal(searches.length, 2);
        for (const r of searches) assert.deepEqual(r.body, { keyword: name, quality: '320k' });
        assert.equal(f.requests.filter(r => r.url.endsWith('/songs/remote')).length, 1);
        assert.deepEqual(f.pushes, []);
        assert.deepEqual(f.queuePlays, [{ ...song, id: 42, url: '/api/v1/songs/42/play', type: 'remote' }]);
        assert.deepEqual(f.speech, []);
        assert.equal(f.events.filter(e => e === 'prepare').length, 1);
        assert.equal(f.events.filter(e => e === 'stop').length, 1);
        assert.ok(f.events.indexOf('import') < f.events.indexOf('queue'));
        assert.equal(f.events.filter(e => Array.isArray(e) && e[0] === 'index').length, 1);
        if (action === 'play_artist') assert.deepEqual(played, { songName: song.title, artist: song.artist });
      });
    }
  }
  for (const failure of ['disabled', 'miss', 'searchError', 'importError', 'playError']) {
    test(`${action} reports failure: ${failure}`, async t => {
      const f = fixture(t, { enabled: failure !== 'disabled', [failure]: true, playOK: failure !== 'playError' });
      await execute(f.engine, action, name);
      assert.equal(f.speech.length, 1);
      assert.ok(f.speech[0].includes(name));
      if (failure === 'disabled') assert.deepEqual(f.requests, []);
      if (['disabled', 'miss', 'searchError', 'importError'].includes(failure)) assert.deepEqual(f.pushes, []);
    });
  }
  test(`${action} keeps no-import playback in a temporary queue without importing`, async t => {
    const f = fixture(t, { noImport: true });
    await execute(f.engine, action, name);
    assert.equal(f.requests.filter(r => !r.url.endsWith('/search')).length, 0);
    assert.deepEqual(f.pushes, []);
    assert.equal(f.queuePlays[0].id, 0);
    assert.equal(f.queuePlays[0].url, song.url);
    assert.deepEqual(f.speech, []);
  });
  test(`${action} passes the player for configured playlist continuation`, async t => {
    const f = fixture(t, { append: '7' });
    await execute(f.engine, action, name);
    assert.ok(f.requests.some(r => r.url.endsWith('/playlists/7/songs')));
    assert.deepEqual(f.localPlays, [[7, 42]]);
    assert.deepEqual(f.pushes, []);
    assert.deepEqual(f.speech, []);
  });
  test(`${action} still searches externally when the index is unavailable`, async t => {
    const f = fixture(t, { ready: false });
    await execute(f.engine, action, name);
    assert.equal(f.queuePlays.length, 1);
    assert.deepEqual(f.speech, []);
  });
}

test('artist suffix is removed before external search', async t => {
  const f = fixture(t);
  await execute(f.engine, 'play_artist', '刘德华的歌曲');
  assert.equal(f.requests[0].body.keyword, '刘德华');
});

test('artist cache hit with no loadable songs falls back externally', async t => {
  const f = fixture(t, { artistIds: [9] });
  await execute(f.engine, 'play_artist', '刘德华');
  assert.equal(f.queuePlays.length, 1);
});

test('local artist songs keep random playback without external requests', async t => {
  const localSongs = [{ id: 9, title: '本地歌曲', artist: '刘德华' }];
  const f = fixture(t, { artistIds: [9], localSongs });
  await execute(f.engine, 'play_artist', '刘德华');
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.localPlays, [[localSongs, 0, 'random', '歌手: 刘德华', '刘德华']]);
});

test('artist voice playback loads only matching IDs while playlist cache is still loading', async t => {
  const tracks = [
    { id: 9, title: '合唱', artist: '周杰倫 / 王力宏', url: '/songs/9' },
    { id: 10, title: '独立曲目', artist: 'Jay周杰伦', url: '/songs/10' },
    { id: 11, title: '其他歌曲', artist: '刘德华', url: '/songs/11' },
  ];
  const f = fixture(t, { localSongs: tracks });
  const reads = [];
  let playlistReads = 0;
  let release;
  const playlist = new Promise(resolve => { release = resolve; });
  songloft.songs = {
    list: async () => tracks,
    getById: async id => {
      reads.push(id);
      return tracks.find(track => track.id === id);
    },
  };
  songloft.playlists = {
    list: async () => [{ id: 7, name: '目录歌单' }],
    getSongs: async () => {
      playlistReads++;
      return playlist;
    },
  };
  const { IndexingManager } = load('../src/indexing/manager.ts');
  f.engine.indexingManager = new IndexingManager();
  await f.engine.indexingManager.refresh();

  try {
    await execute(f.engine, 'play_artist', '周杰伦', 'rule');
    assert.deepEqual(reads, [9, 10]);
    assert.equal(playlistReads, 1);
    assert.deepEqual(f.localPlays[0][0], tracks.slice(0, 2));
    assert.equal(f.localPlays[0][2], 'random');
    assert.deepEqual(f.requests, []);
  } finally {
    release([tracks[0]]);
    await f.engine.indexingManager.waitForPlaylistCache();
  }
});

test('local playlist hit keeps playlist playback without external requests', async t => {
  const f = fixture(t, { playlist: { id: 7, name: '抖音热门榜', songCount: 2 } });
  await execute(f.engine, 'play_playlist', '抖音热门榜');
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.localPlays, [[7, 0]]);
});

test('empty named playlist falls back externally', async t => {
  const f = fixture(t, { playlist: { id: 7, name: '抖音热门榜', songCount: 0 } });
  await execute(f.engine, 'play_playlist', '抖音热门榜');
  assert.equal(f.queuePlays.length, 1);
  assert.deepEqual(f.localPlays, []);
});

test('empty playlist argument resumes the active playlist without searching', async t => {
  const f = fixture(t, { active: true });
  await f.engine.executePlayPlaylist('', 'account', 'speaker');
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.localPlays, ['next']);
});

test('empty playlist argument with no defaults does not search an empty keyword', async t => {
  const f = fixture(t);
  await f.engine.executePlayPlaylist('', 'account', 'speaker');
  assert.deepEqual(f.requests, []);
});

test('empty artist argument does not trigger external search', async t => {
  const f = fixture(t);
  await f.engine.executePlayArtist('的歌曲', 'account', 'speaker');
  assert.deepEqual(f.requests, []);
});

test('search preview explains the external fallback without executing it', async t => {
  const f = fixture(t);
  for (const [type, name] of [['play_artist', '刘德华'], ['play_playlist', '抖音热门榜']]) {
    const preview = await f.engine.previewSearch(type, name);
    assert.equal(preview.found, false);
    assert.ok(preview.detail.includes('外部搜索'));
  }
  assert.deepEqual(f.requests, []);
});

for (const priority of ['local_first', 'external_first', 'parallel']) {
  for (const entry of ['ai', 'rule']) {
    test(`${entry} play_song imports and pushes after whitespace retry (${priority})`, async t => {
      const f = fixture(t, { priority, whitespaceMiss: true, searchSong: { ...song, title: '山峰山峰等等我 男生合唱版' } });
      const name = '山峰山峰等等我 男生合唱版';
      if (entry === 'ai') {
        await f.engine.executeAIResult({ action: 'play_song', params: { name }, confidence: 'high' }, 'account', 'speaker');
      } else {
        await f.engine.executeCommand({ command: { type: 'play_song' }, keyword: '播放', argument: name }, 'account', 'speaker');
      }
      const searches = f.requests.filter(r => r.url.endsWith('/search'));
      assert.equal(searches.length, 4);
      assert.deepEqual(searches.slice(2).map(r => r.body), [0, 1].map(() => ({ keyword: name.replace(/\s/g, ''), hint: { title: name.replace(/\s/g, '') }, quality: '320k' })));
      assert.equal(f.requests.filter(r => r.url.endsWith('/songs/remote')).length, 1);
      assert.equal(f.queuePlays[0].url, '/api/v1/songs/42/play');
      assert.deepEqual(f.speech, []);
      assert.equal(f.events.filter(e => e === 'prepare').length, 1);
      assert.equal(f.events.filter(e => e === 'stop').length, 1);
    });
  }
}

for (const priority of ['local_first', 'external_first', 'parallel']) {
  test(`real index and HTTP search play the intended radio without importing unrelated topone (${priority})`, async t => {
    const radio = { id: 1933, title: 'CCTV九纪录', artist: '', type: 'radio', url: '/api/v1/songs/1933/play' };
    const f = fixture(t, { priority, localSongs: [radio], searchSong: { ...song, title: '记录', artist: '轻松频率' } });
    globalThis.songloft.songs = { list: async () => [radio], getById: async () => radio };
    globalThis.songloft.playlists.list = async () => [{ id: 7, name: '电台', song_count: 1 }];
    const { IndexingManager } = load('../src/indexing/manager.ts');
    f.engine.indexingManager = new IndexingManager();
    await f.engine.indexingManager.refresh();
    await f.engine.indexingManager.waitForPlaylistCache();
    const result = await f.engine.executeCommand({ command: { type: 'play_song' }, keyword: '播放', argument: 'cctv9记录' }, 'account', 'speaker');
    assert.equal(result.songId, 1933);
    assert.equal(f.localPlays.length, 1);
    assert.deepEqual(f.localPlays[0].slice(0, 2), [7, 1933]);
    assert.deepEqual(f.queuePlays, []);
    assert.equal(f.requests.filter(r => r.url.endsWith('/songs/remote')).length, 0);
    assert.equal(f.requests.filter(r => r.url.endsWith('/search')).length, priority === 'local_first' ? 0 : 2);
    assert.deepEqual(f.speech, []);
    assert.equal(f.events.filter(e => e === 'stop').length, 1);
  });
}

function voiceMessage(query) {
  return {
    account_id: 'account', device_id: 'speaker',
    message: { response: { answer: [{ question: query }] } },
  };
}

async function enableVoiceRules(f, config = {}) {
  const values = new Map();
  globalThis.songloft.storage = {
    get: async key => values.get(key),
    set: async (key, value) => { values.set(key, value); },
  };
  const { ConfigManager } = loader()('../src/config/manager.ts');
  const manager = new ConfigManager();
  await manager.saveConfig({ ...(await f.engine.configManager.getConfig()), ...config });
  f.engine.configManager = manager;
  f.engine.onlineSearcher = new OnlineSearcher(manager);
  f.engine.enabled = true;
  f.engine.playlistManagerMap.cancelHourlyResumes = () => {};
  f.engine.memoryService = { setMaxRecords: async () => {} };
  f.engine.tryHandleMemory = async () => assert.fail('voice search unexpectedly consulted memory');
  f.engine.queueMemorySuccess = () => assert.fail('voice search unexpectedly wrote memory');
  f.engine.aiAnalyzer = { analyze: async () => assert.fail('voice search unexpectedly consulted AI') };
  return { manager, ConfigManager };
}

for (const priority of ['parallel', 'local_first', 'external_first']) {
  test(`explicit local requests never call external search, including on a miss (${priority})`, async t => {
    const f = fixture(t, { priority });
    const { manager } = await enableVoiceRules(f, { voice_memory_enabled: true });
    let memoryHits = 0;
    f.engine.tryHandleMemory = async () => { memoryHits++; return true; };
    await manager.saveAIConfig({ enabled: true });

    assert.equal(await f.engine.handleMessage(voiceMessage('播放本地歌曲 忘情水')), true);
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.speech, ['本地没有找到可播放的歌曲：忘情水']);
    assert.equal(memoryHits, 0);

    const track = { ...song, id: 5, url: '/api/v1/songs/5/play' };
    f.engine.indexingManager.findVoiceSong = async () => ({ source: 'remote_song', song: track });
    const result = await f.engine.testCommand('播放本地歌曲 忘情水', 'speaker', 'account');
    assert.equal(result.source, 'rule');
    assert.equal(result.search.found, true);
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.queuePlays, [track]);
    assert.equal((await manager.getConfig()).search_priority, priority);
  });
}

test('search priority commands upgrade disabled, persist each mode, and affect ordinary song search', async t => {
  const f = fixture(t);
  const { manager, ConfigManager } = await enableVoiceRules(f, { voice_memory_enabled: false, force_mp3: true });
  await manager.saveVoiceCommands([{ type: 'play_song', keywords: ['播放歌曲'], enabled: true }]);
  const commands = await manager.getVoiceCommands();
  const modeCommands = commands.filter(command => command.type === 'set_search_priority');
  assert.deepEqual(modeCommands.map(command => [command.param, command.enabled]), [
    ['local_first', false], ['external_first', false], ['parallel', false],
  ]);
  assert.equal(await f.engine.handleMessage(voiceMessage('切到线上找')), false);
  assert.deepEqual(f.speech, []);
  await manager.saveVoiceCommands(commands.map(command =>
    command.type === 'set_search_priority' ? { ...command, enabled: true } : command));

  const local = { ...song, id: 5, url: '/api/v1/songs/5/play' };
  f.engine.indexingManager.findVoiceSong = async () => ({ source: 'remote_song', song: local, matchScore: 100 });
  for (const [phrase, mode, label, trackId] of [
    ['只听本地的', 'local_first', '本地优先', 5],
    ['切到线上找。', 'external_first', '外部源优先', 42],
  ]) {
    assert.equal(await f.engine.handleMessage(voiceMessage(phrase)), true);
    assert.equal(f.speech.at(-1), `好，搜索策略已切到${label}`);
    const reloaded = await new ConfigManager().getConfig();
    assert.equal(reloaded.search_priority, mode);
    assert.equal(reloaded.force_mp3, true);
    assert.equal(await f.engine.handleMessage(voiceMessage('播放歌曲 忘情水')), true);
    assert.equal(f.queuePlays.at(-1).id, trackId);
  }

  await manager.saveAIConfig({ enabled: true });
  const result = await f.engine.testCommand('两边都搜', 'speaker', 'account');
  assert.equal(result.commandType, 'set_search_priority');
  assert.equal((await new ConfigManager().getConfig()).search_priority, 'parallel');
  assert.equal(f.speech.at(-1), '好，搜索策略已切到并行搜索');
  for (const query of ['今天想切到线上找歌', '切到更好的线上', '播放歌曲 两边都搜']) {
    assert.notEqual(await f.engine.fixedControlType(query), 'set_search_priority');
  }
});

test('a customized search strategy phrase can end with punctuation', async t => {
  const f = fixture(t);
  const { manager } = await enableVoiceRules(f);
  await manager.saveVoiceCommands([{
    type: 'set_search_priority', keywords: ['改用曲库！'], enabled: true, param: 'local_first',
  }]);

  for (const phrase of ['改用曲库！', '改用曲库', '改用曲库。']) {
    await manager.updateConfig({ search_priority: 'parallel' });
    assert.equal(await f.engine.handleMessage(voiceMessage(phrase)), true);
    assert.equal((await manager.getConfig()).search_priority, 'local_first');
  }
  assert.deepEqual(f.speech, Array(3).fill('好，搜索策略已切到本地优先'));
  assert.equal(await f.engine.fixedControlType('请问如何改用曲库！'), undefined);
});

test('search priority confirmation protects active playback and reports a failed write', async t => {
  const f = fixture(t);
  const { manager } = await enableVoiceRules(f);
  await manager.saveVoiceCommands([{
    type: 'set_search_priority', keywords: ['切到线上找'], enabled: true, param: 'external_first',
  }]);
  const player = f.engine.playlistManagerMap.get();
  player.isPlaying = () => true;
  player.getPlaybackRevision = () => 1;
  player.suspendForVoiceInteraction = () => f.events.push('suspend');
  f.engine.scheduleSmartResume = () => f.events.push('resume');
  f.engine.minaService.textToSpeech = async (_account, _device, speech) => f.events.push(speech);
  const store = globalThis.songloft.storage.set;
  globalThis.songloft.storage.set = async () => { throw new Error('fixture storage failed'); };

  await assert.rejects(f.engine.handleMessage(voiceMessage('切到线上找')), /fixture storage failed/);
  assert.equal((await manager.getConfig()).search_priority, 'parallel');
  assert.deepEqual(f.events, ['cancel', 'suspend', '搜索策略保存失败，请稍后再试', 'resume']);

  globalThis.songloft.storage.set = store;
  assert.equal(await f.engine.handleMessage(voiceMessage('切到线上找')), true);
  assert.equal((await manager.getConfig()).search_priority, 'external_first');
  assert.deepEqual(f.events.slice(-4), ['cancel', 'suspend', '好，搜索策略已切到外部源优先', 'resume']);
});
