import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred, flush, loader } from './chat_loader.mjs';

const load = loader();
const { IndexingManager } = load('../src/indexing/manager.ts');
const { TaskExecutor } = load('../src/schedule/executor.ts');

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const original = globalThis.songloft;
  t.after(() => { globalThis.songloft = original; });
  const track = { id: 42, title: '开机测试曲目', artist: '测试歌手' };
  const playlist = { id: 7, name: '开机测试歌单', song_count: 1 };
  let reads = 0;
  globalThis.songloft = {
    log: { info() {}, warn() {}, error() {} },
    songs: { list: async () => [track] },
    playlists: {
      list: async () => {
        if (++reads === 1) throw new Error('interrupted');
        return [playlist];
      },
      getSongs: async () => [track],
    },
  };
  return { index: new IndexingManager(), track, playlist, reads: () => reads };
}

test('an interrupted startup refresh recovers while a scheduled task waits for the index', async t => {
  const { index, track, playlist, reads } = fixture(t);
  const accountId = 'account';
  const deviceId = 'speaker';
  const config = { getAccounts: async () => [{ id: accountId, devices: [{ device_id: deviceId }] }] };
  const plays = [];
  const players = {
    getOrCreate: async (account, device) => ({
      playPlaylistFromSong: async (playlistId, songId) => {
        plays.push({ account, device, playlistId, songId });
        return true;
      },
    }),
  };
  const executor = new TaskExecutor(config, {}, {}, players, index, {});
  const startup = index.refresh();
  const task = executor.execute({
    id: 'boot', name: '开机播放', action: 'play_playlist_from',
    target: { devices: [{ account_id: accountId, device_id: deviceId }] },
    params: { playlist_id: playlist.id, song_id: track.id },
  });
  const voiceWait = index.waitForReady();
  await flush();
  assert.equal(reads(), 1);
  assert.equal(index.getStatus().is_refreshing, true);
  assert.deepEqual(plays, []);

  t.mock.timers.tick(500);
  await flush();
  t.mock.timers.tick(0);
  await flush();
  assert.equal(index.getStatus().playlist_cache_ready, true);
  t.mock.timers.tick(50);
  assert.deepEqual(await startup, { success: true, songCount: 1, playlistCount: 1 });
  assert.equal(await voiceWait, true);
  assert.equal((await task)[0].success, true);
  assert.deepEqual(plays, [{ account: accountId, device: deviceId, playlistId: playlist.id, songId: track.id }]);
  assert.equal(index.getStatus().ready, true);
  assert.equal(reads(), 2);
});

test('a caller can time out while recovery keeps its bounded retry budget', async t => {
  const { index } = fixture(t);
  const blocked = deferred();
  const list = t.mock.method(songloft.playlists, 'list', () => blocked.promise);
  const short = index.waitForReady(200);
  const long = index.waitForReady(5_000);
  let ready;
  void long.then(result => { ready = result; });
  await flush();
  t.mock.timers.tick(200);
  assert.equal(await short, false);
  assert.equal(list.mock.callCount(), 1);

  blocked.reject(new Error('interrupted'));
  await flush();
  t.mock.timers.tick(500);
  await flush();
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(list.mock.callCount(), 3);
  assert.equal(index.getStatus().is_refreshing, false);
  assert.equal(ready, false);
  t.mock.timers.tick(10_000);
  assert.equal(list.mock.callCount(), 3);

  list.mock.mockImplementation(async () => []);
  t.mock.method(songloft.songs, 'list', async () => []);
  assert.equal(await index.waitForReady(), true);
  assert.equal(index.getStatus().playlist_count, 0);
  assert.equal(index.getStatus().song_count, 0);
  assert.equal(list.mock.callCount(), 4);
});

test('a scheduled task shares one index recovery budget across its target devices', async t => {
  const { index, playlist } = fixture(t);
  const list = t.mock.method(songloft.playlists, 'list', async () => { throw new Error('interrupted'); });
  const accountId = 'account';
  const devices = [{ device_id: 'speaker-1' }, { device_id: 'speaker-2' }];
  const config = { getAccounts: async () => [{ id: accountId, devices }] };
  const players = { getOrCreate: t.mock.fn() };
  const executor = new TaskExecutor(config, {}, {}, players, index, {});
  const task = executor.execute({
    id: 'boot', name: '开机播放', action: 'play_playlist',
    target: { devices: devices.map(device => ({ ...device, account_id: accountId })) },
    params: { playlist_id: playlist.id },
  });

  await flush();
  t.mock.timers.tick(500);
  await flush();
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(list.mock.callCount(), 3);
  assert.equal(players.getOrCreate.mock.callCount(), 0);
  const logs = await task;
  assert.deepEqual(logs.map(log => log.success), [false, false]);
  for (const log of logs) assert.match(log.message, /歌曲索引尚未就绪/);
});
