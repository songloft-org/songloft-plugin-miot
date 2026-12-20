import assert from 'node:assert/strict';
import test from 'node:test';
import { loader } from './chat_loader.mjs';

const http = {
  getHostBaseUrl: () => 'http://host.test',
  callHostAPI: async () => ({}),
  fetchWithRedirects: async () => ({ response: { status: 200, text: () => '{"code":0,"data":{"code":0}}' } }),
};
const load = loader({
  '../utils/http': http,
  '../utils/cookie': { CookieJar: class { } },
  '../utils/debug': { isDebugLog: () => false },
});
const { MinaService } = load('../src/service/service.ts');
const { registerDeviceHandlers } = load('../src/handlers/device.ts');

const url = 'http://host.test/api/v1/songs/7/play?access_token=fixture-token';
const config = {
  touchscreen_lyrics_enabled: true,
  default_cover_id: 'fallback-id',
  indicator_light_enabled: true,
  music_api_model_disabled: [],
};

function fixture(hardware = 'LX06') {
  const prepared = [];
  const client = {
    preparePlayByUrl: async (deviceId, playbackURL, hw, disabled, keepLight, customAudioId, lyricsMode) => {
      prepared.push({ deviceId, playbackURL, hardware: hw, customAudioId, lyricsMode });
      return async () => true;
    },
    reservePlaybackQueue: () => ({ ready: Promise.resolve(), release() { } }),
  };
  const service = new MinaService({ getMinaClient: () => client }, { getConfig: async () => config });
  service.getDeviceIdentity = async () => ({ hardware });
  const routes = new Map();
  const router = {
    get: (path, fn) => routes.set('GET ' + path, fn),
    post: (path, fn) => routes.set('POST ' + path, fn),
  };
  registerDeviceHandlers(router, service, {}, {}, { playURL: () => true });
  const post = (path, body) => routes.get('POST ' + path)({ body: JSON.stringify(body), query: '' });
  return { service, prepared, post };
}

test('play-url without metadata keeps lyrics mode on with an empty target', async () => {
  const h = fixture();
  assert.equal(await h.service.playURL('account', 'LX06', url), true);
  assert.equal(h.prepared[0].lyricsMode.enabled, true);
  assert.equal(h.prepared[0].lyricsMode.metadata, undefined);
  assert.equal(h.prepared[0].customAudioId, 'fallback-id');
});

test('play-meta registers the metadata consumed by the next play-url', async () => {
  const h = fixture();
  await h.post('/mina/play-meta', { account_id: 'account', device_id: 'LX06', title: '孤勇者', artist: '陈奕迅' });
  assert.equal(await h.service.playURL('account', 'LX06', url), true);
  assert.deepEqual(h.prepared[0].lyricsMode.metadata, { title: '孤勇者', artist: '陈奕迅' });
});

test('play-meta accepts song_name and singer, and ignores entries without a title', async () => {
  const h = fixture();
  await h.post('/mina/play-meta', { account_id: 'account', device_id: 'LX06', artist: '只有歌手' });
  await h.post('/mina/play-meta', { account_id: 'account', device_id: 'LX06', song_name: '漠河舞厅', singer: '柳爽' });
  assert.equal(await h.service.playURL('account', 'LX06', url), true);
  assert.deepEqual(h.prepared[0].lyricsMode.metadata, { title: '漠河舞厅', artist: '柳爽' });
});

test('queued metadata expires after twenty seconds', async () => {
  const original = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    const h = fixture();
    await h.post('/mina/play-meta', { account_id: 'account', device_id: 'LX06', title: '孤勇者', artist: '陈奕迅' });
    now += 21000;
    assert.equal(await h.service.playURL('account', 'LX06', url), true);
    assert.equal(h.prepared[0].lyricsMode.metadata, undefined);
  } finally {
    Date.now = original;
  }
});

test('a resent play-url within five seconds reuses the served metadata', async () => {
  const original = Date.now;
  let now = 100000;
  Date.now = () => now;
  try {
    const h = fixture();
    await h.post('/mina/play-meta', { account_id: 'account', device_id: 'LX06', title: '孤勇者', artist: '陈奕迅' });
    await h.service.playURL('account', 'LX06', url);
    now += 1000;
    await h.service.playURL('account', 'LX06', url);
    assert.deepEqual(h.prepared[1].lyricsMode.metadata, { title: '孤勇者', artist: '陈奕迅' });

    now += 6000;
    await h.service.playURL('account', 'LX06', url);
    assert.equal(h.prepared[2].lyricsMode.metadata, undefined, 'stale metadata must not leak into the next song');
  } finally {
    Date.now = original;
  }
});

test('the queue keeps at most four pending entries per device', async () => {
  const h = fixture();
  for (const title of ['第一首', '第二首', '第三首', '第四首', '第五首']) {
    await h.post('/mina/play-meta', { account_id: 'account', device_id: 'LX06', title, artist: '歌手' });
  }
  const seen = [];
  for (let index = 0; index < 4; index++) {
    await h.service.playURL('account', 'LX06', url);
    seen.push(h.prepared[index].lyricsMode.metadata.title);
  }
  assert.deepEqual(seen, ['第二首', '第三首', '第四首', '第五首']);
});

test('group playback copies the lead device metadata to every member', async () => {
  const h = fixture();
  await h.post('/mina/play-meta', { account_id: 'account', device_id: 'LX06', title: '孤勇者', artist: '陈奕迅' });
  const results = await h.service.playURLs([
    { account_id: 'account', device_id: 'LX06' },
    { account_id: 'account', device_id: 'OH2P' },
  ], url);
  assert.deepEqual(results, [true, true]);
  assert.equal(h.prepared.length, 2);
  for (const call of h.prepared) {
    assert.deepEqual(call.lyricsMode.metadata, { title: '孤勇者', artist: '陈奕迅' });
  }
});
