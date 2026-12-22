import assert from 'node:assert/strict';
import test from 'node:test';
import { loader } from './chat_loader.mjs';

// 查重路径依赖 getHostAPIBaseUrl 拿宿主地址；其余依赖给空替身即可。
const load = loader({
  '../service/service': {},
  '../player/url_builder': {
    playbackOptionsOf: config => ({ forceMP3: config.force_mp3 }),
    URLBuilder: { buildSongURL: async song => `http://host${song.url}` },
  },
  '../config/manager': {},
  '../indexing/manager': {},
  '../group/coordinator': {},
  '../utils/http': { getHostAPIBaseUrl: async () => 'http://host' },
});
const { OnlineSearcher } = load('../src/voicecmd/online_searcher.ts');

const jsonResp = (data, status = 200) => ({
  ok: status < 400,
  status,
  text: async () => (typeof data === 'string' ? data : JSON.stringify(data)),
});

function fixture(t, { existing = null } = {}) {
  const previous = globalThis.songloft;
  globalThis.songloft = {
    log: { info() {}, warn() {}, error() {} },
    plugin: { getToken: async () => 'fixture-token' },
    // 老实现会走 songs.list 拉全曲库；这里一旦被调用就记下来，断言它不该被走到。
    songs: {
      list: async () => { throw new Error('不应拉全曲库做查重'); },
    },
  };
  t.after(() => { globalThis.songloft = previous; });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, init });
    if (url.includes('/api/v1/songs/remote')) {
      // 唯一键冲突：宿主判定已存在，不回新行 → 触发 findExistingSong 回退
      return jsonResp({ count: 0, songs: [] });
    }
    if (url.includes('/api/v1/songs?keyword=')) {
      return jsonResp({ songs: existing ? [existing] : [], total: existing ? 1 : 0 });
    }
    return jsonResp({ code: 0, data: null });
  });
  const searcher = new OnlineSearcher({
    getConfig: async () => ({
      external_search_enabled: true,
      external_search_timeout: 1,
      external_search_no_import: false,
      external_search_sources: [
        { name: 'topone', enabled: true, url: 'https://topone.test/search', token: 'fixture-token' },
      ],
    }),
  });
  return { searcher, requests };
}

test('入库返回空（唯一键冲突）时查重走宿主 keyword 过滤，不拉全曲库', async t => {
  const existing = { id: 42, title: '晴天', artist: '周杰伦', type: 'remote', url: '/api/v1/songs/42/play' };
  const { searcher, requests } = fixture(t, { existing });
  const song = { title: '晴天', artist: '周杰伦', url: 'https://source.test/qing.mp3', duration: 240 };

  const mina = { playURL: async () => true };
  const ok = await searcher.playSearchResult(song, 'account', 'device', mina);
  assert.equal(ok, true, '复用已存在的 remote 歌应播放成功');

  const probe = requests.find(r => r.url.includes('/api/v1/songs?keyword='));
  assert.ok(probe, '查重应改用宿主 keyword 过滤');
  assert.equal(decodeURIComponent(/keyword=([^&]*)/.exec(probe.url)[1]), '晴天');
  assert.match(probe.url, /limit=50/, '先筛到几十条再精确比对，不拉全库');
  assert.match(probe.url, /exclude_playlist_labels=none/, '与索引口径一致，隐藏歌单里的也算');
});

test('keyword 过滤没命中时不抛错、返回未找到', async t => {
  const { searcher, requests } = fixture(t, { existing: null });
  const song = { title: '晴天', artist: '周杰伦', url: 'https://source.test/qing.mp3', duration: 240 };
  const mina = { playURL: async () => true };

  const ok = await searcher.playSearchResult(song, 'account', 'device', mina);
  assert.equal(ok, false, '查重无结果则无法播放');
  assert.ok(requests.some(r => r.url.includes('/api/v1/songs?keyword=')), '仍走 keyword 查重');
});
