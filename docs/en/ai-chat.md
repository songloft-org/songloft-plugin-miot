# AI Chat and Internal Architecture

miot remains a single installable plugin. Music commands and AI chat have independent switches. Existing AI command analysis, song memory, search, schedules, and DLNA remain available.

## Getting Started

Chat triggers use the longest matching prefix regardless of configuration order. With both “请” and “请问”, “请问天气” yields “天气”. Explicit music requests at the start take priority over generic chat prefixes: “请播放菊花台”, “我要播放晴天”, and “我想听晴天” enter music routing; “请问如何播放音乐” remains a chat question. Fixed controls retain highest priority.

Voice settings → recent conversations displays live routing diagnostics: triggers, controls, rules and arguments, memory hits, AI analysis results, local queries, and online search paths. Diagnostics stay with in-memory records only, capped at 24 steps and 240 characters per step, and disappear after restart. They explain routing rather than prove audible device playback. Local lookup tries the original query first, then at most three artist/title splits around “的” on a miss, validating both fields and preserving literal titles such as “我的歌声里”.

Connection tests share the role prompt and model request construction with normal chat, without history, device operations, or configuration writes. Search success still requires provider completion evidence; otherwise it is reported as unconfirmed.

Configure the provider, API URL, key, and default model in **Settings → AI Settings → Default model connection**. Enable **AI command analysis** and **AI chat** separately on the same page. Chat can reuse the default connection or use independent credentials, a model override, and its own timeout. Reusing the connection does not require enabling command analysis; an empty chat model uses the default model. Existing configuration keys are preserved. Voice settings retain monitoring, rules, music-command memory, and search, with a shortcut to AI settings. Spoken chat requires conversation monitoring; disable speech to test questions on the page without pausing music.

New configurations require “请问” or “问一下” for every question, including while an earlier answer is generating or speaking. Enable continuous follow-ups to open a window after answer playback completes (60 seconds by default; 0 disables it). Within that window the trigger can be omitted, but the speaker still needs to be awakened. Disabling follow-ups immediately ignores existing windows; cancellation, failure, or unconfirmed playback does not open a new window. Legacy configurations retain follow-ups when their previous duration is positive, and retain disabled follow-ups when it is zero. Explicit saved choices override migration. Fixed music controls take priority. Music rules, song memory, and AI command analysis handle recognized music requests; playback failures do not turn them into chat.

“无需触发词也交给 AI” (allow AI without a trigger; formerly “音乐口令未命中后交给 AI”, fallback after unmatched music commands) appears alongside triggers and continuous follow-ups and is off by default. When enabled, speech not recognized as a music command, including weather questions and casual conversation, enters AI chat regardless of the follow-up switch or window. This is not a fallback for failed song searches. To require a trigger for every AI turn, disable both this option and continuous follow-ups. Existing switch values are preserved; changes take effect after saving.

Voice routing and music rules both prefer the original `question` from conversation records, falling back to `intention.query` only when the question is missing or blank. Cloud intent text may remove trigger words such as “请问” and must not take precedence in routing. Trigger words inside a song title must not turn a music request into chat either.

When the AI command analysis connection is configured and the request has explicit music cues (such as “播放…”, “点播…”, “来一首”, “听两首”, or a request for some music, songs, playlists, or albums), a timeout, network failure, or response parsing failure makes the speaker say “暂时没能识别这条指令，请再说一次” (unable to recognize this command; please try again). Light controls, time and weather questions, and other requests without clear music intent stay silent so XiaoAI can handle them. Enabling analysis without an API URL or key also produces no error speech. Unmatched-message smart resume remains available. If fallback chat or an enabled, valid follow-up window will handle the message, it goes directly to chat without this extra hint. Requests cancelled by newer actions cannot speak late.

AI command analysis and its settings-page test both honor the switches in Voice Settings. Each playback mode and favorite action uses its own switch. Disabling the sleep timer makes AI analysis return `unknown` for requests to schedule a stop. The speaker handles requests such as turning off the TV or lights later and waking someone up. To schedule a playback stop, say “10 分钟后停止播放” (stop playback in 10 minutes) or “再听三首就停” (stop after three more songs).

External song searches first collapse consecutive whitespace in the keyword and title/artist hints to single spaces. Only an explicit miss (successful HTTP response with business `code=404` or `code=0,data=null`) triggers one retry with whitespace removed. A first-attempt hit retains English word boundaries. Both attempts share the source's configured timeout and preserve source priority; network, authentication, and server errors do not trigger this retry.

“停止回答”, “退出对话”, and “结束对话” cancel the answer and close the window, optionally restoring music after a safe stop. “停止播放” keeps music stopped. New questions invalidate old tasks so late model responses cannot speak.

