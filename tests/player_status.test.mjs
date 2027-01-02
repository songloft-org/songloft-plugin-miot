import { loader as dependencyLoader } from "./chat_loader.mjs";
const loadDependency = dependencyLoader();
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const ts = require("typescript");

function loadSource(path, dependencies) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
  });
  const exports = {};
  new Function("require", "exports", outputText)((name) => {
    if (name === "./playlist_page") {
      return {
        playlistPage: async () =>
          assert.fail("pagination is covered by playlist_page.test.mjs"),
      };
    }
    if (
      name === "./library_playlist" ||
      name === "../player/library_playlist"
    ) {
      return loadSource("../src/player/library_playlist.ts", {});
    }
    if (name.endsWith("/song_match"))
      return loadDependency("../src/indexing/song_match.ts");
    assert.ok(
      Object.hasOwn(dependencies, name),
      `unexpected dependency: ${name}`,
    );
    return dependencies[name];
  }, exports);
  return exports;
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

async function flush() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

for (const stored of [{}, { conversation_poll_interval: 1 }, { conversation_poll_interval: 7 }]) {
  test(`config defaults to 2 seconds and preserves stored interval ${stored.conversation_poll_interval}`, async () => {
    const original = globalThis.songloft;
    const { ConfigManager } = loadSource('../src/config/manager.ts', {
      '../chat/types': loadDependency('../src/chat/types.ts'),
      '../memory/types': loadSource('../src/memory/types.ts', {}),
      '../voicecmd/defaults': loadSource('../src/voicecmd/defaults.ts', {}),
    });
    globalThis.songloft = { storage: { get: async () => JSON.stringify(stored) } };
    try {
      const config = await new ConfigManager().getConfig();
      assert.equal(config.conversation_poll_interval, stored.conversation_poll_interval ?? 2);
    } finally {
      globalThis.songloft = original;
    }
  });
}

async function withStatus(run) {
  const original = { now: Date.now, songloft: globalThis.songloft };
  let now = 100000;
  Date.now = () => now;
  globalThis.songloft = { log: { info() { }, warn() { }, error() { } } };
  const handlers = loadSource('../src/handlers/playlist.ts', {
    '../utils/server_host': loadSource('../src/utils/server_host.ts', {}),
    '@songloft/plugin-sdk': {},
    '../player/manager': {},
    '../config/manager': {},
    '../utils/http': {},
    '../utils/favorites': {},
    // 收藏成员判断有独立测试，这里不需要真实实现
    '../utils/playlist_membership': { isSongInPlaylist: async () => false },
  });
  const resets = [];
  let localPosition = 20;
  let sample = { status: 1, volume: 40, play_song_detail: { position: 5000, duration: 300000 } };
  let readSample = async () => ({ data: { info: JSON.stringify(sample) } });
  const manager = {
    getStatus: () => ({ state: 'playing', position: localPosition, duration: 300 }),
    getPosition: () => localPosition,
    getStreamSeekOffsetSec: () => 0,
    getPlaybackSpeed: () => 1,
    getPlaybackRevision: () => 0,
    isVoiceSuspended: () => false,
    isHourlyResumePending: () => false,
    matchDeviceStream: () => 'ours',
    canCalibrateAutoNextTimer: () => true,
    isAdvancingToNext: () => false,
    handleDeviceRestartAsNext: () => false,
    consumeVoiceRestartAdvance: () => false,
    resetAutoNextTimer: position => { resets.push(position); },
  };
  let calls = 0;
  const mina = { getPlayerStatus: () => { calls++; return readSample(); } };
  const resolve = () => handlers.resolvePlayerStatus({ getOrCreate: async () => manager }, mina, 'account', 'speaker');
  try {
    await run({
      resolve, resets, manager, handlers,
      refresh: async () => {
        const initial = await resolve();
        await flush();
        return handlers.getDeviceStatusCache('account', 'speaker') ? resolve() : initial;
      },
      calls: () => calls,
      advance: ms => { now += ms; },
      setPosition: value => { localPosition = value; },
      setSample: value => { sample = value; },
      setRequest: value => { readSample = value; },
    });
  } finally {
    await flush();
    Date.now = original.now;
    globalThis.songloft = original.songloft;
  }
}

