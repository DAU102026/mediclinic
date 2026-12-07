const DEFAULT_RETRY_DELAY_MS = 300;
const MAX_TRANSIENT_RETRIES = 1;

const selectedProvider = (value = process.env.AI_PROVIDER) =>
  String(value || '').trim().toLowerCase() === 'gemini' ? 'gemini' : 'responses';

const normalizeGeminiSchema = (schema) => {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema.anyOf)) {
    const nonNull = schema.anyOf.find((item) => item?.type !== 'null');
    return nonNull ? { ...normalizeGeminiSchema(nonNull), nullable: true } : { type: 'STRING', nullable: true };
  }
  const result = {};
  if (schema.type) {
    result.type = ({ string: 'STRING', integer: 'INTEGER', number: 'NUMBER', boolean: 'BOOLEAN', object: 'OBJECT', array: 'ARRAY' })[schema.type] || schema.type;
  }
  if (schema.enum) result.enum = schema.enum;
  if (schema.required) result.required = schema.required;
  if (schema.properties) {
    result.properties = Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, normalizeGeminiSchema(value)]));
  }
  if (schema.items) result.items = normalizeGeminiSchema(schema.items);
  if (schema.maxItems !== undefined) result.maxItems = schema.maxItems;
  if (schema.nullable !== undefined) result.nullable = schema.nullable;
  return result;
};

const isCredentialFailure = (status, message) =>
  status === 401 || /API_KEY_INVALID|invalid api.?key|api key (?:is )?not valid|key (?:is )?(?:invalid|revoked|expired)/i.test(message);

const isQuotaExhausted = (message) =>
  /quota|billing|per day|per minute.*project|project.*limit|exhausted/i.test(message)
  && !/temporary|try again|retry after/i.test(message);

const isTransientRateLimit = (message, retryAfter) => {
  if (isQuotaExhausted(message)) return false;
  return Boolean(retryAfter) || /rate.?limit|temporar|try again|retry after/i.test(message);
};

const retryDelay = (retryAfter, attempt) => {
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000 <= 2000 ? seconds * 1000 : null;
  const dateDelay = Date.parse(retryAfter || '') - Date.now();
  if (Number.isFinite(dateDelay) && dateDelay > 0) return dateDelay <= 2000 ? dateDelay : null;
  return DEFAULT_RETRY_DELAY_MS * (attempt + 1);
};

const extractOpenAIText = (body) => {
  if (typeof body?.output_text === 'string') return body.output_text;
  const parts = [];
  for (const item of body?.output || []) {
    if (item.type !== 'message') continue;
    for (const content of item.content || []) {
      if (content.type === 'output_text' && typeof content.text === 'string') parts.push(content.text);
    }
  }
  return parts.join('');
};

const extractGeminiText = (body) => (body?.candidates || [])
  .flatMap((candidate) => candidate?.content?.parts || [])
  .map((part) => typeof part.text === 'string' ? part.text : '')
  .join('');

const getUsage = (provider, body) => {
  if (provider === 'gemini') {
    const usage = body?.usageMetadata || {};
    const input = usage.promptTokenCount ?? null;
    const output = usage.candidatesTokenCount ?? null;
    const thinking = usage.thoughtsTokenCount ?? 0;
    return { input, output, thinking, total: usage.totalTokenCount ?? (input === null || output === null ? null : input + output + thinking) };
  }
  const usage = body?.usage || {};
  const input = usage.input_tokens ?? null;
  const output = usage.output_tokens ?? null;
  const thinking = usage.output_tokens_details?.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens ?? 0;
  return { input, output, thinking, total: usage.total_tokens ?? (input === null || output === null ? null : input + output) };
};

const logAttempt = (logger, entry) => {
  logger?.info?.(`[AI] ${JSON.stringify(entry)}`);
};

