import assert from 'node:assert/strict';
import test from 'node:test';
import { loader } from './chat_loader.mjs';

const library = [1, 2, 3].map(id => ({
  id, title: 'Song ' + id, artist: 'Artist', album: '', duration: id === 3 ? 0 : 90,
  type: id === 3 ? 'radio' : 'local', is_live: id === 3, url: '/api/v1/songs/' + id + '/play',
}));

async function setup(t) {
  const pushes = [];
  const notifications = [];
  const batches = [];
  const cached = { observedAt: Date.now() };
  const config = {
    getConfig: async () => ({ server_host: 'https://music.example', radio_force_mp3: true }),
    getDeviceGroups: async () => [],
    updateDevice: async () => {},
    savePlaylistProgress: async () => {},
  };
  globalThis.songloft = {
    log: { info() {}, error() {}, warn() {} },
    mediaPlayers: {
      registerProvider: async options => notifications.push(options.protocol_version),
      notifyChanged: async () => notifications.push('changed'),
    },
    playlists: { getById: async () => ({}), getSongs: async () => library.slice(0, 2) },
    plugin: { getToken: async () => '' },
  };
  const http = {
    getHostBaseUrl: () => 'https://music.example',
    callHostAPI: async (_method, path, body) => {
      if (path !== '/api/v1/songs/batch') return {};
      batches.push(body.ids.length);
      return { songs: Object.fromEntries(library.map(song => [song.id, song])) };
    },
  };
  const load = loader({
    '../utils/http': http,
    '../config/manager': { playlistProgressScope: () => 'account:speaker' },
    './playlist': {
      DEVICE_STATUS_TTL: 5000,
      getDeviceStatusCache: () => cached,
      resolvePlayerStatus: async () => ({ ...manager.getStatus(), volume: 55 }),
      updateDeviceStatusCache: () => {},
    },
  });
  const { PlaylistManager } = load('../src/player/manager.ts');
  const { createRouter } = load('../../../toolchain/packages/plugin-sdk/src/index.ts');
  const { registerMediaPlayerHandlers } = load('../src/handlers/media_players.ts');
  const router = createRouter();
  const mina = {
    playURLs: async (_targets, url, _metadata, current) => {
      assert.equal(current(), true);
      pushes.push(url);
      return [true];
    },
    pausePlayVerified: async () => 'paused',
    stopPlay: async () => true,
    resumePlay: async () => true,
  };
  const manager = new PlaylistManager('account', 'speaker', mina, config);
  t.after(() => { manager.cleanup(); delete globalThis.songloft; });
  await registerMediaPlayerHandlers(router, {
    getAccounts: async () => [{ id: 'account' }],
    getManagedDevices: async () => [{ device_id: 'speaker', device_name: 'Room' }],
  }, config, { get: () => manager, getOrCreate: async () => manager }, mina, {}, () => {});
  const list = async () => JSON.parse((await router.handle({ method: 'GET', path: '/_host/media-players/list' })).body).devices[0];
  const { id } = await list();
  const send = async (path, body, expected = path === 'action' ? 204 : 200) => {
    const response = await router.handle({
      method: 'POST', path: '/_host/media-players/' + path,
      body: JSON.stringify({ id, ...body }),
    });
    assert.equal(response.statusCode, expected, path + ' ' + response.body);
    return response.body && JSON.parse(response.body);
  };
  return { manager, list, send, pushes, notifications, batches, http, config };
}

test('SDK to real manager: duplicate items, seek while paused, queue and session fencing', async t => {
  const { manager, list, send, pushes, notifications } = await setup(t);
  assert.equal(notifications[0], 2);
  assert.deepEqual((await list()).supported_sources, ['song', 'playlist', 'queue', 'radio']);
  const { session_id } = await send('play', {
    request_id: 'first', source: { type: 'queue', song_ids: [2, 1, 2], start_index: 2 },
    position: 12.7, play_mode: 'loop', expected_session_id: '',
  });
  assert.match(pushes[0], /songs\/2\/play.*seek=12/);
  const current = await list();
  assert.equal(current.session_id, session_id);
  assert.equal(current.queue.current_index, 2);
  assert.equal(current.play_mode, 'loop');
  assert.equal(current.media.song_id, 2);
  const page = await send('queue', { session_id, offset: 1, limit: 2, queue_revision: 1 });
  assert.deepEqual(page.items.map(s => [s.index, s.song_id]), [[1, 1], [2, 2]]);
  await send('action', { action: 'play_at', index: 1, session_id, queue_revision: 1 });
  assert.match(pushes.at(-1), /songs\/1\/play/);
  await send('action', { action: 'pause', session_id });
  await send('action', { action: 'seek', position: 89, session_id });
  assert.match(pushes.at(-1), /seek=86/);
  assert.equal((await list()).playback_state, 'paused');
  await send('action', { action: 'set_play_mode', play_mode: 'single', session_id });
  assert.equal((await list()).play_mode, 'single');
  await manager.removeSongFromMemory(2);
  await send('action', { action: 'play_at', index: 0, session_id, queue_revision: 1 }, 409);
  assert.equal((await list()).queue.revision, 2);
  await send('play', { request_id: 'other', expected_session_id: '', source: { type: 'song', song_id: 1 } }, 409);
  const replacement = await send('play', {
    request_id: 'new', expected_session_id: session_id, source: { type: 'playlist', playlist_id: 1, song_id: 2 }, play_mode: 'order',
  });
  assert.notEqual(replacement.session_id, session_id);
  assert.equal((await list()).queue.playlist_id, 1);
  await send('action', { action: 'stop', session_id }, 409);
  await send('queue', { session_id, offset: 0, limit: 1 }, 409);
  assert.equal(manager.isPlaying(), true);
  assert.ok(notifications.includes('changed'));
  await send('action', { action: 'stop', session_id: replacement.session_id });
  assert.equal((await list()).session_id, undefined);
});