test('cached samples only extrapolate display position and never reset the timer again', async () => {
  await withStatus(async h => {
    assert.equal((await h.refresh()).position, 5);
    assert.deepEqual(h.resets, [5]);
    for (let i = 1; i <= 3; i++) {
      h.advance(1000);
      assert.equal((await h.resolve()).position, 5 + i);
    }
    assert.equal(h.calls(), 1);
    assert.deepEqual(h.resets, [5]);
  });
});

for (const recovery of ['voice', 'hourly']) {
  test(`${recovery} recovery displays the saved anchor instead of extrapolating cached playback`, async () => {
    await withStatus(async h => {
      h.manager.isVoiceSuspended = () => recovery === 'voice';
      h.manager.isHourlyResumePending = () => recovery === 'hourly';
      assert.equal((await h.refresh()).position, 20);
      h.advance(3000);
      assert.equal((await h.resolve()).position, 20);
      assert.deepEqual(h.resets, []);
      h.manager.isVoiceSuspended = () => false;
      h.manager.isHourlyResumePending = () => false;
      assert.equal((await h.resolve()).position, 8, 'normal playback still extrapolates fresh device progress');
    });
  });
}

test('fresh and cached status preserve fractional progress after seek and speed conversion', async () => {
  await withStatus(async h => {
    h.manager.getPlaybackSpeed = () => 0.5;
    h.manager.getStreamSeekOffsetSec = () => 100;
    h.setPosition(110);
    h.setSample({ status: 1, play_song_detail: { position: 5375, duration: 399520 } });
    const status = await h.refresh();
    assert.equal(status.position, 102.6875);
    assert.deepEqual(h.resets, [102.6875]);
    h.advance(250);
    assert.equal((await h.resolve()).position, 102.8125);
    assert.equal(h.calls(), 1);
    assert.deepEqual(h.resets, [102.6875]);
  });
});

test('fresh but frozen progress cannot repeatedly postpone the timer', async () => {
  await withStatus(async h => {
    await h.refresh();
    h.advance(5000);
    await h.refresh();
    assert.equal(h.calls(), 2);
    assert.deepEqual(h.resets, [5]);
    h.advance(5000);
    h.setSample({ status: 1, play_song_detail: { position: 10000, duration: 300000 } });
    await h.refresh();
    assert.deepEqual(h.resets, [5, 10]);
  });
});

for (const detail of [undefined, { position: NaN }, { position: -1000 }, { position: 0 }]) {
  test(`unusable device progress cannot rewind the timer: ${JSON.stringify(detail)}`, async () => {
    await withStatus(async h => {
      h.setSample({ status: 1, play_song_detail: detail });
      await h.refresh();
      assert.deepEqual(h.resets, []);
    });
  });
}

test('playing foreign media cannot calibrate the current song timer', async () => {
  await withStatus(async h => {
    h.manager.matchDeviceStream = () => 'foreign';
    await h.refresh();
    assert.deepEqual(h.resets, []);
  });
});

test('device replaying our stream advances to next instead of rewinding the timer', async () => {
  await withStatus(async h => {
    const handled = [];
    h.manager.handleDeviceRestartAsNext = position => {
      handled.push(position);
      return true;
    };
    h.setSample({ status: 1, play_song_detail: { position: 7400, duration: 300000 } });
    await h.refresh();
    assert.deepEqual(handled, [7.4]);
    assert.deepEqual(h.resets, []);
  });
});