## Testing the Model Connection

The conversation model card focuses on the model, web search, and test actions. Connection mode, custom headers, and the custom request body are under advanced settings. Enabling search for a custom service selects Responses mode for the current draft when necessary. Advanced settings retain manual selection. A saved search preference incompatible with the current mode offers an action to enable the search connection.

- **Test connection** sends one short prompt using the draft connection and request parameters, without enabling search tools.
- **Test web search** is available when search is enabled and sends a real-time question. Only a successful Responses result containing a completed `web_search_call` is labeled as having received a search completion record. An answer without that record is labeled as unconfirmed. Model Studio Chat Completions search metadata is currently not parsed, so a normal reply cannot be labeled as confirmed search.

Enter parameters supported by the selected model and API in the custom request body (JSON object) field. For example, an API that supports `think` accepts `{"think": false}`. Other APIs may use `{"enable_thinking": false}` or `{"reasoning": {"effort": "none"}}`. Check your model's API documentation for the supported format. Use **Test connection** to try the draft, then save to apply it to voice and text questions. Clear the field and save to restore the defaults.

This works with shared and independent connections. The plugin merges fields into the top level of the request body and supports booleans, numbers, and nested objects. An explicit `enable_thinking` takes precedence over the plugin's automatic setting. The plugin reserves fields for model selection, conversation content, streaming, output limits, server-side sessions, and search tools. The setting applies to questions and connection tests only.

Tests require neither saving nor enabling AI chat or selecting a speaker. They do not interrupt playback or write history, preferences, or configuration. Model/search charges may apply. Results apply only to the tested connection: related edits clear them, and late results after navigation are discarded. Failures suggest checks for URLs/modes, key permissions, or timeouts. Apply edits separately with Save settings.

## Custom Request Headers

Both the default model connection and the independent chat connection accept optional custom request headers as a JSON object, for example:

```json
{"x-opencode-session":"11111111-2222-4333-8444-555555555555"}
```

Default connection edits save automatically. For an independent connection, click Save settings or Save and fetch models. Reusing the default connection also reuses its headers; independent headers are not merged into it. Headers apply to the corresponding connection's model lists, streaming and ordinary chat, summaries, memory extraction, and command analysis. Leave the field blank or use `{}` to clear it. Existing configurations add no headers by default.

Values must be strings. Names are case insensitive; duplicate names, control characters, and overrides of `Authorization`, `Content-Type`, `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, or `X-Fetch-Timeout-Ms` are rejected. Keep the API key in its dedicated field. Custom header values are redacted from request errors and logs. Invalid input displays an error and is not saved.

The API fields are `ai_config.custom_headers` for the default connection (`POST /config`) and `custom_headers` for independent chat (`PUT /chat/config`), both string-to-string objects. Gateways requiring a session header can be configured with a stable value here. [OpenCode's documentation](https://opencode.ai/v2/docs/console/go/#where-can-i-use-it) requires a stable `x-opencode-session` for each conversation; the plugin does not generate or rotate this value automatically.

## Web Search

Select `Chat Completions` or `Responses` under the conversation model settings. Both fresh and upgraded configurations default to Chat Completions to preserve existing provider/model behavior. The selection applies to conversation, summaries, and memory extraction; command analysis keeps its existing endpoint. A shared default connection reuses the URL, key, and headers, while the conversation protocol is selected independently.

- **Chat Completions** calls `<API URL>/chat/completions` for existing OpenAI-compatible services. Search sends `enable_search: true` only to official DashScope endpoints (including international and US endpoints) and workspace addresses under `*.maas.aliyuncs.com`. For other addresses, the search switch is disabled and its preference is retained.
- **Responses** calls `<API URL>/responses`, including custom addresses. Enter a versioned base URL such as `https://example.com/v1` or Ark's `https://ark.cn-beijing.volces.com/api/v3`, rather than a full endpoint. Search adds `tools: [{"type":"web_search"}]`; disabling it omits the tools. The provider, model, and gateway must support Responses and its server-side search tool. Chat Completions or a standalone search endpoint alone is insufficient.

Search defaults to off and applies only to conversation, never summaries, memory extraction, or command analysis. It allows the model to search when needed; it neither guarantees a search on each turn nor treats a tool declaration as proof of successful search. Additional charges may apply; consult your provider's documentation, including [Model Studio](https://help.aliyun.com/en/model-studio/web-search). Responses defaults to the provider's thinking settings. Output-token caps are 8,192 for conversation and 4,096 for background requests, allowing for reasoning and tool processing that may count against the output budget; reaching the cap surfaces a truncation error.

