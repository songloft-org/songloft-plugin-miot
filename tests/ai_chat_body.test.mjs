import assert from 'node:assert/strict';
import test from 'node:test';
import { load, storageOf } from './chat_fixture.mjs';

const { AIClient } = load('../src/ai/client.ts');
const { createAIRequest } = load('../src/ai/protocol.ts');
const { ConfigManager } = load('../src/config/manager.ts');
const { chatConnection } = load('../src/chat/types.ts');
const { registerChatHandlers } = load('../src/handlers/chat.ts');
const { createRouter } = load('../../../toolchain/packages/plugin-sdk/src/index.ts');

const analysis = { api_url: 'https://gateway.test/v1', api_key: 'fixture', model: 'shared' };
const messages = [{ role: 'user', content: '你好' }];
const extra = { think: false, temperature: 0, options: { values: [true, null, 'text'] } };
const answer = { choices: [{ message: { content: '你好' } }] };

test('chat request body persists, validates and clears through the config API', async t => {
  const { values } = storageOf(t);
  const config = new ConfigManager(), router = createRouter();
  registerChatHandlers(router, config, { cancelAll: async () => {}, configurationChanged() {} });
  const save = custom_body => router.handle({
    method: 'PUT', path: '/chat/config', body: JSON.stringify({ custom_body }),
  });
  assert.deepEqual((await config.getChatConfig()).custom_body, {});
  await config.saveChatConfig({ model: 'test' });
  const [storageKey] = values.keys();
  values.set(storageKey, JSON.stringify({ model: 'legacy' }));
  assert.deepEqual((await config.getChatConfig()).custom_body, {});
  assert.equal((await save(extra)).statusCode, 200);
  assert.deepEqual((await new ConfigManager().getChatConfig()).custom_body, extra);
  for (const invalid of [
    null, [], 'false', { Model: 'other' }, { stream: false }, { input: [] },
    { store: true }, { enable_search: true }, JSON.parse('{"__proto__":{}}'),
  ]) {
    assert.equal((await save(invalid)).statusCode, 400);
    assert.deepEqual((await config.getChatConfig()).custom_body, extra);
  }
  assert.equal((await save({})).statusCode, 200);
  assert.deepEqual((await new ConfigManager().getChatConfig()).custom_body, {});
});

test('connection test sends the unsaved Responses body through a shared connection', async t => {
  storageOf(t);
  const config = new ConfigManager(), router = createRouter();
  await config.saveAIConfig(analysis);
  registerChatHandlers(router, config, { client: new AIClient() });
  const customBody = { reasoning: { effort: 'none' } };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://gateway.test/v1/responses');
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'shared');
    assert.equal(body.stream, false);
    assert.equal(body.store, false);
    assert.deepEqual(body.reasoning, customBody.reasoning);
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '你好' }] }] });
  });
  const probe = custom_body => router.handle({
    method: 'POST', path: '/chat/test-connection',
    body: JSON.stringify({ config: { api_protocol: 'responses', custom_body } }),
  });
  assert.equal((await probe(customBody)).statusCode, 200);
  assert.equal((await probe({ tools: [] })).statusCode, 400);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual((await config.getChatConfig()).custom_body, {});
});

test('saved chat parameters reach streaming requests without changing background requests', async t => {
  storageOf(t);
  const config = new ConfigManager();
  await config.saveChatConfig({ connection: 'independent', ...analysis, custom_body: extra });
  const connection = chatConnection(await config.getChatConfig(), {});
  songloft.net = {
    httpStream: (_url, init) => {
      const body = JSON.parse(init.body);
      assert.deepEqual(body, { model: 'shared', stream: true, messages, max_tokens: 2048, ...extra });
      let read = false;
      return {
        response: Promise.resolve({ status: 200, headers: { 'Content-Type': ['application/json'] } }),
        read: async () => read ? null : (read = true, new TextEncoder().encode(JSON.stringify(answer))),
        cancel: async () => {},
      };
    },
  };
  assert.equal(await new AIClient().request(connection, messages, 'chat'), '你好');
  for (const kind of ['summary', 'memory']) {
    assert.deepEqual(createAIRequest(connection, messages, kind, false, false).body, {
      model: 'shared', stream: false, messages, max_tokens: 1200,
    });
  }
});

test('an explicit thinking parameter takes precedence over the built-in default for chat', () => {
  const connection = {
    ...analysis, api_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen3.7-flash', custom_body: { enable_thinking: true },
  };
  assert.equal(createAIRequest(connection, messages, 'chat', false, false).body.enable_thinking, true);
  assert.equal(createAIRequest(connection, messages, 'summary', false, false).body.enable_thinking, false);
});
