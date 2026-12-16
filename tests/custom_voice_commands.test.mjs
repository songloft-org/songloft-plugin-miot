import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred, loader } from './chat_loader.mjs';

const logs = [];
const storage = new Map();
globalThis.songloft = {
  log: {
    info: (...args) => logs.push(['info', ...args]),
    warn: (...args) => logs.push(['warn', ...args]),
    error: (...args) => logs.push(['error', ...args]),
  },
  storage: {
    get: async key => storage.get(key),
    set: async (key, value) => {
      storage.set(key, value);
    },
  },
};

const loadCore = loader();
const { normalizeCustomVoiceCommands, sanitizeStoredCustomVoiceCommands, CUSTOM_ACTION_TYPES } = loadCore('../src/voicecmd/custom.ts');
const { ConfigManager } = loadCore('../src/config/manager.ts');

const loadService = loader({
  '../playback/voice_resume': {},
  '../playback/sleep_timer': {},
  '../config/manager': {},
  '../account/manager': {},
  '../service/service': {},
  '../player/manager': { resolvePlaylistResumeStart: async () => null },
  '../group/coordinator': {},
  '../player/url_builder': {},
  '../voicecmd/ai_analyzer': {},
  '../handlers/playlist': { updateDeviceStatusCache: () => {} },
  '../utils/http': { getHostAPIBaseUrl: async () => 'http://host', getHostBaseUrl: async () => 'http://host' },
  '../utils/favorites': {},
  '../memory': {},
});
const { MusicCommandService } = loadService('../src/music/service.ts');

const loadHandler = loader({
  '@songloft/plugin-sdk': {
    jsonResponse: (body, status = 200) => ({ body, status }),
    parseQuery: query => query || {},
  },
  '../voicecmd/ai_analyzer': { AIAnalyzer: class {} },
  '../utils/ai_url': { aiModelsUrl: url => url, maskUrl: url => url },
  '../utils/ai_request': { requestAI: async () => [] },
  '../utils/ai_headers': { aiRequestHeaders: () => ({}) },
});
const { registerVoiceCommandHandlers } = loadHandler('../src/handlers/voice_command.ts');

function normalizeOne(item) {
  const result = normalizeCustomVoiceCommands([item]);
  assert.equal(result.error, undefined, result.error);
  return result.commands[0];
}

test('normalizeCustomVoiceCommands normalizes keywords, actions and defaults', () => {
  const command = normalizeOne({
    keywords: [' 来点杰伦 ', '来点杰伦', '', '放点周董'],
    note: '  周董随机  ',
    actions: [
      { type: 'play_artist', value: ' 周杰伦 ' },
      { type: 'play_song', value: '晴天', artist: ' 周杰伦 ' },
      { type: 'play_playlist', value: '热门' },
      { type: 'play_index', value: '03' },
      { type: 'set_play_mode', value: '随机播放' },
      { type: 'set_volume', value: '39.6' },
      { type: 'favorite', value: '' },
      { type: 'favorite', value: '取消收藏' },
      { type: 'sleep_timer', value: '30' },
      { type: 'next' },
    ],
  });
  assert.equal(command.type, 'custom');
  assert.deepEqual(command.keywords, ['来点杰伦', '放点周董']);
  assert.equal(command.enabled, true);
  assert.equal(command.note, '周董随机');
  assert.deepEqual(command.actions, [
    { type: 'play_artist', value: '周杰伦' },
    { type: 'play_song', value: '晴天', artist: '周杰伦' },
    { type: 'play_playlist', value: '热门' },
    { type: 'play_index', value: '3' },
    { type: 'set_play_mode', value: 'random' },
    { type: 'set_volume', value: '40' },
    { type: 'favorite', value: 'add' },
    { type: 'favorite', value: 'remove' },
    { type: 'sleep_timer', value: '30' },
    { type: 'next' },
  ]);
});

test('normalizeCustomVoiceCommands keeps explicit disabled state and omits empty note', () => {
  const command = normalizeOne({
    keywords: ['睡前听书'],
    enabled: false,
    note: '   ',
    actions: [{ type: 'play_playlist', value: '有声书' }],
  });
  assert.equal(command.enabled, false);
  assert.equal('note' in command, false);
});