const requestConfiguredAI = async ({
  systemPrompt,
  userPrompt,
  schema,
  schemaName,
  maxOutputTokens,
  fetchImpl = globalThis.fetch,
  provider = process.env.AI_PROVIDER,
  model = null,
  baseUrl = null,
  apiKey = null,
  apiKey1 = null,
  apiKey2 = null,
  timeoutMs = 12000,
  logger = console
}) => {
  const selected = selectedProvider(provider);
  const configuredModel = model || (selected === 'gemini' ? process.env.GEMINI_MODEL : process.env.OPENAI_MODEL);
  const configuredBaseUrl = baseUrl || (selected === 'gemini' ? process.env.GEMINI_BASE_URL : process.env.OPENAI_BASE_URL);
  const keys = selected === 'gemini'
    ? [
      { value: apiKey1 || process.env.GEMINI_API_KEY_1, label: 'Key 1' },
      { value: apiKey2 || process.env.GEMINI_API_KEY_2, label: 'Key 2' }
    ].filter((item, index, all) => item.value && all.findIndex((candidate) => candidate.value === item.value) === index)
    : [{ value: apiKey || process.env.OPENAI_API_KEY, label: 'Primary' }].filter((item) => item.value);

  if (!configuredModel || !configuredBaseUrl || !keys.length || typeof fetchImpl !== 'function') {
    logAttempt(logger, { provider: selected, model: configuredModel || null, key: null, input_tokens: null, output_tokens: null, thinking_tokens: null, total_tokens: null, response_ms: 0, http_status: null, fallback_reason: 'configuration_missing' });
    throw new Error('AI_CONFIGURATION_MISSING');
  }

  const root = String(configuredBaseUrl).replace(/\/+$/, '');
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
    const key = keys[keyIndex];
    let transientRetries = 0;
    while (true) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        const timeoutError = new Error('AI_REQUEST_TIMEOUT');
        timeoutError.name = 'AbortError';
        throw timeoutError;
      }
      const controller = new AbortController();
      const startedAt = Date.now();
      const timeout = setTimeout(() => controller.abort(), remainingMs);
      let status = null;
      let usage = { input: null, output: null, thinking: null, total: null };
      let fallbackReason = null;
      try {
        const isGemini = selected === 'gemini';
        const url = isGemini
          ? `${root}/models/${encodeURIComponent(configuredModel)}:generateContent`
          : `${root}/responses`;
        const body = isGemini
          ? {
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
            generationConfig: {
              responseMimeType: 'application/json',
              responseSchema: normalizeGeminiSchema(schema),
              maxOutputTokens
            }
          }
          : {
            model: configuredModel,
            input: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
            text: { format: { type: 'json_schema', name: schemaName, strict: true, schema } },
            max_output_tokens: maxOutputTokens
          };
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(isGemini ? { 'x-goog-api-key': key.value } : { Authorization: `Bearer ${key.value}` })
          },
          signal: controller.signal,
          body: JSON.stringify(body)
        });
        status = response.status;
        const responseBody = await response.json().catch(() => ({}));
        usage = getUsage(selected, responseBody);
        if (!response.ok) {
          const providerError = responseBody?.error || {};
          const details = Array.isArray(providerError.details) ? providerError.details : [];
          const message = [providerError.status, providerError.message, ...details.map((item) => item?.reason || item?.metadata?.reason || '')].filter(Boolean).join(' ');
          const error = new Error(`${isGemini ? 'GEMINI' : 'OPENAI'}_HTTP_${status}`);
          error.status = status;
          error.providerMessage = message;
          error.retryAfter = response.headers?.get?.('retry-after') || null;
          throw error;
        }
        const raw = isGemini ? extractGeminiText(responseBody) : extractOpenAIText(responseBody);
        if (!raw) throw new Error('AI_EMPTY_RESPONSE');
        const result = JSON.parse(raw);
        logAttempt(logger, { provider: selected, model: configuredModel, key: key.label, input_tokens: usage.input, output_tokens: usage.output, thinking_tokens: usage.thinking, total_tokens: usage.total, response_ms: Date.now() - startedAt, http_status: status, fallback_reason: null });
        return result;
      } catch (error) {
        lastError = error;
        const message = String(error?.providerMessage || '');
        let retry = false;
        if (error?.name === 'AbortError') {
          fallbackReason = 'timeout';
          retry = false;
        } else if (error?.status >= 500) {
          fallbackReason = `provider_http_${error.status}`;
          retry = transientRetries < MAX_TRANSIENT_RETRIES && [500, 502, 503, 504].includes(error.status);
        } else if (error?.status === 429) {
          fallbackReason = isTransientRateLimit(message, error.retryAfter) ? 'rate_limit_temporary' : 'quota_exhausted';
          retry = fallbackReason === 'rate_limit_temporary' && transientRetries < MAX_TRANSIENT_RETRIES;
        } else if (error?.status) {
          fallbackReason = `provider_http_${error.status}`;
        } else if (error instanceof SyntaxError) {
          fallbackReason = 'invalid_json';
        } else {
          fallbackReason = error?.message === 'AI_EMPTY_RESPONSE' ? 'empty_response' : 'provider_error';
        }
        logAttempt(logger, { provider: selected, model: configuredModel, key: key.label, input_tokens: usage.input, output_tokens: usage.output, thinking_tokens: usage.thinking, total_tokens: usage.total, response_ms: Date.now() - startedAt, http_status: status, fallback_reason: fallbackReason });
        clearTimeout(timeout);

        if (selected === 'gemini' && keyIndex === 0 && keys.length > 1 && isCredentialFailure(error?.status, message)) break;
        if (retry) {
          const waitMs = error?.status === 429 ? retryDelay(error.retryAfter, transientRetries) : DEFAULT_RETRY_DELAY_MS * (transientRetries + 1);
          if (waitMs === null || deadline - Date.now() <= waitMs) throw error;
          transientRetries += 1;
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          continue;
        }
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    }
  }
  throw lastError || new Error('AI_PROVIDER_UNAVAILABLE');
};

module.exports = { requestConfiguredAI, selectedProvider, normalizeGeminiSchema };