test('batch lookup, radio, missing songs and interrupted queue loading', async t => {
  const { manager, list, send, pushes, batches, http } = await setup(t);
  await send('play', { request_id: 'radio', source: { type: 'radio', song_id: 3 } });
  assert.match(pushes[0], /songs\/3\/play/);
  assert.equal((await list()).media.is_live, true);
  assert.ok(!(await list()).capabilities.includes('seek'));
  await send('action', { action: 'seek', position: 1 }, 409);
  await send('play', { request_id: 'missing', source: { type: 'song', song_id: 9 } }, 404);
  assert.equal(pushes.length, 1);
  await send('play', { request_id: 'batch', source: { type: 'queue', song_ids: Array(201).fill(1), start_index: 200 } });
  assert.deepEqual(batches.slice(-2), [200, 1]);
  assert.equal((await list()).queue.current_index, 200);
  const original = http.callHostAPI;
  http.callHostAPI = async (...args) => {
    const result = await original(...args);
    manager.initWithSongs(library.slice(0, 2), 1, 'loop', 1);
    return result;
  };
  await send('play', { request_id: 'stale', source: { type: 'song', song_id: 1 }, expected_session_id: (await list()).session_id }, 409);
  assert.equal(pushes.length, 2);
  assert.equal(manager.getCurrentSong().id, 2);
});

test('an external renderer owner cannot be interrupted by an idle selection', async t => {
  const { manager, list, send, pushes } = await setup(t);
  await manager.beginExternalPlayback(() => {});
  assert.deepEqual((await list()).supported_sources, []);
  await send('play', { request_id: 'late', expected_session_id: '', source: { type: 'song', song_id: 1 } }, 409);
  assert.equal(manager.isExternalPlayback(), true);
  assert.equal(pushes.length, 0);
});

test('a missing or local-only playback address permits control but never advertises a usable input', async t => {
  const { list, send, config, pushes } = await setup(t);
  const { session_id } = await send('play', { request_id: 'valid', source: { type: 'song', song_id: 1 } });
  for (const server_host of ['', '  ', 'http://127.0.0.1:58091']) {
    config.getConfig = async () => ({ server_host });
    const device = await list();
    assert.deepEqual(device.supported_sources, []);
    assert.ok(device.capabilities.includes('pause'));
    await send('play', { request_id: 'invalid', expected_session_id: session_id, source: { type: 'song', song_id: 2 } }, 409);
  }
  await send('action', { action: 'pause', session_id });
  assert.equal(pushes.length, 1);
});

test('a delayed playlist load cannot replace an intervening playback choice', async t => {
  const { manager, list, send, pushes } = await setup(t);
  const { session_id } = await send('play', { request_id: 'initial', source: { type: 'song', song_id: 1 } });
  songloft.playlists.getSongs = async () => {
    manager.initWithSongs(library.slice(0, 2), 1, 'loop', 1);
    return library.slice(0, 2);
  };
  await send('play', { request_id: 'delayed', expected_session_id: session_id,
    source: { type: 'playlist', playlist_id: 1, song_id: 1 } }, 409);
  assert.equal(pushes.length, 1);
  assert.equal(manager.getCurrentSong().id, 2);
  assert.notEqual((await list()).session_id, session_id);
});

test('a replacement while persisting never acknowledges the wrong queue as a successful start', async t => {
  const { manager, send, config } = await setup(t);
  let replaced = false;
  config.updateDevice = async () => {
    if (replaced) return;
    replaced = true;
    await manager.playTemporaryQueue(library.slice(0, 2), { startIndex: 1, mode: 'loop' });
  };
  await send('play', { request_id: 'late', expected_session_id: '', source: { type: 'song', song_id: 1 } }, 503);
  assert.equal(manager.getCurrentSong().id, 2);
});