test('normalizeCustomVoiceCommands rejects malformed payloads instead of saving partial data', () => {
  const invalid = [
    undefined,
    'not-array',
    [null],
    [{ keywords: [], actions: [{ type: 'next' }] }],
    [{ keywords: ['x'], actions: [] }],
    [{ keywords: ['x'], actions: [{ type: 'unknown_action' }] }],
    [{ keywords: ['x'], actions: [{ type: 'play_artist', value: ' ' }] }],
    [{ keywords: ['x'], actions: [{ type: 'set_volume', value: '101' }] }],
    [{ keywords: ['x'], actions: [{ type: 'set_volume', value: 'abc' }] }],
    [{ keywords: ['x'], actions: [{ type: 'play_index', value: '0' }] }],
    [{ keywords: ['x'], actions: [{ type: 'play_index', value: '9007199254740992' }] }],
    [{ keywords: ['x'], actions: [{ type: 'set_play_mode', value: 'shuffle' }] }],
    [{ keywords: ['x'], actions: [{ type: 'set_play_mode', value: 'toString' }] }],
    [{ keywords: ['x'], actions: [{ type: 'favorite', value: 'toString' }] }],
    [{ keywords: ['x'], actions: [{ type: 'sleep_timer', value: '' }] }],
  ];
  for (const payload of invalid) {
    const result = normalizeCustomVoiceCommands(payload);
    assert.equal(result.commands, undefined, `should reject ${JSON.stringify(payload)}`);
    assert.ok(result.error && result.error.length > 0);
  }
  assert.equal(new Set(CUSTOM_ACTION_TYPES).size, CUSTOM_ACTION_TYPES.length);
});

test('sanitizeStoredCustomVoiceCommands keeps usable commands and drops broken data', () => {
  const sanitized = sanitizeStoredCustomVoiceCommands([
    null,
    { keywords: [], actions: [{ type: 'next' }] },
    { keywords: ['好口令'], actions: [{ type: 'bogus' }] },
    {
      keywords: ['来点杰伦'],
      enabled: false,
      actions: [
        { type: 'play_artist', value: '周杰伦' },
        { type: 'bogus' },
        { type: 'play_song', value: '晴天', artist: ' 周杰伦 ' },
      ],
    },
  ]);
  assert.equal(sanitized.length, 1);
  assert.equal(sanitized[0].type, 'custom');
  assert.equal(sanitized[0].enabled, false);
  assert.deepEqual(sanitized[0].actions, [
    { type: 'play_artist', value: '周杰伦' },
    { type: 'play_song', value: '晴天', artist: '周杰伦' },
  ]);
});

test('custom commands live under their own storage key and survive built-in saves', async () => {
  storage.clear();
  const config = new ConfigManager();
  const custom = normalizeOne({
    keywords: ['来点杰伦'],
    actions: [{ type: 'play_artist', value: '周杰伦' }],
  });
  await config.saveVoiceCommands([{ type: 'play_song', keywords: ['播放歌曲'], enabled: true }]);
  await config.saveCustomVoiceCommands([custom]);
  assert.deepEqual(await config.getCustomVoiceCommands(), [custom]);
  assert.equal(storage.has('custom_voice_commands'), true);

  await config.saveVoiceCommands([{ type: 'play_song', keywords: ['我想听'], enabled: false }]);
  assert.deepEqual(await config.getCustomVoiceCommands(), [custom]);

  await config.saveCustomVoiceCommands([]);
  assert.equal((await config.getVoiceCommands())[0].keywords[0], '我想听');
  assert.deepEqual(await config.getCustomVoiceCommands(), []);
});

test('matchCommand merges custom commands and gives them tie-break priority', async () => {
  const builtin = [
    { type: 'play_artist', keywords: ['播放'], enabled: true },
    { type: 'play_song', keywords: ['播放晴天'], enabled: true },
  ];
  const custom = [
    normalizeOne({
      keywords: ['来点杰伦', '播放林俊杰的歌'],
      actions: [{ type: 'play_artist', value: '周杰伦' }],
    }),
    normalizeOne({
      keywords: ['播放晴天'],
      actions: [{ type: 'play_playlist', value: '晴天专属' }],
    }),
  ];
  const engine = Object.create(MusicCommandService.prototype);
  engine.configManager = {
    getVoiceCommands: async () => builtin,
    getCustomVoiceCommands: async () => custom,
  };

  const direct = await engine.matchCommand('来点杰伦', false);
  assert.equal(direct.command.type, 'custom');
  assert.equal(direct.keyword, '来点杰伦');
  assert.deepEqual(direct.command.actions, [{ type: 'play_artist', value: '周杰伦' }]);

  // 更长关键词优先于较短内置关键词
  const longer = await engine.matchCommand('播放林俊杰的歌', false);
  assert.equal(longer.command.type, 'custom');
  assert.equal(longer.keyword, '播放林俊杰的歌');

  // 同位置同长度：自定义口令（priority 0）压过内置口令
  const tie = await engine.matchCommand('播放晴天', false);
  assert.equal(tie.command.type, 'custom');
  assert.equal(tie.command.actions[0].value, '晴天专属');
});

