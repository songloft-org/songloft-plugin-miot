import assert from 'node:assert/strict';
import test from 'node:test';
import { loader, deferred, flush } from './chat_loader.mjs';
import { storageOf } from './chat_fixture.mjs';
const load = loader();
const { songMatchScore, normalizeSongMatchThreshold, prepareVoiceField, prepareVoiceQuery } = load('../src/indexing/song_match.ts');
const { IndexingManager } = load('../src/indexing/manager.ts');
const { MusicCommandService } = load('../src/music/service.ts');
const { ConfigManager } = load('../src/config/manager.ts');
const { registerConfigHandlers } = load('../src/handlers/config.ts');
const { createRouter } = load('../../../toolchain/packages/plugin-sdk/src/index.ts');

test('voice homophones and digits outrank a partial external title without AI', () => {
  for (const query of ['cctv九记录', 'cctv9纪录', 'CCTV9记录']) {
    assert.ok(songMatchScore(query, 'CCTV九纪录') >= 70, query);
    assert.ok(songMatchScore(query, '记录', '轻松频率') < 70, query);
  }
  assert.equal(songMatchScore('到香', '稻香'), 95);
  assert.equal(songMatchScore('红豆', '紅豆'), 100);
  assert.equal(songMatchScore('Love Story', 'Love Story'), 100);
  assert.equal(songMatchScore('周杰伦 稻香', '稻香', '周杰伦'), 100);
  assert.ok(songMatchScore('林俊杰 稻香', '稻香', '周杰伦') < 70);
  assert.ok(songMatchScore('完全不同歌曲', '记录') < 70);
  assert.equal(songMatchScore('', '记录'), 0);
  assert.equal(normalizeSongMatchThreshold(undefined), 70);
  assert.equal(normalizeSongMatchThreshold(NaN), 70);
  assert.equal(normalizeSongMatchThreshold(Infinity), 70);
  assert.equal(normalizeSongMatchThreshold(-1), 0);
  assert.equal(normalizeSongMatchThreshold(101), 100);
});

test('score bounds keep every accepted voice score, including an exact threshold tie', () => {
  const titles = ['CCTV九纪录', '明天，你好', '清花瓷', '青花瓷 Live', '漂亮男孩', 'Love Story', '春江花月夜', '下雨天'];
  const artists = ['', '周杰伦', '刘若英', 'Taylor Swift'];
  for (const query of [...titles, 'CCTV9记录', '明天你好 明天你好', '周杰伦 青花瓷', 'Taylor Swift Love Story', '春江月夜']) {
    const matcher = prepareVoiceQuery(query);
    for (const title of titles) {
      for (const artist of artists) {
        const titleField = prepareVoiceField(title), artistField = prepareVoiceField(artist);
        const score = matcher.score(titleField, artistField);
        for (const threshold of [0, 30, 70, 90, 100, score]) {
          const actual = matcher.score(titleField, artistField, threshold);
          if (score >= threshold) assert.equal(actual, score, JSON.stringify({ query, title, artist, threshold }));
          else assert.ok(actual < threshold);
        }
      }
    }
  }
});

for (const inPlaylist of [true, false]) {
  test(`voice threshold reaches ${inPlaylist ? 'playlist' : 'standalone'} lookup without changing strict search`, async t => {
    const song = { id: 1933, title: 'CCTV九纪录', artist: '', type: 'radio', url: '/radio' };
    const previous = globalThis.songloft;
    t.after(() => { globalThis.songloft = previous; });
    globalThis.songloft = {
      log: { info() { }, warn() { }, error() { } },
      songs: { list: async () => [song], getById: async () => song },
      playlists: { list: async () => inPlaylist ? [{ id: 1, name: '电台', song_count: 1 }] : [], getSongs: async () => [song] },
    };
    const index = new IndexingManager();
    await index.refresh();
    await index.waitForPlaylistCache();
    assert.deepEqual(index.searchSong('cctv九记录'), []);
    assert.equal(index.searchSong('cctv九记录', 70)[0]?.id, 1933);
    assert.deepEqual(index.searchSong('cctv九记录', 100), []);
    if (inPlaylist) assert.equal((await index.findSongByName('cctv九记录', 70))?.songId, 1933);
    else assert.equal((await index.findVoiceSong('cctv九记录', 70))?.song.id, 1933);
  });
}