test('device replay detection is skipped for foreign media', async () => {
  await withStatus(async h => {
    let handled = 0;
    h.manager.matchDeviceStream = () => 'foreign';
    h.manager.handleDeviceRestartAsNext = () => { handled++; return true; };
    h.setSample({ status: 1, play_song_detail: { position: 7400, duration: 300000 } });
    await h.refresh();
    assert.equal(handled, 0);
    assert.deepEqual(h.resets, []);
  });
});

test('状态同步在自动切歌期间既不回拨定时器也不重复推进', async () => {
  await withStatus(async h => {
    let handled = 0;
    h.manager.isAdvancingToNext = () => true;
    h.manager.handleDeviceRestartAsNext = () => { handled++; return true; };
    h.setSample({ status: 1, play_song_detail: { position: 7400, duration: 300000 } });
    await h.refresh();
    assert.equal(handled, 0);
    assert.deepEqual(h.resets, []);
  });
});

test('concurrent status requests share both the query and one timer calibration', async () => {
  await withStatus(async h => {
    const request = deferred();
    h.setRequest(() => request.promise);
    const pending = Array.from({ length: 20 }, () => h.resolve());
    await flush();
    assert.equal(h.calls(), 1);
    const results = await Promise.all(pending);
    assert.ok(results.every(result => result.position === 20));
    assert.deepEqual(h.resets, []);
    request.resolve({ data: { info: JSON.stringify({ status: 1, play_song_detail: { position: 5000, duration: 300000 } }) } });
    await flush();
    assert.deepEqual(h.resets, [5]);
  });
});

test('slow response does not block local progress and caches the completed sample for five seconds', async () => {
  await withStatus(async h => {
    const request = deferred();
    h.setRequest(() => request.promise);
    const pending = h.resolve();
    await flush();
    assert.equal((await pending).position, 20);
    h.advance(10000);
    h.setPosition(30);
    assert.equal((await h.resolve()).position, 30);
    request.resolve({ data: { info: JSON.stringify({ status: 1, play_song_detail: { position: 5000, duration: 300000 } }) } });
    await flush();
    h.advance(4999);
    await h.refresh();
    assert.equal(h.calls(), 1);
    assert.deepEqual(h.resets, [5]);
    h.advance(1);
    await h.refresh();
    assert.equal(h.calls(), 2);
  });
});

test('a failed status request releases its in-flight slot for recovery', async () => {
  await withStatus(async h => {
    h.setRequest(async () => { throw new Error('timeout'); });
    await h.resolve();
    await flush();
    assert.deepEqual(h.resets, []);
    h.advance(5000);
    h.setRequest(async () => ({ data: { info: JSON.stringify({ status: 1, play_song_detail: { position: 5000 } }) } }));
    await h.refresh();
    assert.equal(h.calls(), 2);
    assert.deepEqual(h.resets, [5]);
  });
});

for (const action of ['pause', 'next', 'optimistic update']) {
  test(`a slow old sample cannot overwrite ${action}`, async () => {
    await withStatus(async h => {
      const request = deferred();
      let revision = 0;
      h.manager.getPlaybackRevision = () => revision;
      h.setRequest(() => request.promise);
      assert.equal((await h.resolve()).position, 20);
      if (action === 'optimistic update') {
        h.handlers.updateDeviceStatusCache('account', 'speaker', { state: 'paused', position: 20 });
      } else {
        revision++;
      }
      request.resolve({ data: { info: JSON.stringify({ status: 1, volume: 99, play_song_detail: { position: 5000 } }) } });
      await flush();
      assert.deepEqual(h.resets, []);
      const cache = h.handlers.getDeviceStatusCache('account', 'speaker');
      if (action === 'optimistic update') assert.equal(cache.state, 'paused');
      else assert.equal(cache, undefined);
    });
  });
}

test('a shared old sample is extrapolated for display but cannot rewind the timer', async () => {
  await withStatus(async h => {
    h.setRequest(async () => ({ sampledAt: 97000, data: { info: JSON.stringify({ status: 1, play_song_detail: { position: 5000 } }) } }));
    assert.equal((await h.refresh()).position, 8);
    assert.deepEqual(h.resets, []);
  });
});