test('matchCommand keeps longest-keyword precedence and skips disabled custom commands', async () => {
  const builtin = [{ type: 'play_playlist', keywords: ['播放歌单'], enabled: true }];
  const custom = [
    normalizeOne({ keywords: ['播放'], actions: [{ type: 'play_artist', value: '周杰伦' }] }),
    normalizeOne({
      keywords: ['播放歌单'],
      enabled: false,
      actions: [{ type: 'play_artist', value: '林俊杰' }],
    }),
  ];
  const engine = Object.create(MusicCommandService.prototype);
  engine.configManager = {
    getVoiceCommands: async () => builtin,
    getCustomVoiceCommands: async () => custom,
  };
  const longest = await engine.matchCommand('播放歌单 周杰伦', false);
  assert.equal(longest.command.type, 'play_playlist');
  assert.equal(longest.keyword, '播放歌单');

  // 自定义读取异常时仍能匹配内置口令
  engine.configManager.getCustomVoiceCommands = async () => {
    throw new Error('storage unavailable');
  };
  const fallback = await engine.matchCommand('播放歌单', false);
  assert.equal(fallback.command.type, 'play_playlist');
});

test('custom commands are treated as fixed controls', async () => {
  const engine = Object.create(MusicCommandService.prototype);
  engine.enabled = true;
  engine.configManager = {
    getVoiceCommands: async () => [],
    getCustomVoiceCommands: async () => [
      normalizeOne({ keywords: ['来点杰伦'], actions: [{ type: 'play_artist', value: '周杰伦' }] }),
    ],
  };
  assert.equal(await engine.fixedControlType('来点杰伦'), 'custom');
  assert.equal(await engine.hasFixedControl('来点杰伦'), true);
});

function executableEngine() {
  const calls = [];
  const engine = Object.create(MusicCommandService.prototype);
  engine.enabled = true;
  engine.playlistManagerMap = { get: () => null };
  engine.minaService = {
    setVolume: async (accountId, deviceId, volume) => {
      calls.push(['setVolume', accountId, deviceId, volume]);
      return true;
    },
  };
  engine.executePlayPlaylist = async name => {
    calls.push(['play_playlist', name]);
  };
  engine.executePlayArtist = async name => {
    calls.push(['play_artist', name]);
    return { songName: '稻香', artist: name };
  };
  engine.executePlaySong = async (name, accountId, deviceId, artist) => {
    calls.push(['play_song', name, artist]);
    return { songName: name, artist: artist || '未知' };
  };
  engine.executeSleepTimer = async query => {
    calls.push(['sleep_timer', query]);
  };
  engine.executeFavorite = async (accountId, deviceId, action) => {
    calls.push(['favorite', action]);
  };
  engine.executeNext = async () => {
    calls.push(['next']);
  };
  engine.executeResume = async () => {
    calls.push(['resume']);
  };
  engine.executeSetVolume = async (accountId, deviceId, param, argument) => {
    calls.push(['sync_volume', param, argument]);
  };
  engine.withVoiceFeedbackResume = async (accountId, deviceId, fn) => {
    calls.push(['with_sleep_timer']);
    await fn();
  };
  engine.tryResumePlayback = () => {};
  return { engine, calls };
}