function engine(t, threshold = 70) {
  const previous = globalThis.songloft;
  t.after(() => { globalThis.songloft = previous; });
  globalThis.songloft = { log: { info() { }, warn() { }, error() { } } };
  const service = Object.create(MusicCommandService.prototype);
  service.configManager = { getConfig: async () => ({ song_match_threshold: threshold }) };
  return service;
}

function externalSong(song) {
  song = { ...song, plugin_entry_path: 'fixture', source_data: { id: 'fixture' } };
  return {
    isExternalSearchConfigured: async () => true,
    searchWithStatus: async (_keyword, _hint, accept) =>
      await accept(song, false) ? { song, best: false } : 'unavailable',
  };
}

test('a true local miss consults the live library without refreshing songs or playlists', async t => {
  const service = engine(t);
  const current = { id: 13, title: '青花瓷', artist: '周杰伦', url: '/songs/13' };
  const lowScore = { id: 14, title: '青花', artist: '其他歌手', album: '青花瓷', url: '/songs/14' };
  let listCalls = 0;
  const searched = [];
  songloft.songs = {
    list: async () => { listCalls++; return []; },
    search: async query => {
      searched.push(query);
      return query === current.title ? [lowScore, current] : [lowScore];
    },
  };
  songloft.playlists = { list: async () => [] };
  service.indexingManager = new IndexingManager();
  await service.indexingManager.refresh();
  assert.equal((await service.findLocalSongCandidate('青花瓷'))?.song.id, current.id);
  assert.equal(await service.findLocalSongCandidate('完全无关的曲目'), null);
  assert.equal(listCalls, 1);
  assert.deepEqual(searched, ['青花瓷', '完全无关的曲目', '曲目 完全无关']);
});

for (const priority of ['LocalFirst', 'ExternalFirst', 'Parallel']) {
  test(`${priority} rejects unrelated topone before importing or playing`, async t => {
    const service = engine(t);
    service.indexingManager = { waitForReady: async () => true, findVoiceSong: async () => null };
    service.onlineSearcher = externalSong({ title: '记录', artist: '轻松频率' });
    service.playSongCandidate = () => assert.fail('rejected result must have no playback/import side effects');
    assert.equal(await service[`executePlaySong${priority}`]('cctv九记录', 'cctv九记录', { title: 'cctv九记录' }, {}, 'a', 'd'), null);
  });
}

test('parallel waits for slower stronger local candidate, ties prefer local, playback failure reuses search results', async t => {
  for (const externalTitle of ['CCTV九记录频道', 'CCTV九纪录']) {
    const service = engine(t), local = deferred(), played = [];
    let searches = 0;
    service.findLocalSongCandidate = () => { searches++; return local.promise; };
    service.findExternalSongCandidate = async () => { searches++; return { source: 'external_search', song: { title: externalTitle, artist: '' } }; };
    service.isCandidateUrlHealthy = async () => true;
    service.playSongCandidate = async candidate => { played.push(candidate.source); return played.length === 1 ? null : { songName: externalTitle }; };
    const result = service.executePlaySongParallel('CCTV九纪录', 'CCTV九纪录', null, {}, 'a', 'd');
    await flush();
    assert.deepEqual(played, []);
    local.resolve({ source: 'local_index', loc: { songTitle: 'CCTV九纪录', artist: '' } });
    assert.ok(await result);
    assert.deepEqual(played, ['local_index', 'external_search']);
    assert.equal(searches, 2);
  }
});

test('parallel higher external score wins even when local returns first', async t => {
  const service = engine(t), played = [];
  service.findLocalSongCandidate = async () => ({ source: 'local_index', loc: { songTitle: 'CCTV九记录频道', artist: '' } });
  service.findExternalSongCandidate = async () => ({ source: 'external_search', song: { title: 'CCTV九纪录', artist: '' } });
  service.isCandidateUrlHealthy = async () => true;
  service.playSongCandidate = async candidate => { played.push(candidate.source); return {}; };
  await service.executePlaySongParallel('CCTV九纪录', 'CCTV九纪录', null, {}, 'a', 'd');
  assert.deepEqual(played, ['external_search']);
});