Both protocols share the existing timeout (up to 30 seconds), streaming transport, bounded queues, and cancellation. Unsupported endpoints, search errors, and timeouts surface as errors without switching protocols or retrying ordinary chat, preventing duplicate charges and misleading real-time answers. Responses streams require `response.completed`; failure, truncation, text-done events alone, or disconnects cannot complete a turn. Partial text remains available but is excluded from successful context and speech. A final completed response with text also works without delta events.

Responses sends `store: false` and keeps history locally without `previous_response_id`, preserving context-disable, history-clear, and memory semantics. Actual remote retention follows the provider's policy. Client-executed function/custom tools and standalone search APIs are not implemented.

## Speech and Music Recovery

Model SSE incrementally updates the current answer on the page, with status pushes throttled to at most once per 200 ms. Native speaker TTS always waits for the complete model answer. Answers are split at sentence boundaries into segments of up to 200 characters, with at most 1,200 characters spoken. Full answers remain in history. Model reasoning content is not spoken.

Waiting feedback is enabled by default. After suspending music and interrupting the native answer, only the requesting speaker says “收到，正在思考” (received, thinking). The hint runs alongside the model request and is skipped entirely when the model has already finished by the time takeover completes, so its audible window cannot delay the answer. A three-second startup guard precedes the spoken answer, measured from hint dispatch so the cloud round-trip counts toward the window. Hint failures are logged without failing the model answer. Disable it in AI settings; text-only tests send no hint. Known hybrid thinking models on official DashScope endpoints share the command analyzer's non-thinking parameter. Other providers and thinking-only models retain their parameters. Network, model, and context still affect response time.

Once a page question is accepted, the page confirms submission and shows processing progress. History-refresh failures appear as separate warnings rather than submission failures; actual model and speech failures retain their task errors.

After group/DLNA validation, position capture, and acquisition of an interaction lease, model requests overlap native-answer stop commands. Both waiting feedback and answer TTS wait until takeover has finished. Task logs record model start, first content, takeover completion, and speech dispatch times. With AI chat enabled, idle conversation-poll backoff is capped at the greater of the user interval and two seconds; otherwise the five-second cap and failure backoff remain unchanged. Cloud conversation availability is outside plugin control.

The requesting speaker directly runs two `pause → stop` rounds, 600ms apart. Nonzero stop acknowledgements from HD and other devices can be checked through two fresh status reads; passing the first round still requires the second stop. See [Interrupting XiaoAI answers](interrupt-answer.md) for failure and cancellation rules. Other group members stop concurrently with that interruption so a slow member cannot delay its first round. Speech still waits for all takeover tasks to finish. Cloud acknowledgements and status reads do not prove silence; interruption effectiveness requires validation on the corresponding speaker model and firmware.

Chat suspends automatic track advancement and captures the original position and playback revision. Group playback pauses all members, speaks only on the requesting device, and then restores the shared queue at its common position. Offline members generate individual warnings. Previously paused or stopped music is not automatically started. A text-only test replacing spoken chat first stops the old answer and follows that task's music-recovery setting.

A cloud response with `device_data.code=3012` (remote-control timeout) may arrive after the speaker has started speaking. The plugin treats delivery as unconfirmed, avoids immediately resending through another endpoint, and does not directly mark the chat as failed. Continuing to the next segment or restoring music requires a fresh playing sample from this attempt, the startup guard, and two fresh idle samples. Idle alone, stale samples, or failed queries cannot confirm completion. If confirmation is unavailable within 90 seconds, the task stays unknown, retains its answer text, and leaves music paused. An unconfirmed waiting hint also retains its three-second startup guard. Other failures still try the compatibility endpoint; failure on both endpoints retains the existing failure handling.

TTS acknowledgement only confirms command acceptance. Each segment has a startup protection interval and requires two fresh idle samples with different timestamps to confirm completion. Unknown state or a 90-second segment deadline stops further segments and leaves music paused for manual recovery. Firmware-dependent speech status still requires real-device validation.

Web playback, pause, stop, scheduled playback, sleep-timer expiry, group changes, and DLNA takeover invalidate previous recovery tasks. Volume changes do not cancel chat. Stop active DLNA casting before starting spoken chat.

## History and Long-Term Memory

Chat data is isolated by account and device, uses independent versioned plugin-storage keys, and remains separate from song memory. New configurations reference the latest three successful turns, with summaries and preference memory off. Existing configurations retain their turn count, memory switch, and summary behavior on upgrade. Defaults keep at most 500 historical turns and 30 days of records, with the existing 12,000-character reference budget. Saving history does not automatically send it to the model. The follow-up window controls voice routing, not context scope, and does not survive restart.