test('executeCommand runs custom action chain in order (play -> volume -> sleep timer -> favorite -> next -> resume)', async () => {
  const { engine, calls } = executableEngine();
  const command = normalizeOne({
    keywords: ['睡前听书'],
    actions: [
      { type: 'play_playlist', value: '有声书' },
      { type: 'set_volume', value: '25' },
      { type: 'sleep_timer', value: '30' },
      { type: 'favorite', value: 'remove' },
      { type: 'next' },
      { type: 'resume' },
    ],
  });
  await engine.executeCommand({ command, keyword: '睡前听书', argument: '' }, 'acc', 'dev');
  assert.deepEqual(calls, [
    ['play_playlist', '有声书'],
    ['setVolume', 'acc', 'dev', 25],
    ['with_sleep_timer'],
    ['sleep_timer', '30分钟'],
    ['favorite', 'remove'],
    ['next'],
    ['resume'],
  ]);
});

test('executeCustomCommand isolates failures and keeps running later actions', async () => {
  const { engine, calls } = executableEngine();
  engine.minaService.setVolume = async () => {
    throw new Error('device offline');
  };
  logs.length = 0;
  const command = {
    type: 'custom',
    keywords: ['测试'],
    enabled: true,
    actions: [
      { type: 'set_volume', value: '50' },
      { type: 'unknown_action' },
      { type: 'play_artist', value: '周杰伦' },
    ],
  };
  const played = await engine.executeCommand({ command, keyword: '测试', argument: '' }, 'acc', 'dev');
  assert.deepEqual(calls, [['play_artist', '周杰伦']]);
  assert.deepEqual(played, { songName: '稻香', artist: '周杰伦' });
  assert.ok(logs.some(entry => entry[0] === 'warn' && String(entry[1]).includes('device offline')));
  assert.ok(logs.some(entry => entry[1].includes('custom command done ok=1 bad=2')));
});

test('volume-only custom command resumes interrupted playback like built-in non-playback controls', async () => {
  const { engine, calls } = executableEngine();
  const pm = { isPlaying: () => true };
  engine.playlistManagerMap = { get: () => pm };
  engine.tryResumePlayback = (type, wasPlaying, manager, accountId, deviceId) => {
    calls.push(['tryResumePlayback', type, wasPlaying, manager === pm, accountId, deviceId]);
  };
  await engine.executeCommand({
    command: normalizeOne({ keywords: ['小声点'], actions: [{ type: 'set_volume', value: '20' }] }),
    keyword: '小声点',
    argument: '',
  }, 'acc', 'dev');
  assert.deepEqual(calls, [
    ['setVolume', 'acc', 'dev', 20],
    ['tryResumePlayback', 'set_volume', true, true, 'acc', 'dev'],
  ]);
});

test('a superseded chain leaves timers, group volume and resume alone', async () => {
  const { engine, calls } = executableEngine();
  const firstAction = deferred();
  let active = true;
  let timerActive = true;
  engine.minaService.setVolume = () => firstAction.promise;
  engine.groupCoordinator = {
    fanOutSetVolume: async () => calls.push(['fan-out']),
  };
  engine.cancelPendingResume = () => calls.push(['cancel resume']);
  engine.cancelSleepTimer = () => { timerActive = false; };
  engine.tryResumePlayback = () => calls.push(['resume']);

  const command = normalizeOne({
    keywords: ['晚安'],
    actions: [{ type: 'set_volume', value: '25' }, { type: 'stop' }],
  });
  const running = engine.executeCommand({ command, keyword: '晚安', argument: '' }, 'acc', 'dev', '晚安', {
    current: () => active,
  });
  active = false;
  firstAction.resolve(true);
  await running;
  assert.equal(timerActive, true);
  assert.deepEqual(calls, []);
});

test('custom absolute volume reaches group followers before a later action', async () => {
  const { engine, calls } = executableEngine();
  engine.groupCoordinator = {
    fanOutSetVolume: async (account, device, volume) => {
      assert.equal(device, 'dev');
      await engine.minaService.setVolume(account, 'follower', volume);
    },
  };
  const command = normalizeOne({
    keywords: ['小声点'],
    actions: [{ type: 'set_volume', value: '25' }, { type: 'next' }],
  });
  await engine.executeCommand({ command, keyword: '小声点', argument: '' }, 'acc', 'dev');
  assert.deepEqual(calls, [
    ['setVolume', 'acc', 'dev', 25],
    ['setVolume', 'acc', 'follower', 25],
    ['next'],
  ]);
});