test('a short song title does not match part of a longer artist name', () => {
  assert.equal(songMatchScore('传奇', '传奇', '王菲'), 100);
  assert.ok(songMatchScore('传奇', '月亮之上', '凤凰传奇') < 70);
  assert.ok(songMatchScore('传奇', '最炫民族风', '凤凰传奇') < 70);
  // 完整歌手名、常见简称、多歌手署名和双语署名仍可命中。
  assert.ok(songMatchScore('凤凰传奇', '月亮之上', '凤凰传奇') >= 70);
  assert.ok(songMatchScore('杰伦 稻香', '稻香', '周杰伦') >= 70);
  assert.ok(songMatchScore('周杰伦 稻香', '稻香', '周杰伦 / 王力宏') >= 70);
  assert.ok(songMatchScore('周杰伦 稻香', '稻香', 'Jay周杰伦') >= 70);
  assert.ok(songMatchScore('邓紫棋 泡沫', '泡沫', 'G.E.M.邓紫棋') >= 70);
  assert.ok(songMatchScore('Taylor Swift Love Story', 'Love Story', 'Taylor Swift') >= 70);
});

test('voice lookup misses an unrelated artist-only match and still finds the exact title', async t => {
  const service = engine(t);
  const phoenix = [
    { id: 1, title: '月亮之上', artist: '凤凰传奇', type: 'music', url: '/song/1' },
    { id: 2, title: '最炫民族风', artist: '凤凰传奇', type: 'music', url: '/song/2' },
  ];
  const legend = { id: 3, title: '传奇', artist: '王菲', type: 'music', url: '/song/3' };
  const createIndex = async songs => {
    globalThis.songloft.songs = {
      list: async () => songs,
      getById: async id => songs.find(song => song.id === id),
      search: async () => songs,
    };
    globalThis.songloft.playlists = {
      list: async () => [{ id: 7, name: '列表', song_count: songs.length }],
      getSongs: async () => songs,
    };
    const index = new IndexingManager();
    assert.equal((await index.refresh()).success, true);
    assert.equal(await index.waitForPlaylistCache(), true);
    return index;
  };

  service.indexingManager = await createIndex(phoenix);
  assert.equal(await service.findLocalSongCandidate('传奇'), null);
  assert.equal((await service.indexingManager.findVoiceSong('凤凰传奇', 70))?.loc?.songId, 1);

  service.indexingManager = await createIndex([...phoenix, legend]);
  const candidate = await service.findLocalSongCandidate('传奇');
  assert.equal(candidate?.source, 'local_index');
  assert.equal(candidate?.loc.songTitle, '传奇');
  assert.equal(candidate?.loc.artist, '王菲');
});