async function withStream(run) {
  const original = {
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    songloft: globalThis.songloft,
  };
  const timers = new Map();
  let timerId = 0;
  let calls = 0;
  let query = async () => ({ position: calls });
  globalThis.songloft = { log: { warn() { } } };
  globalThis.setInterval = fn => { timers.set(++timerId, fn); return timerId; };
  globalThis.clearInterval = id => timers.delete(id);
  const stream = loadSource('../src/ws/status-stream.ts', {
    '@songloft/plugin-sdk': { parseQuery: () => ({ account_id: 'account', device_id: 'speaker' }) },
    '../handlers/playlist': { resolvePlayerStatus: () => { calls++; return query(); } },
  });
  stream.initStatusStream({}, {});
  const connect = () => {
    const sent = [];
    const callbacks = {};
    const socket = {
      OPEN: 1, readyState: 1,
      send: async frame => { sent.push(JSON.parse(frame)); },
      onClose: fn => { callbacks.close = fn; },
      onError: fn => { callbacks.error = fn; },
      onMessage: fn => { callbacks.message = fn; },
    };
    return {
      sent,
      close: () => { socket.readyState = 3; callbacks.close(); },
      pending: stream.handleStatusWebSocket({ query: '' }, socket),
    };
  };
  try {
    await run({
      connect, timers,
      calls: () => calls,
      setRequest: fn => { query = fn; },
      tick: async () => { for (const fn of [...timers.values()]) fn(); await flush(); },
    });
  } finally {
    globalThis.setInterval = original.setInterval;
    globalThis.clearInterval = original.clearInterval;
    globalThis.songloft = original.songloft;
  }
}

test('status stream skips overlapping ticks during a slow query', async () => {
  await withStream(async h => {
    const connection = h.connect();
    await connection.pending;
    const request = deferred();
    h.setRequest(() => request.promise);
    for (let i = 0; i < 10; i++) await h.tick();
    assert.equal(h.calls(), 2);
    request.resolve({ position: 10 });
    await flush();
    assert.equal(connection.sent.length, 2);
    h.setRequest(async () => ({ position: 11 }));
    await h.tick();
    assert.equal(h.calls(), 3);
    connection.close();
    assert.equal(h.timers.size, 0);
  });
});

test('zero-valued speaker samples do not bounce the status stream back to the start', async () => {
  await withStatus(async h => {
    h.setPosition(60);
    h.setSample({ status: 1, play_song_detail: { position: 0, duration: 300000 } });
    await withStream(async ws => {
      ws.setRequest(h.resolve);
      const connection = ws.connect();
      await connection.pending;
      await flush();
      for (const position of [61, 66, 67]) {
        h.advance((position - h.manager.getPosition()) * 1000);
        h.setPosition(position);
        await ws.tick();
      }
      assert.deepEqual(connection.sent.map(frame => frame.data.position), [60, 61, 66, 67]);
      assert.equal((await h.resolve()).position, 67);
      assert.deepEqual(h.resets, []);
      connection.close();
    });
  });
});

test('missing device position follows the live local clock rather than extrapolating a stale fallback', async () => {
  await withStatus(async h => {
    h.setSample({ status: 1 });
    assert.equal((await h.refresh()).position, 20);
    h.advance(1000);
    h.setPosition(20.25);
    assert.equal((await h.resolve()).position, 20.25);
  });
});

test('playback position stays on the same clock while a fresh speaker sample is in flight', async () => {
  await withStatus(async h => {
    assert.equal((await h.refresh()).position, 5);
    const request = deferred();
    h.setRequest(() => request.promise);
    h.advance(5000);
    h.setPosition(25);
    assert.equal((await h.resolve()).position, 10);
    h.advance(1000);
    h.setPosition(26);
    assert.equal((await h.resolve()).position, 11);

    // A new transport revision invalidates the old position immediately.
    h.manager.getPlaybackRevision = () => 1;
    h.setPosition(0);
    assert.equal((await h.resolve()).position, 0);
    request.resolve({ data: { info: JSON.stringify({ status: 1, play_song_detail: { position: 0 } }) } });
  });
});