test('voice test executes the matching custom chain before consulting AI', async () => {
  const { engine, calls } = executableEngine();
  engine.configManager = {
    getVoiceCommands: async () => [],
    getCustomVoiceCommands: async () => [
      normalizeOne({ keywords: ['继续播放'], actions: [{ type: 'set_volume', value: '20' }] }),
    ],
    getAIConfig: async () => ({ enabled: true }),
  };
  engine.aiAnalyzer = { analyze: async () => ({ action: 'resume', confidence: 'high' }) };
  const result = await engine.testCommand('继续播放', 'dev', 'acc');
  assert.equal(result.commandType, 'custom');
  assert.deepEqual(calls, [['setVolume', 'acc', 'dev', 20]]);
});

test('saved timers use the same ranges at validation and execution', async () => {
  const { engine, calls } = executableEngine();
  for (const value of ['abc', '0', '-1分钟', '1000', '100首']) {
    const input = [{ keywords: ['晚安'], actions: [{ type: 'sleep_timer', value }] }];
    assert.match(normalizeCustomVoiceCommands(input).error ?? '', /第 1 个动作/);
  }
  const command = normalizeOne({
    keywords: ['晚安'],
    actions: [
      { type: 'sleep_timer', value: '一个半小时' },
      { type: 'sleep_timer', value: '再听三首后停播' },
      { type: 'sleep_timer', value: '999' },
      { type: 'sleep_timer', value: '99首' },
    ],
  });
  // 已有坏参数依然允许下一项执行。
  command.actions.unshift({ type: 'sleep_timer', value: '1000' });
  await engine.executeCommand({ command, keyword: '晚安', argument: '' }, 'acc', 'dev');
  assert.deepEqual(calls.filter(([name]) => name === 'sleep_timer'), [
    ['sleep_timer', '90分钟'],
    ['sleep_timer', '3首'],
    ['sleep_timer', '999分钟'],
    ['sleep_timer', '99首'],
  ]);
});

test('executeCustomCommand passes song artist and falls back to volume sync on empty value', async () => {
  const { engine, calls } = executableEngine();
  const played = await engine.executeCommand({
    command: {
      type: 'custom',
      keywords: ['播放晴天'],
      enabled: true,
      actions: [
        { type: 'set_volume', value: '' },
        { type: 'play_song', value: '晴天', artist: '周杰伦' },
      ],
    },
    keyword: '播放晴天',
    argument: '',
  }, 'acc', 'dev');
  assert.deepEqual(calls, [
    ['sync_volume', 'absolute', ''],
    ['play_song', '晴天', '周杰伦'],
  ]);
  assert.deepEqual(played, { songName: '晴天', artist: '周杰伦' });
});

test('/custom-commands routes validate and persist commands', async () => {
  const routes = new Map();
  const router = {
    get: (path, handler) => routes.set('GET ' + path, handler),
    post: (path, handler) => routes.set('POST ' + path, handler),
  };
  let saved = [];
  const configManager = {
    getVoiceCommands: async () => [],
    saveVoiceCommands: async () => {},
    getCustomVoiceCommands: async () => saved,
    saveCustomVoiceCommands: async commands => {
      saved = commands;
    },
  };
  registerVoiceCommandHandlers(router, configManager, {}, {}, undefined);

  const initial = await routes.get('GET /custom-commands')({});
  assert.equal(initial.body.success, true);
  assert.deepEqual(initial.body.data.commands, []);

  const body = JSON.stringify({
    commands: [
      {
        keywords: ['来点杰伦', '放点周董'],
        note: '周董',
        actions: [{ type: 'play_artist', value: '周杰伦' }],
      },
    ],
  });
  const savedResponse = await routes.get('POST /custom-commands')({ body });
  assert.equal(savedResponse.body.success, true);
  assert.equal(savedResponse.body.data.count, 1);
  assert.equal(saved[0].type, 'custom');
  assert.deepEqual(saved[0].keywords, ['来点杰伦', '放点周董']);

  const invalidResponse = await routes.get('POST /custom-commands')({
    body: JSON.stringify({ commands: [{ keywords: [], actions: [] }] }),
  });
  assert.equal(invalidResponse.body.success, false);
  assert.ok(invalidResponse.body.error.length > 0);
  assert.equal(saved.length, 1);

  const listed = await routes.get('GET /custom-commands')({});
  assert.equal(listed.body.data.commands[0].note, '周董');
});