test('config handler persists and reloads the threshold, including zero and limits', async t => {
  storageOf(t);
  const manager = new ConfigManager(), router = createRouter();
  registerConfigHandlers(router, manager, {}, {}, {}, {});
  const request = async (method, body) => {
    const response = await router.handle({ method, path: '/config', body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal(response.statusCode, 200);
    return JSON.parse(response.body);
  };
  assert.equal((await new ConfigManager().getConfig()).song_match_threshold, 70);
  assert.equal((await request('GET')).data.song_match_threshold, 70);
  for (const [value, expected] of [[85, 85], [0, 0], [-10, 0], [101, 100], ['bad', 70], [null, 70]]) {
    assert.equal((await request('POST', { song_match_threshold: value })).success, true);
    assert.equal((await new ConfigManager().getConfig()).song_match_threshold, expected);
    assert.equal((await request('GET')).data.song_match_threshold, expected);
  }
});

for (const priority of ['LocalFirst', 'ExternalFirst', 'Parallel']) {
  test(`${priority} forwards voice threshold and falls back from bad external result to local radio`, async t => {
    const service = engine(t), played = [];
    service.indexingManager = {
      waitForReady: async () => true,
      findVoiceSong: async (query, threshold) => {
        assert.equal(query, 'cctv9记录'); assert.equal(threshold, 70);
        return { source: 'local_index', loc: { songId: 1933, songTitle: 'CCTV九纪录', artist: '' } };
      },
    };
    service.onlineSearcher = externalSong({ title: '记录', artist: '轻松频率' });
    service.isCandidateUrlHealthy = async () => true;
    service.playSongCandidate = async candidate => { played.push(candidate); return { songId: candidate.loc.songId }; };
    const result = await service[`executePlaySong${priority}`]('cctv9记录', 'cctv9记录', { title: 'cctv9记录' }, {}, 'a', 'd');
    assert.equal(result.songId, 1933);
    assert.equal(played.length, 1);
    assert.equal(played[0].source, 'local_index');
  });
}

test('tightening external threshold prevents a formerly accepted homophone from playing', async t => {
  const service = engine(t, 100);
  service.onlineSearcher = externalSong({ title: 'CCTV九纪录', artist: '' });
  assert.equal(await service.findExternalSongCandidate('cctv九记录', { title: 'cctv九记录' }), null);
  service.configManager.getConfig = async () => ({ song_match_threshold: 70 });
  assert.equal((await service.findExternalSongCandidate('cctv九记录', { title: 'cctv九记录' })).source, 'external_search');
});

test('command preview uses the same voice threshold as actual playback', async t => {
  const service = engine(t, 85);
  service.indexingManager = {
    waitForReady: async () => true,
    findArtistSongIds: () => [],
    findSongByName: async (query, threshold) => {
      assert.equal(query, 'cctv九记录'); assert.equal(threshold, 85);
      return { songTitle: 'CCTV九纪录', playlistName: '电台' };
    },
  };
  assert.equal((await service.previewSearch('play_song', 'cctv九记录')).found, true);
});

for (const standalone of [false, true]) {
  test(`artist connector finds a real indexed song: standalone=${standalone}`, async (t) => {
    const song = {
      id: 91,
      title: '菊花台',
      artist: '周杰伦',
      type: 'music',
      url: '/song',
    };
    const service = engine(t);
    globalThis.songloft.songs = {
      list: async () => [song],
      getById: async () => song,
      search: async () => [],
    };
    globalThis.songloft.playlists = {
      list: async () =>
        standalone ? [] : [{ id: 2, name: '专辑', song_count: 1 }],
      getSongs: async () => [song],
    };
    const index = new IndexingManager();
    await index.refresh();
    await index.waitForPlaylistCache();
    service.indexingManager = index;
    const candidate = await service.findLocalSongCandidate('周杰伦的菊花台');
    assert.equal(candidate?.source, standalone ? 'remote_song' : 'local_index');
    assert.equal(standalone ? candidate.song.id : candidate.loc.songId, 91);
    assert.equal(await service.findLocalSongCandidate('林俊杰的菊花台'), null);
  });
}
test('literal title with 的 is searched first and never rewritten on a hit', async (t) => {
  const service = engine(t),
    queries = [];
  service.indexingManager = {
    waitForReady: async () => true,
    findArtistSongIds: () => [],
    findVoiceSong: async (query) => {
      queries.push(query);
      return { source: 'local_index', loc: { songTitle: '我的歌声里', artist: '曲婉婷' } };
    },
  };
  assert.ok(await service.findLocalSongCandidate('我的歌声里'));
  assert.deepEqual(queries, ['我的歌声里']);
});

test('parallel ranking preserves the validated artist-title score', async (t) => {
  const service = engine(t),
    played = [];
  const exact = { songTitle: '菊花台', artist: '周杰伦' };
  service.indexingManager = {
    waitForReady: async () => true,
    findArtistSongIds: () => [],
    findVoiceSong: async (query) => (query === '菊花台 周杰伦' ? { source: 'local_index', loc: exact } : null),
  };
  service.findExternalSongCandidate = async () => ({
    source: 'external_search',
    song: { title: '周杰伦的菊花台', artist: '翻唱' },
  });
  service.playSongCandidate = async (candidate) => {
    played.push(candidate.source);
    return {};
  };
  assert.ok(
    await service.executePlaySongParallel(
      '周杰伦的菊花台',
      '周杰伦的菊花台',
      null,
      {},
      'a',
      'd',
    ),
  );
  assert.deepEqual(played, ['local_index']);
});

test('a split query survives playback retry rather than reverting to the raw connector', async (t) => {
  const service = engine(t);
  service.indexingManager = {
    waitForReady: async () => true,
    findArtistSongIds: () => [],
    findVoiceSong: async (query) =>
      query === '菊花台 周杰伦'
        ? { source: 'local_index', loc: { songTitle: '菊花台', artist: '周杰伦' } }
        : null,
  };
  const candidate = await service.findLocalSongCandidate('周杰伦的菊花台');
  service.playIndexedSong = async (_loc, _pm, query) => {
    assert.equal(query, '菊花台 周杰伦');
    return null;
  };
  await service.playSongCandidate(
    candidate,
    { setAnnounceOnSongChange() {} },
    '周杰伦的菊花台',
    '周杰伦的菊花台',
    'a',
    'd',
  );
});
