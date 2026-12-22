import assert from 'node:assert/strict';
import test from 'node:test';
import { loader } from './chat_loader.mjs';

// 直链不入库模式：带签名的可播 mp3 走服务端纯转发 /api/v1/proxy，
// 裸链保持直推，不可播格式仍走 /api/v1/proxy/transcode 转码。
const load = loader({
  '../service/service': {},
  '../config/manager': {},
  '../indexing/manager': {},
  '../player/url_builder': {},
  '../utils/http': {
    getHostAPIBaseUrl: async () => 'http://127.0.0.1:58091',
    getHostBaseUrl: async () => 'http://192.168.1.10:58091',
  },
});
const { OnlineSearcher } = load('../src/voicecmd/online_searcher.ts');

function fixture(t) {
  const previous = globalThis.songloft;
  globalThis.songloft = {
    log: { info() {}, warn() {}, error() {} },
    plugin: { getToken: async () => 'plugin-token' },
  };
  t.after(() => { globalThis.songloft = previous; });

  const pushed = [];
  const searcher = new OnlineSearcher({
    getConfig: async () => ({
      external_search_enabled: false,
      external_search_timeout: 2,
      external_search_sources: [],
      external_search_no_import: true,
    }),
  });
  searcher.groupCoordinator = {
    playURL: async (_account, _device, url) => { pushed.push(url); return true; },
  };
  return { searcher, pushed };
}

const play = (searcher, url) => searcher.playSearchResult(
  { title: '晴天', artist: '周杰伦', url, duration: 200 },
  'acc', 'dev', {},
);

test('带签名参数的可播 mp3 走服务端纯转发代理，不直推', async t => {
  const { searcher, pushed } = fixture(t);
  const signed = 'https://audio.test/music.mp3?vkey=ABC123&guid=114514&uin=12345';
  assert.equal(await play(searcher, signed), true);
  assert.equal(pushed.length, 1);

  const url = new URL(pushed[0]);
  assert.equal(url.origin + url.pathname, 'http://192.168.1.10:58091/api/v1/proxy');
  assert.equal([...url.searchParams.keys()][0], 'access_token', 'access_token 必须首个参数（固件把 & 替换成空格的兼容）');
  assert.equal(url.searchParams.get('access_token'), 'plugin-token');
  assert.equal(url.searchParams.get('url'), signed, '原签名链作为 url 参数完整保留');
  assert.equal(url.searchParams.get('format'), null, '可播 mp3 不该走转码');
});

test('无签名参数的裸 mp3 仍原样直推（不一刀切）', async t => {
  const { searcher, pushed } = fixture(t);
  const plain = 'https://cdn.example.com/path/song.mp3?from=search&id=123';
  assert.equal(await play(searcher, plain), true);
  assert.deepEqual(pushed, [plain]);
});

test('不可播格式仍走转码代理（保留原行为）', async t => {
  const { searcher, pushed } = fixture(t);
  const webm = 'https://audio.test/q.webm';
  assert.equal(await play(searcher, webm), true);
  assert.equal(pushed.length, 1);

  const url = new URL(pushed[0]);
  assert.equal(url.pathname, '/api/v1/proxy/transcode');
  assert.equal(url.searchParams.get('format'), 'mp3');
  assert.equal(url.searchParams.get('url'), webm);
  assert.equal(url.searchParams.get('duration'), '200');
});

test('签名链大小写参数名也能识别', async t => {
  const { searcher, pushed } = fixture(t);
  const signed = 'https://audio.test/music.mp3?TOKEN=abc&SIGN=def';
  assert.equal(await play(searcher, signed), true);
  assert.match(pushed[0], /\/api\/v1\/proxy\?/);
  assert.ok(!pushed[0].includes('/transcode'));
});

test('server_host 未配置时签名链回退原样直推，不构造坏 URL', async t => {
  const loadNoHost = loader({
    '../service/service': {},
    '../config/manager': {},
    '../indexing/manager': {},
    '../player/url_builder': {},
    '../utils/http': {
      getHostAPIBaseUrl: async () => 'http://127.0.0.1:58091',
      getHostBaseUrl: async () => '',
    },
  });
  const { OnlineSearcher: SearcherNoHost } = loadNoHost('../src/voicecmd/online_searcher.ts');
  const previous = globalThis.songloft;
  globalThis.songloft = { log: { info() {}, warn() {}, error() {} }, plugin: { getToken: async () => 'token' } };
  t.after(() => { globalThis.songloft = previous; });

  const pushed = [];
  const searcher = new SearcherNoHost({
    getConfig: async () => ({ external_search_no_import: true }),
  });
  searcher.groupCoordinator = {
    playURL: async (_a, _d, url) => { pushed.push(url); return true; },
  };
  const signed = 'https://audio.test/music.mp3?vkey=abc';
  assert.equal(await play(searcher, signed), true);
  assert.deepEqual(pushed, [signed]);
});
