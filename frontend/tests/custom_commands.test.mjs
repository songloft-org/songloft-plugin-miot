import assert from "node:assert/strict";
import test from "node:test";
import { loader } from "../../tests/chat_loader.mjs";

const load = loader();
const {
  splitCustomKeywords,
  buildCustomCommand,
  describeCustomAction,
  describeCustomCommand,
  customCommandTitle,
  customActionMeta,
  CUSTOM_ACTION_META,
} = load("../frontend/src/customCommands.ts");

test("splitCustomKeywords splits on Chinese/English commas, pauses and newlines and dedupes", () => {
  assert.deepEqual(splitCustomKeywords(" 来点杰伦，放点周董、来点杰伦\n 放点周董 , "), [
    "来点杰伦",
    "放点周董",
  ]);
  assert.deepEqual(splitCustomKeywords(" ,，、\n "), []);
});

test("buildCustomCommand builds a valid command with normalized values", () => {
  const result = buildCustomCommand(
    {
      keywordsText: "来点杰伦，放点周董",
      note: " 周董随机 ",
      actions: [
        { type: "play_artist", value: " 周杰伦 " },
        { type: "set_volume", value: "39.6" },
        { type: "set_play_mode", value: "random" },
        { type: "favorite", value: "remove" },
        { type: "play_song", value: "晴天", artist: " 周杰伦 " },
        { type: "sleep_timer", value: "30" },
        { type: "next", value: "ignored" },
      ],
    },
    false,
  );
  assert.equal(result.error, undefined);
  assert.deepEqual(result.command, {
    type: "custom",
    keywords: ["来点杰伦", "放点周董"],
    enabled: false,
    note: "周董随机",
    actions: [
      { type: "play_artist", value: "周杰伦" },
      { type: "set_volume", value: "40" },
      { type: "set_play_mode", value: "random" },
      { type: "favorite", value: "remove" },
      { type: "play_song", value: "晴天", artist: "周杰伦" },
      { type: "sleep_timer", value: "30" },
      { type: "next" },
    ],
  });
});

test("buildCustomCommand rejects incomplete or out-of-range drafts", () => {
  const valid = [{ type: "next", value: "" }];
  assert.match(buildCustomCommand({ keywordsText: " ", note: "", actions: valid }).error, /口令词/);
  assert.match(buildCustomCommand({ keywordsText: "测试", note: "", actions: [] }).error, /动作/);
  assert.match(
    buildCustomCommand({
      keywordsText: "测试",
      note: "",
      actions: [{ type: "play_artist", value: " " }],
    }).error,
    /需要填写内容/,
  );
  assert.match(
    buildCustomCommand({
      keywordsText: "测试",
      note: "",
      actions: [{ type: "set_volume", value: "101" }],
    }).error,
    /0-100/,
  );
  assert.match(
    buildCustomCommand({
      keywordsText: "测试",
      note: "",
      actions: [{ type: "play_index", value: "0" }],
    }).error,
    /从 1 开始/,
  );
  assert.match(
    buildCustomCommand({
      keywordsText: "测试",
      note: "",
      actions: [{ type: "set_play_mode", value: "shuffle" }],
    }).error,
    /播放模式/,
  );
  assert.match(
    buildCustomCommand({
      keywordsText: "测试",
      note: "",
      actions: [{ type: "not_a_type", value: "x" }],
    }).error,
    /不支持/,
  );
});

test("describe helpers render readable summaries for cards", () => {
  assert.equal(customActionMeta("play_playlist").label, "播放歌单");
  assert.equal(customActionMeta("missing").valueKind, "none");
  assert.equal(describeCustomAction({ type: "set_play_mode", value: "single" }), "播放模式 单曲循环");
  assert.equal(describeCustomAction({ type: "favorite", value: "remove" }), "取消收藏当前歌曲");
  assert.equal(describeCustomAction({ type: "sleep_timer", value: "30" }), "定时停止 30 分钟");
  assert.equal(describeCustomAction({ type: "next" }), "下一首");
  assert.equal(
    describeCustomCommand({
      type: "custom",
      keywords: ["睡前听书"],
      enabled: true,
      note: "睡前听书",
      actions: [
        { type: "play_playlist", value: "有声书" },
        { type: "set_volume", value: "25" },
        { type: "sleep_timer", value: "30分钟" },
      ],
    }),
    "播放歌单 有声书 → 设置音量 25 → 定时停止 30分钟",
  );
  assert.equal(
    customCommandTitle({ type: "custom", keywords: ["来点杰伦"], note: "周董" }),
    "周董",
  );
  assert.equal(
    customCommandTitle({ type: "custom", keywords: ["来点杰伦"] }),
    "来点杰伦",
  );
  assert.ok(CUSTOM_ACTION_META.some(item => item.type === "set_volume"));
});

test("a failed custom command read keeps the last list and blocks full-table writes until retry", async () => {
  const existing = { keywords: ["existing"], type: "custom", actions: [{ type: "next" }] };
  const newCommand = { keywords: ["new"], type: "custom", actions: [{ type: "stop" }] };
  let remote = [existing];
  let readError = false;
  let writeError = false;
  let writes = 0;
  const loadStore = loader({
    "@songloft/lynx-plugin-sdk": {},
    "@vue/reactivity": {
      reactive: (value) => value,
      computed: (read) => ({ get value() { return read(); } }),
    },
    "./socket": {},
    "./api": {
      get: async () => {
        if (readError) throw new Error("fixture read failure");
        return { commands: remote };
      },
      post: async (_path, body) => {
        writes++;
        remote = body.commands;
        if (writeError) throw new Error("fixture lost write response");
        return { commands: remote };
      },
      messageOf: (error) => error.message,
    },
  });
  const { loadCustomVoiceCommands, saveCustomVoiceCommands, state } = loadStore("../frontend/src/store.ts");
  await loadCustomVoiceCommands();
  readError = true;
  await loadCustomVoiceCommands();
  assert.equal(state.customVoiceCommandsStatus, "error");
  assert.deepEqual(state.customVoiceCommands, [existing]);
  await assert.rejects(saveCustomVoiceCommands([newCommand]));
  assert.equal(writes, 0);
  readError = false;
  await loadCustomVoiceCommands();
  writeError = true;
  await assert.rejects(saveCustomVoiceCommands([...state.customVoiceCommands, newCommand]));
  assert.equal(state.customVoiceCommandsStatus, "error");
  await assert.rejects(saveCustomVoiceCommands([existing]));
  assert.equal(writes, 1);
  await loadCustomVoiceCommands();
  assert.deepEqual(state.customVoiceCommands, [existing, newCommand]);
  assert.deepEqual(remote, [existing, newCommand]);
});
