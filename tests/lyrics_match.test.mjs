import assert from 'node:assert/strict';
import test from 'node:test';
import { loader } from './chat_loader.mjs';

const http = {
  getHostBaseUrl: () => 'http://host.test',
  callHostAPI: async () => ({}),
  fetchWithRedirects: async () => ({ response: { status: 200, text: () => '{}' } }),
};
const load = loader({
  '../utils/http': http,
  '../utils/cookie': { CookieJar: class { } },
  '../utils/debug': { isDebugLog: () => false },
});
const { MinaHTTPClient } = load('../src/mina/client.ts');

const logs = [];
globalThis.songloft = {
  log: { info: text => logs.push(text), warn: text => logs.push(text), error: text => logs.push(text) },
  plugin: { getToken: async () => 'fixture-token' },
};

function clientWith(songList) {
  const client = new MinaHTTPClient({ user_id: 'fixture', device_id: 'fixture', services: { micoapi: { service_token: 'fixture' } } });
  client.doPostRequest = async () => ({ data: { songList } });
  return client;
}

test('searchAudioId prefers the candidate whose title and artist both match', async () => {
  const client = clientWith([
    { audioID: 'wrong-artist', name: '孤勇者', artist: { name: '某翻唱歌手' } },
    { audioID: 'right', name: '孤勇者', artist: { name: '陈奕迅' } },
  ]);
  assert.equal(await client.searchAudioId({ title: '孤勇者', artist: '陈奕迅' }), 'right');
  assert.ok(logs.some(line => line.includes('reason=name+artist hit')));
});

test('searchAudioId splits multi-artist strings when comparing', async () => {
  const client = clientWith([
    { audioID: 'gem', name: '光年之外', artist: { name: 'G.E.M. 邓紫棋' } },
    { audioID: 'cover', name: '光年之外', artist: { name: '翻唱' } },
  ]);
  assert.equal(await client.searchAudioId({ title: '光年之外', artist: '邓紫棋/G.E.M.' }), 'gem');
});

test('searchAudioId falls back to the best same-name candidate when the artist misses', async () => {
  const client = clientWith([
    { audioID: 'ban-dun', name: '漠河舞厅', artist: { name: '半吨兄弟' } },
    { audioID: 'dj-version', name: '漠河舞厅', artist: { name: '某 DJ' } },
  ]);
  assert.equal(await client.searchAudioId({ title: '漠河舞厅', artist: '柳爽' }), 'ban-dun');
  assert.ok(logs.some(line => line.includes('reason=name-only')));
});

test('searchAudioId keeps the same song when only the version marker differs', async () => {
  const client = clientWith([
    { audioID: 'live-version', name: '漠河舞厅 (Live)', artist: { name: '柳爽' } },
    { audioID: 'studio', name: '漠河舞厅', artist: { name: '半吨兄弟' } },
  ]);
  assert.equal(await client.searchAudioId({ title: '漠河舞厅', artist: '柳爽' }), 'live-version');
});

test('searchAudioId accepts a title that only differs by a version suffix', async () => {
  const client = clientWith([
    { audioID: 'live-version', name: '晴天 (Live)', artist: { name: '周杰伦' } },
  ]);
  assert.equal(await client.searchAudioId({ title: '晴天', artist: '周杰伦' }), 'live-version');
});

test('searchAudioId returns an empty id instead of an unrelated first result', async () => {
  const client = clientWith([
    { audioID: 'unrelated', name: '七里香', artist: { name: '周杰伦' } },
  ]);
  assert.equal(await client.searchAudioId({ title: '稻香', artist: '周杰伦' }), '');
  assert.ok(logs.some(line => line.includes('no same-name match')));
});

test('searchAudioId returns an empty id for an empty query or an empty song list', async () => {
  const empty = clientWith([]);
  assert.equal(await empty.searchAudioId({ title: '', artist: '' }), '');
  assert.equal(await empty.searchAudioId({ title: '孤勇者', artist: '陈奕迅' }), '');
});

test('searchAudioId still accepts the legacy "title-artist" string form', async () => {
  const client = clientWith([
    { audioID: 'right', name: '孤勇者', artist: { name: '陈奕迅' } },
  ]);
  assert.equal(await client.searchAudioId('孤勇者-陈奕迅'), 'right');
});
