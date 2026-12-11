const RESERVED_BODY_FIELDS = new Set([
  '__proto__', 'model', 'messages', 'input', 'stream', 'max_tokens',
  'max_output_tokens', 'max_completion_tokens', 'store', 'previous_response_id',
  'conversation', 'background', 'tools', 'tool_choice', 'enable_search',
]);

export function validateAIRequestBody(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('自定义请求体必须是 JSON 对象');
  for (const key of Object.keys(raw)) {
    if (RESERVED_BODY_FIELDS.has(key.toLowerCase()))
      throw new Error(`自定义请求体不能覆盖插件管理的字段：${key}`);
  }
  return raw as Record<string, unknown>;
}

export function parseAIRequestBody(text: string): Record<string, unknown> {
  let raw: unknown;
  try { raw = JSON.parse(text.trim() || '{}'); }
  catch { throw new Error('自定义请求体 JSON 格式无效'); }
  return validateAIRequestBody(raw);
}
