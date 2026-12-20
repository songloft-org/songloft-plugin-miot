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
const { registerDeviceHandlers } = load('../src/handlers/device.ts');

const url = 'http://host.test/api/v1/songs/7/play?access_token=fixture-token';

function fixture() {
  const routes = new Map();
  const router = {
    get: (path, fn) => routes.set('GET ' + path, fn),
    post: (path, fn) => routes.set('POST ' + path, fn),
  };
  const calls = [];
  const group = { playURL: async (account, device, playbackURL, song) => { calls.push({ account, device, playbackURL, song }); return true; } };
  registerDeviceHandlers(router, {}, {}, {}, group);
  return { calls, play: body => routes.get('POST /mina/play-url')({ body: JSON.stringify(body), query: '' }) };
}

test('/mina/play-url forwards the title and artist so the device can match real lyrics', async () => {
  const h = fixture();
  await h.play({ account_id: 'account', device_id: 'LX06', url, title: '孤勇者', artist: '陈奕迅' });
  assert.deepEqual(h.calls[0], {
    account: 'account',
    device: 'LX06',
    playbackURL: url,
    song: { title: '孤勇者', artist: '陈奕迅' },
  });
});

test('/mina/play-url accepts the song_name and singer aliases', async () => {
  const h = fixture();
  await h.play({ account_id: 'account', device_id: 'LX06', url, song_name: '漠河舞厅', singer: '柳爽' });
  assert.deepEqual(h.calls[0].song, { title: '漠河舞厅', artist: '柳爽' });
});

test('title wins over song_name and artist wins over singer', async () => {
  const h = fixture();
  await h.play({ account_id: 'account', device_id: 'LX06', url, title: '晴天', song_name: '旧标题', artist: '周杰伦', singer: '旧歌手' });
  assert.deepEqual(h.calls[0].song, { title: '晴天', artist: '周杰伦' });
});

test('a legacy three-field body keeps the previous behaviour without metadata', async () => {
  const h = fixture();
  await h.play({ account_id: 'account', device_id: 'LX06', url });
  assert.equal(h.calls[0].song, undefined);
  assert.equal(h.calls[0].playbackURL, url);
});