test('playback falls back to local progress after a speaker sample has gone stale', async () => {
  await withStatus(async h => {
    assert.equal((await h.refresh()).position, 5);
    h.setRequest(async () => { throw new Error('speaker unavailable'); });
    h.advance(10000);
    h.setPosition(30);
    assert.equal((await h.resolve()).position, 30);
  });
});

test('zero is reported for an actual start or stop and a resumed stream keeps its seek offset', async () => {
  await withStatus(async h => {
    h.setPosition(0);
    h.setSample({ status: 1, play_song_detail: { position: 0 } });
    assert.equal((await h.refresh()).position, 0);
    h.manager.getStreamSeekOffsetSec = () => 45;
    h.setPosition(46);
    assert.equal((await h.resolve()).position, 45);
    h.manager.getStatus = () => ({ state: 'stopped', position: 0, duration: 300 });
    assert.equal((await h.resolve()).position, 0);
  });
});

test('closing during the initial snapshot cannot install an orphan stream timer', async () => {
  await withStream(async h => {
    const request = deferred();
    h.setRequest(() => request.promise);
    const connection = h.connect();
    connection.close();
    request.resolve({ position: 10 });
    await connection.pending;
    assert.equal(h.timers.size, 0);
    assert.equal(connection.sent.length, 0);
  });
});

test('a new subscriber gets its snapshot while another subscriber query is pending', async () => {
  await withStream(async h => {
    const first = h.connect();
    await first.pending;
    const request = deferred();
    h.setRequest(() => request.promise);
    await h.tick();
    const second = h.connect();
    request.resolve({ position: 10 });
    await second.pending;
    assert.ok(second.sent.length >= 1);
    assert.equal(h.timers.size, 1);
    first.close();
    second.close();
    assert.equal(h.timers.size, 0);
  });
});

test('hourly waiting keeps the saved song position even when cached broadcast progress advances', async () => {
  await withStatus(async h => {
    h.manager.isHourlyResumePending = () => true;
    const status = await h.resolve();
    assert.equal(status.position, 20);
    assert.deepEqual(h.resets, []);
  });
});

test('speaker address handling covers ports, path prefixes, IPv6 and absent addresses', () => {
  const { getServerHostStatus } = loadSource('../src/utils/server_host.ts', {});
  for (const host of ['', undefined, '  ', 'http://']) assert.equal(getServerHostStatus(host), 'empty');
  for (const host of ['http://localhost:58091/base/', 'LOCALHOST:123', 'http://[::1]:58091', '::1', 'https://127.0.0.2:3/path', '0:0:0:0:0:0:0:1']) {
    assert.equal(getServerHostStatus(host), 'loopback', host);
  }
  for (const host of ['https://host.test:58091/base', 'http://[fd00::1]:58091', '192.168.2.3:58091', 'https://localhost.example']) {
    assert.equal(getServerHostStatus(host), 'ok', host);
  }
});

test('device notifications track real sample changes without firing on every progress read', async () => {
  await withStatus(async ({ refresh, advance, setSample, handlers, calls }) => {
    let changes = 0;
    songloft.mediaPlayers = { notifyChanged: async () => { changes++; } };
    await refresh();
    assert.equal(changes, 1);
    advance(5100);
    handlers.updateDeviceStatusCache('account', 'speaker', { position: 10 });
    setSample({ status: 1, volume: 40, play_song_detail: { position: 10100 } });
    await refresh();
    assert.equal(calls(), 2, 'optimistic writes cannot keep a stale device online');
    assert.equal(changes, 1);
    advance(5100);
    setSample({ status: 1, volume: 0, play_song_detail: { position: 15200 } });
    await refresh();
    assert.equal(changes, 2);
  });
});