Turning off “Include conversation history” sets `context_turns=0`: no old turns or summary are sent, and no summary is generated. When enabled, select 1–24 turns; a turn is one question and answer. Advanced “Keep a summary of earlier conversations” independently allows older references and a summary job after eight new turns (up to 2,000 characters). Summary generation makes additional model requests and pauses while conversation history is off.

“Remember my preferences” independently controls extraction and use of explicit facts/preferences, also making additional model requests. Limits are 100 entries per device, 300 characters each, and five relevant references without a vector database. With both context sources off, only the role prompt and current question are sent. Turning options off keeps local data; deletion uses separate cleanup actions. Automatic extraction never overwrites manual edits. Checkpointed extraction avoids recreating deleted preferences from processed turns. Configuration generations and storage revisions invalidate late background results.

Cancelled and failed tasks remain available for diagnostics but are excluded from successful conversation context. Deleting a turn removes automatically extracted memories from that source and rebuilds the summary; manually maintained memories remain. Resetting a session only changes its context boundary and clears its summary. Clearing history, long-term memory, or all data are separate operations. Storage revision checks reject late writes after deletion or clearing. Corrupt data is never overwritten with defaults.

## API

All paths below are relative to `/api/v1/jsplugin/miot` and require a host JWT. Device operations require `account_id` and `device_id` for a managed device. New endpoints return direct JSON; errors use `{error, detail}`. Existing endpoint responses remain compatible.

| Method and path | Purpose |
|---|---|
| `GET/PUT /chat/config` | Read or partially update chat configuration. Disabled by default. Pass `{}` in the optional `custom_body` object to clear it |
| `GET /chat/capabilities` | Report incremental HTTP availability (`streaming`) |
| `POST /chat/test-connection` | `{config: draft chat config, search?: boolean}`; no persistence or device operations; returns `{connected, search: not_requested/unconfirmed/completed}`, or an error on failure |
| `GET /chat/models` | List models using the effective chat connection |
| `POST /chat/messages` | `{account_id, device_id, text, speak?}`; returns 202 `{task_id, phase}`; questions limited to 2,000 characters |
| `GET /chat/status` | Device query parameters; returns task phase, follow-up window, and latest answer |
| `GET /chat/history` | Device parameters plus `offset` and `limit`; returns history, total, and summary |
| `DELETE /chat/history/{id}` | Delete a turn and its automatic memory sources |
| `POST /chat/cancel` | Device parameters and optional `close_session`, `resume_music`; defaults to closing the session without resuming music |
| `POST /chat/reset` | Reset session context |
| `GET/POST /chat/memories` | List memories or manually add one with `content` |
| `PUT/DELETE /chat/memories/{id}` | Edit or delete a memory |
| `POST /chat/clear` | Device parameters and `range: history/memory/all` |
| `WS /chat/ws` | Device query parameters; initial snapshot plus task, answer, and data-revision updates |

The chat connection can reuse analysis credentials or remain independent. Chat, summaries, and extraction use the chat connection. Chat defaults to a 30-second timeout, configurable from 1–30 seconds; analysis retains its existing six-second default. Shared scheduling permits two foreground requests and one low-priority background request, with one foreground model request per device. New hosts default to incremental receiving; older hosts use complete responses with a capability message on the page. Disable advanced “Show answers as they arrive” for model endpoints without SSE. Complete JSON returned by a streaming request is handled within that same request, with no automatic retry or duplicate question. Stop, new questions, and plugin shutdown cancel active streaming HTTP. Ordinary HTTP on older hosts or with incremental receiving off may continue to the host deadline. Stream failures/cancellations preserve partial text and actual status, excluded from successful context. Third-party TTS is a separate future plan; this change does not add early native-TTS speech.

## Module Boundaries and Validation

Conversation monitoring only receives and submits messages. `VoiceDispatcher` routes them; `MusicCommandService` handles music rules and AI analysis, while `VoiceEngine` remains a compatibility export. `PlaybackCoordinator` owns interaction leases, recovery, and takeover. `VoiceResumeCoordinator` manages existing native-assistant recovery per device. `SleepTimerService` unifies web, voice, and scheduled stop timers. `AIChatService`, `SpeechService`, and `ChatMemoryService` handle chat, speech, and memory respectively.

Validate in the plugin directory with `npx tsc --noEmit` and `node --experimental-strip-types --test tests/*.test.mjs`. In the frontend directory run `npm run typecheck && npm run build && npm test`. Run `songloft-plugin build`, then plugin validation in the build directory. Actual speech, interruption, and group recovery additionally require real-speaker testing.

See [AI chat testing](ai-chat-testing.md) for the coverage matrix and real-device acceptance checks.
