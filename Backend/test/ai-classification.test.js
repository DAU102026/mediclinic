const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyByRules,
  createSymptomClassifier,
  emergencyResult,
  isEmergency,
  isValidContract,
  requestOpenAI
} = require('../src/config/ai');
const { createAIController } = require('../src/controllers/aiController');
const { createAIRouter } = require('../src/routes/aiRoutes');

const specialties = [
  { id: 4, name: 'Tim mạch' },
  { id: 9, name: 'Da liễu' },
  { id: 12, name: 'Nội tổng quát' }
];
const makeCandidate = (overrides = {}) => ({
  predicted_specialty: 'Da liễu',
  specialty_id: 9,
  recommendation_source: 'AI',
  urgency_level: 'ROUTINE',
  urgency_text: 'Có thể đặt lịch khám phù hợp.',
  initial_advice: 'Bạn có thể chọn dịch vụ trong chuyên khoa được gợi ý.',
  follow_up_questions: ['Triệu chứng bắt đầu từ khi nào?'],
  booking_allowed: true,
  disclaimer: 'Chỉ mang tính tham khảo.',
  ...overrides
});

test('triage display normalization uses API values and leaves missing or invalid urgency unknown', async () => {
  const { normalizeSymptomTriageResult, shouldRequestServiceAdvice } = await import('../../Frontend/src/utils/symptomAssistant.mjs');
  const normalized = normalizeSymptomTriageResult(makeCandidate({ urgency_level: 'URGENT' }));
  assert.equal(normalized.predicted_specialty, 'Da liễu');
  assert.equal(normalized.urgency_level, 'URGENT');
  assert.equal(normalized.recommendation_source, 'AI');

  for (const result of [null, {}, makeCandidate({ urgency_level: 'UNVERIFIED' })]) {
    const triage = normalizeSymptomTriageResult(result);
    if (result === null) {
      assert.equal(triage, null);
    } else {
      assert.equal(triage.urgency_level, null);
    }
  }
  assert.equal(normalizeSymptomTriageResult(makeCandidate({ booking_allowed: false })).booking_allowed, false);
  assert.equal(shouldRequestServiceAdvice('đau chân', makeCandidate({ booking_allowed: false })), false);
  assert.equal(shouldRequestServiceAdvice('ngứa da và nổi mẩn đỏ', makeCandidate({ follow_up_questions: ['Bắt đầu từ khi nào?'], booking_allowed: true })), true);
});

test('chấp nhận đầu ra đủ schema, chỉ giữ chuyên khoa hoạt động và chuẩn hóa source', async () => {
  const classifier = createSymptomClassifier({ provider: async () => makeCandidate(), logger: {} });
  const result = await classifier('Da bị ngứa', specialties);
  assert.deepEqual(Object.keys(result).sort(), [
    'assessment_status', 'booking_allowed', 'disclaimer', 'follow_up_questions', 'initial_advice',
    'predicted_specialty', 'recommendation_source', 'specialty_id', 'urgency_level', 'urgency_text'
  ].sort());
  assert.equal(result.recommendation_source, 'AI');
  assert.equal(result.specialty_id, 9);
  assert.equal(result.predicted_specialty, 'Da liễu');
  assert.equal(result.follow_up_questions.length, 1);
});

test('đầu ra thiếu trường, thêm trường hoặc câu hỏi quá 3 bị fallback', async () => {
  for (const invalid of [
    (() => { const { initial_advice, ...rest } = makeCandidate(); return rest; })(),
    makeCandidate({ possible_conditions: ['x'] }),
    makeCandidate({ follow_up_questions: ['1', '2', '3', '4'] })
  ]) {
    const result = await createSymptomClassifier({ provider: async () => invalid, logger: {} })('ngứa da', specialties);
    assert.equal(result.recommendation_source, 'RULE_BASED');
  }
  assert.equal(isValidContract(makeCandidate()), true);
});

test('từ chối ID không tồn tại, chuyên khoa không hoạt động hoặc ID lệch tên', async () => {
  for (const candidate of [
    makeCandidate({ specialty_id: 999 }),
    makeCandidate({ predicted_specialty: 'Khoa đã ngừng', specialty_id: 33 }),
    makeCandidate({ predicted_specialty: 'Tim mạch', specialty_id: 9 })
  ]) {
    const result = await createSymptomClassifier({ provider: async () => candidate, logger: {} })('mô tả triệu chứng', specialties);
    assert.equal(result.recommendation_source, 'RULE_BASED');
    assert.ok(specialties.some((item) => item.id === result.specialty_id) || result.specialty_id === null);
  }
});

test('nhận diện dấu hiệu cấp cứu trước provider và cấm đặt lịch', async () => {
  for (const phrase of ['đau ngực dữ dội', 'khó thở nặng, tím tái', 'không thở được', 'co giật', 'bất tỉnh', 'dấu hiệu đột quỵ, méo miệng', 'liệt nửa người', 'chảy máu nhiều không cầm', 'chảy máu ồ ạt']) {
    assert.equal(isEmergency(phrase), true, phrase);
  }
  let called = false;
  const result = await createSymptomClassifier({ provider: async () => { called = true; }, logger: {} })('Tôi bị đau ngực dữ dội', specialties);
  assert.equal(called, false);
  assert.deepEqual(result, emergencyResult());
  assert.equal(result.urgency_level, 'EMERGENCY');
  assert.equal(result.booking_allowed, false);
  assert.equal(result.recommendation_source, 'RULE_BASED');
  const { isSymptomBookingAllowed } = await import('../../Frontend/src/utils/symptomAssistant.mjs');
  assert.equal(isSymptomBookingAllowed(result), false);
  assert.equal(isSymptomBookingAllowed({ urgency_level: 'ROUTINE', booking_allowed: true, predicted_specialty: null, specialty_id: null }), false);
  assert.equal(isSymptomBookingAllowed({ urgency_level: 'URGENT', booking_allowed: false }), false);
});

test('không nhận nhầm đau tai thành cấp cứu; tôn trọng phủ định nhưng vẫn bắt dấu hiệu dương tính', () => {
  for (const phrase of ['đau tai', 'đau tai nhẹ', 'không đau ngực dữ dội', 'không khó thở nặng', 'không tím tái']) {
    assert.equal(isEmergency(phrase), false, phrase);
  }
  for (const phrase of ['môi tím tái', 'da xanh', 'không thở được', 'ngạt thở', 'đau ngực dữ dội nhưng không khó thở']) {
    assert.equal(isEmergency(phrase), true, phrase);
  }
});

test('mô tả mơ hồ hoặc chỉ nêu đau tại một vị trí cần làm rõ và không cho đặt lịch', async () => {
  const active = [...specialties, { id: 15, name: 'Tai Mũi Họng' }];
  let providerCalls = 0;
  const classifier = createSymptomClassifier({ provider: async () => { providerCalls += 1; return makeCandidate(); }, logger: {} });
  for (const phrase of ['Không biết mình bị gì', 'Cảm thấy trong người không khỏe', 'đau chân', 'Tôi đau chân, khám khoa nào?', 'đau tai nhẹ', 'đau tai hơi nhẹ']) {
    const result = await classifier(phrase, active);
    assert.equal(result.urgency_level, null, phrase);
    assert.equal(result.booking_allowed, false, phrase);
    assert.equal(result.assessment_status, /đau chân|đau tai/.test(phrase) ? 'CLARIFY' : 'NEEDS_INFORMATION', phrase);
    assert.ok(result.follow_up_questions.length > 0, phrase);
    assert.notEqual(result.urgency_level, 'EMERGENCY', phrase);
  }
  const ear = await classifier('đau tai nhẹ', active);
  assert.equal(ear.predicted_specialty, 'Tai Mũi Họng', 'specialty may be shown as preliminary guidance');
  assert.equal(providerCalls, 0, 'ambiguous examples are handled conservatively before provider classification');
});

test('API trả urgency chưa xác định và booking_allowed false cho mô tả mơ hồ; emergency luôn chặn', async () => {
  const active = [...specialties, { id: 15, name: 'Tai Mũi Họng' }];
  const classify = createSymptomClassifier({
    provider: async () => makeCandidate({ follow_up_questions: [], booking_allowed: true }),
    logger: {}
  });
  const controller = createAIController({ db: { query: async () => [active] }, classify });
  const invoke = async (symptoms) => {
    const response = { statusCode: null, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await controller.classifySymptom({ body: { symptoms } }, response, (error) => { throw error; });
    return response;
  };
  for (const symptoms of ['Không biết mình bị gì', 'Tôi cảm thấy trong người không khỏe, nhưng không biết mình bị gì', 'đau chân', 'đau tai nhẹ']) {
    const response = await invoke(symptoms);
    assert.equal(response.statusCode, 200, symptoms);
    assert.equal(response.body.data.urgency_level, null, symptoms);
    assert.equal(response.body.data.booking_allowed, false, symptoms);
    assert.equal(response.body.data.assessment_status, symptoms.includes('đau chân') || symptoms.includes('đau tai') ? 'CLARIFY' : 'NEEDS_INFORMATION', symptoms);
    assert.ok(response.body.data.follow_up_questions.length > 0, symptoms);
  }
  const clear = await invoke('Tôi bị ngứa da và nổi mẩn đỏ ở cánh tay');
  assert.equal(clear.body.data.urgency_level, 'ROUTINE');
  assert.equal(clear.body.data.booking_allowed, true);
  assert.equal(clear.body.data.assessment_status, 'ASSESSED');
  const emergency = await invoke('Đau ngực dữ dội kèm khó thở');
  assert.equal(emergency.body.data.urgency_level, 'EMERGENCY');
  assert.equal(emergency.body.data.booking_allowed, false);
});

test('câu hỏi phụ không khóa một kết quả đủ điều kiện; booking false vẫn yêu cầu làm rõ', async () => {
  const optionalQuestion = createSymptomClassifier({
    provider: async () => makeCandidate({ follow_up_questions: ['Bắt đầu từ khi nào?'], booking_allowed: true }),
    logger: {}
  });
  const assessed = await optionalQuestion('ngứa da và nổi mẩn đỏ ở cánh tay', specialties);
  assert.equal(assessed.urgency_level, 'ROUTINE');
  assert.equal(assessed.booking_allowed, true);
  assert.equal(assessed.assessment_status, 'ASSESSED');
  assert.equal(assessed.specialty_id, 9);
  assert.deepEqual(assessed.follow_up_questions, ['Bắt đầu từ khi nào?']);

  const needsDetails = createSymptomClassifier({
    provider: async () => makeCandidate({ follow_up_questions: ['Bắt đầu từ khi nào?'], booking_allowed: false }),
    logger: {}
  });
  const clarify = await needsDetails('ngứa da và nổi mẩn đỏ ở cánh tay', specialties);
  assert.equal(clarify.urgency_level, null);
  assert.equal(clarify.booking_allowed, false);
  assert.equal(clarify.assessment_status, 'CLARIFY');
  assert.equal(clarify.specialty_id, 9, 'retain a supported preliminary specialty');
});

test('không tìm được chuyên khoa thì không tự gán ID hoặc mở nút đặt lịch', async () => {
  const available = specialties.filter((specialty) => specialty.id !== 12);
  const result = classifyByRules('đau răng', available);
  assert.equal(result.specialty_id, null);
  assert.equal(result.predicted_specialty, null);
  assert.equal(result.booking_allowed, false);
  assert.ok(result.follow_up_questions.length > 0);
  assert.doesNotMatch(result.initial_advice, /Nội tổng quát/);
  const modelNoMatch = await createSymptomClassifier({ provider: async () => makeCandidate({ predicted_specialty: null, specialty_id: null }), logger: {} })('đau răng', available);
  assert.equal(modelNoMatch.recommendation_source, 'AI');
  assert.equal(modelNoMatch.specialty_id, null);
  assert.equal(modelNoMatch.booking_allowed, false);
  let providerCalled = false;
  const noActiveSpecialties = await createSymptomClassifier({ provider: async () => { providerCalled = true; }, logger: {} })('mô tả bất kỳ', []);
  assert.equal(providerCalled, false);
  assert.equal(noActiveSpecialties.specialty_id, null);
  assert.equal(noActiveSpecialties.booking_allowed, false);
});

test('no-specialty AI answer is retained with its clarifying questions', async () => {
  const candidate = makeCandidate({ predicted_specialty: null, specialty_id: null, follow_up_questions: ['Biểu hiện cụ thể là gì?', 'Bắt đầu từ khi nào?'], booking_allowed: false });
  const aiNoMatch = await createSymptomClassifier({ provider: async () => candidate, logger: {} })('Mô tả triệu chứng không thuộc danh sách', specialties);
  assert.equal(aiNoMatch.recommendation_source, 'AI');
  assert.equal(aiNoMatch.specialty_id, null);
  assert.equal(aiNoMatch.booking_allowed, false);
  assert.equal(aiNoMatch.follow_up_questions.length, 2);
});

test('fever medication request is not prescribed and vague skin concern asks for details', async () => {
  let providerCalled = false;
  const classifier = createSymptomClassifier({ provider: async () => { providerCalled = true; return makeCandidate(); }, logger: {} });
  const fever = await classifier('Có thuốc nào uống hết sốt không?', specialties);
  assert.equal(fever.specialty_id, null);
  assert.equal(fever.booking_allowed, false);
  assert.match(fever.initial_advice, /không thể đề xuất thuốc/i);
  assert.doesNotMatch(JSON.stringify(fever), /\b\d+\s*(mg|viên)\b|liều\s+\d/i);

  const skin = await classifier('Da mặt của tôi bị xấu nên cần đi khám khoa nào?', specialties);
  assert.equal(skin.specialty_id, null);
  assert.equal(skin.booking_allowed, false);
  assert.ok(skin.follow_up_questions.length > 0 && skin.follow_up_questions.length <= 3);
  assert.equal(providerCalled, false);
});

test('Răng Hàm Mặt chỉ được gợi ý nếu chuyên khoa đang hoạt động', () => {
  const active = [...specialties, { id: 21, name: 'Răng Hàm Mặt' }];
  const result = classifyByRules('Tôi bị đau răng ê buốt, nên khám gì?', active);
  assert.equal(result.specialty_id, 21);
  assert.equal(result.predicted_specialty, 'Răng Hàm Mặt');
  assert.equal(result.booking_allowed, true);

  const unavailable = classifyByRules('Tôi bị đau răng ê buốt, nên khám gì?', specialties);
  assert.equal(unavailable.specialty_id, null);
  assert.equal(unavailable.booking_allowed, false);
});

test('luật dự phòng nhận được chuyên khoa đang hoạt động có tên ngắn là răng', async () => {
  const actualSpecialty = [{ id: 6, name: 'răng' }];
  const result = await createSymptomClassifier({
    provider: async () => { throw new Error('provider unavailable'); },
    logger: {}
  })('Tôi bị đau răng ê buốt', actualSpecialty);

  assert.equal(result.recommendation_source, 'RULE_BASED');
  assert.equal(result.specialty_id, 6);
  assert.equal(result.predicted_specialty, 'răng');
  assert.equal(result.booking_allowed, true);
});

test('assistant routes appointment questions to existing pages without inventing lookup results', async () => {
  const { getAssistantNavigationIntent, formatSymptomReply, formatMatchedServiceReply, isSymptomBookingAllowed } = await import('../../Frontend/src/utils/symptomAssistant.mjs');
  const availability = getAssistantNavigationIntent('Bác sĩ hôm nay có ca khám nào trống?', true);
  assert.equal(availability.kind, 'availability');
  assert.equal(availability.action.link, '/patient/booking');
  assert.match(availability.message, /chưa tra cứu khung giờ cụ thể/);

  const guestHistory = getAssistantNavigationIntent('Ngày mai tôi có lịch khám không?', false);
  assert.equal(guestHistory.action.link, '/login');
  const patientHistory = getAssistantNavigationIntent('Ngày mai tôi có lịch khám không?', true);
  assert.equal(patientHistory.action.link, '/patient/history');

  const emergency = emergencyResult();
  assert.equal(isSymptomBookingAllowed(emergency), false);
  assert.equal(isSymptomBookingAllowed({ booking_allowed: true, urgency_level: 'ROUTINE', predicted_specialty: null, specialty_id: null }), false);
  const reply = formatSymptomReply(emergency);
  assert.doesNotMatch(reply, /EMERGENCY|RULE_BASED|AI|fallback/);
  assert.match(reply, /115/);
  const matchedServiceReply = formatMatchedServiceReply({
    predicted_specialty: null,
    initial_advice: 'Chưa tìm được chuyên khoa phù hợp từ mô tả này.'
  });
  assert.match(matchedServiceReply, /dịch vụ sau có thể phù hợp/i);
  assert.doesNotMatch(matchedServiceReply, /chưa tìm được chuyên khoa/i);
});

test('lỗi provider, timeout và JSON lỗi đều dùng fallback mà không log triệu chứng', async () => {
  const warnings = [];
  for (const error of [new Error('provider failed'), Object.assign(new Error('timeout'), { name: 'AbortError' }), new SyntaxError('bad JSON')]) {
    const result = await createSymptomClassifier({ provider: async () => { throw error; }, logger: { warn: (...args) => warnings.push(args.join(' ')) } })('da bị ngứa', specialties);
    assert.equal(result.recommendation_source, 'RULE_BASED');
  }
  assert.ok(warnings.every((line) => !line.includes('da bị ngứa')));
  assert.ok(warnings.every((line) => !line.includes('provider failed')));
});

test('chặn mô tả rỗng hoặc quá 2.000 ký tự trước provider', async () => {
  let called = false;
  const classifier = createSymptomClassifier({ provider: async () => { called = true; }, logger: {} });
  await assert.rejects(() => classifier('x'.repeat(2001), specialties), /INVALID_SYMPTOMS/);
  await assert.rejects(() => classifier('   ', specialties), /INVALID_SYMPTOMS/);
  assert.equal(called, false);
});

test('Responses API request dùng model/config và JSON Schema; không cần gọi OpenAI thật', async () => {
  let captured;
  const result = makeCandidate();
  const response = await requestOpenAI({
    symptoms: 'ngứa da', specialties, apiKey: 'test-only-key', model: 'test-selected-model', baseUrl: 'https://provider.example/v1',
    provider: 'responses', logger: {}, fetchImpl: async (url, options) => {
      captured = { url, options, body: JSON.parse(options.body) };
      return { ok: true, json: async () => ({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] }) };
    }
  });
  assert.equal(captured.url, 'https://provider.example/v1/responses');
  assert.equal(captured.body.model, 'test-selected-model');
  assert.equal(captured.body.text.format.type, 'json_schema');
  assert.equal(captured.body.text.format.strict, true);
  assert.equal(captured.options.headers.Authorization, 'Bearer test-only-key');
  assert.deepEqual(response, result);
});

test('Gemini generateContent gọi đúng URL, gửi schema JSON và ghi usage an toàn', async () => {
  let captured;
  const logs = [];
  const expected = makeCandidate();
  const result = await requestOpenAI({
    symptoms: 'ngứa da', specialties, provider: 'gemini',
    apiKey1: 'gemini-test-key-one', model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta', logger: { info: (line) => logs.push(line) },
    fetchImpl: async (url, options) => {
      captured = { url, options, body: JSON.parse(options.body) };
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify(expected) }] } }],
        usageMetadata: { promptTokenCount: 41, candidatesTokenCount: 25, thoughtsTokenCount: 7, totalTokenCount: 73 }
      }) };
    }
  });
  assert.equal(captured.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
  assert.equal(captured.options.headers['x-goog-api-key'], 'gemini-test-key-one');
  assert.equal(captured.options.headers.Authorization, undefined);
  assert.equal(captured.body.generationConfig.responseMimeType, 'application/json');
  assert.equal(captured.body.generationConfig.responseSchema.properties.specialty_id.nullable, true);
  assert.deepEqual(result, expected);
  assert.match(logs[0], /"provider":"gemini"/);
  assert.match(logs[0], /"key":"Key 1"/);
  assert.match(logs[0], /"input_tokens":41/);
  assert.match(logs[0], /"output_tokens":25/);
  assert.match(logs[0], /"thinking_tokens":7/);
  assert.match(logs[0], /"total_tokens":73/);
  assert.doesNotMatch(logs.join(' '), /gemini-test-key-one/);
});

test('AI_PROVIDER=gemini đọc GEMINI_* từ môi trường và chọn generateContent', async () => {
  const names = ['AI_PROVIDER', 'GEMINI_BASE_URL', 'GEMINI_MODEL', 'GEMINI_API_KEY_1', 'GEMINI_API_KEY_2'];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    AI_PROVIDER: 'gemini',
    GEMINI_BASE_URL: 'https://env-gemini.mock/v1beta',
    GEMINI_MODEL: 'env-selected-model',
    GEMINI_API_KEY_1: 'env-gemini-key-1',
    GEMINI_API_KEY_2: ''
  });
  try {
    let capturedUrl;
    let capturedKey;
    await requestOpenAI({
      symptoms: 'ngứa da', specialties, logger: {},
      fetchImpl: async (url, options) => {
        capturedUrl = url;
        capturedKey = options.headers['x-goog-api-key'];
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(makeCandidate()) }] } }] }) };
      }
    });
    assert.equal(capturedUrl, 'https://env-gemini.mock/v1beta/models/env-selected-model:generateContent');
    assert.equal(capturedKey, 'env-gemini-key-1');
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});

test('chatbot dùng response Gemini giả lập với dữ liệu test và giữ contract API', async () => {
  let receivedPath;
  let receivedKey;
  let requestPayload;
  const logs = [];
  const classifier = createSymptomClassifier({
    provider: (args) => requestOpenAI({ ...args, provider: 'gemini', apiKey1: 'local-fake-key', model: 'gemini-3.5-flash-lite', baseUrl: 'https://gemini.mock/v1beta', logger: { info: (line) => logs.push(line) }, fetchImpl: async (url, options) => {
      receivedPath = url;
      receivedKey = options.headers['x-goog-api-key'];
      requestPayload = JSON.parse(options.body);
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify(makeCandidate()) }] } }],
        usageMetadata: { promptTokenCount: 19, candidatesTokenCount: 12, thoughtsTokenCount: 3, totalTokenCount: 34 }
      }) };
    } }), logger: {}
  });
  const result = await classifier('Tôi bị ngứa da và nổi mẩn đỏ ở cánh tay.', specialties);
  assert.equal(receivedPath, 'https://gemini.mock/v1beta/models/gemini-3.5-flash-lite:generateContent');
  assert.equal(receivedKey, 'local-fake-key');
  assert.equal(requestPayload.contents[0].role, 'user');
  assert.equal(result.recommendation_source, 'AI');
  assert.equal(result.assessment_status, 'ASSESSED');
  assert.equal(result.specialty_id, 9);
  assert.match(logs[0], /"http_status":200/);
  assert.match(logs[0], /"total_tokens":34/);
});

test('API chatbot giữ nguyên JSON frontend khi Gemini giả lập trả kết quả', async () => {
  const classify = createSymptomClassifier({
    provider: (args) => requestOpenAI({ ...args, provider: 'gemini', apiKey1: 'fake-key', model: 'fake-model', baseUrl: 'https://gemini.mock/v1beta', logger: {}, fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(makeCandidate()) }] } }] })
    }) }),
    logger: {}
  });
  const controller = createAIController({ db: { query: async () => [specialties] }, classify });
  const response = { statusCode: null, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await controller.classifySymptom({ body: { symptoms: 'ngứa da' } }, response, (error) => { throw error; });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.data.recommendation_source, 'AI');
  assert.equal(response.body.data.assessment_status, 'ASSESSED');
  assert.equal(response.body.data.booking_allowed, true);
  assert.deepEqual(Object.keys(response.body.data).sort(), [
    'assessment_status', 'booking_allowed', 'disclaimer', 'follow_up_questions', 'initial_advice',
    'predicted_specialty', 'recommendation_source', 'specialty_id', 'urgency_level', 'urgency_text'
  ].sort());
});

test('Gemini Key 2 is used only after the primary key is rejected', async () => {
  const headers = [];
  const logs = [];
  const result = await requestOpenAI({
    symptoms: 'ngứa da', specialties, provider: 'gemini', apiKey1: 'bad-key', apiKey2: 'backup-key',
    model: 'mock-gemini-model', baseUrl: 'https://gemini.example/v1beta', logger: { info: (line) => logs.push(line) },
    fetchImpl: async (_url, options) => {
      headers.push(options.headers['x-goog-api-key']);
      if (headers.length === 1) return { ok: false, status: 401, headers: { get: () => null }, json: async () => ({ error: { message: 'invalid API key' } }) };
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(makeCandidate()) }] } }] }) };
    }
  });
  assert.deepEqual(headers, ['bad-key', 'backup-key']);
  assert.equal(result.predicted_specialty, 'Da liễu');
  assert.match(logs[0], /"key":"Key 1"/);
  assert.match(logs[1], /"key":"Key 2"/);
  assert.doesNotMatch(logs.join(' '), /bad-key|backup-key/);
});

test('Gemini 403 rotates only when the provider identifies an invalid API key', async () => {
  let calls = 0;
  const result = await requestOpenAI({
    symptoms: 'ngứa da', specialties, provider: 'gemini', apiKey1: 'revoked-key', apiKey2: 'backup-key',
    model: 'mock-model', baseUrl: 'https://gemini.example/v1beta', logger: {},
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 403, headers: { get: () => null }, json: async () => ({ error: { status: 'PERMISSION_DENIED', message: 'API key not valid. Please pass a valid API key.' } }) };
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(makeCandidate()) }] } }] }) };
    }
  });
  assert.equal(calls, 2);
  assert.equal(result.predicted_specialty, 'Da liễu');
});

test('Gemini never rotates keys on quota 429; only a transient 429 retries once', async () => {
  let quotaCalls = 0;
  await assert.rejects(() => requestOpenAI({
    symptoms: 'ngứa da', specialties, provider: 'gemini', apiKey1: 'primary', apiKey2: 'backup',
    model: 'mock-model', baseUrl: 'https://gemini.example/v1beta', logger: {},
    fetchImpl: async () => { quotaCalls += 1; return { ok: false, status: 429, headers: { get: () => null }, json: async () => ({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for requests per day' } }) }; }
  }), /GEMINI_HTTP_429/);
  assert.equal(quotaCalls, 1);

  let transientCalls = 0;
  const result = await requestOpenAI({
    symptoms: 'ngứa da', specialties, provider: 'gemini', apiKey1: 'primary', apiKey2: 'backup',
    model: 'mock-model', baseUrl: 'https://gemini.example/v1beta', logger: {},
    fetchImpl: async () => {
      transientCalls += 1;
      if (transientCalls === 1) return { ok: false, status: 429, headers: { get: () => '0' }, json: async () => ({ error: { message: 'Temporary rate limit, retry after' } }) };
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(makeCandidate()) }] } }] }) };
    }
  });
  assert.equal(transientCalls, 2);
  assert.equal(result.predicted_specialty, 'Da liễu');

  let longBackoffCalls = 0;
  await assert.rejects(() => requestOpenAI({
    symptoms: 'ngứa da', specialties, provider: 'gemini', apiKey1: 'primary', apiKey2: 'backup',
    model: 'mock-model', baseUrl: 'https://gemini.example/v1beta', logger: {},
    fetchImpl: async () => { longBackoffCalls += 1; return { ok: false, status: 429, headers: { get: () => '10' }, json: async () => ({ error: { message: 'Temporary rate limit' } }) }; }
  }), /GEMINI_HTTP_429/);
  assert.equal(longBackoffCalls, 1, 'do not retry before a long Retry-After window');
});

test('Gemini 403/404 do not rotate keys; 500/503 and timeout have bounded retry then fallback', async () => {
  for (const status of [403, 404]) {
    let calls = 0;
    await assert.rejects(() => requestOpenAI({
      symptoms: 'ngứa da', specialties, provider: 'gemini', apiKey1: 'primary', apiKey2: 'backup',
      model: 'mock-model', baseUrl: 'https://gemini.example/v1beta', logger: {},
      fetchImpl: async () => { calls += 1; return { ok: false, status, headers: { get: () => null }, json: async () => ({ error: { message: 'permission or model error' } }) }; }
    }), new RegExp(`GEMINI_HTTP_${status}`));
    assert.equal(calls, 1, `status ${status} must not cause key rotation or retry`);
  }
  for (const status of [500, 503]) {
    let calls = 0;
    const logs = [];
    const logger = { info: (line) => logs.push(line) };
    const result = await createSymptomClassifier({
      provider: (args) => requestOpenAI({ ...args, provider: 'gemini', apiKey1: 'primary', model: 'mock-model', baseUrl: 'https://gemini.example/v1beta', logger, fetchImpl: async () => {
        calls += 1;
        return { ok: false, status, headers: { get: () => null }, json: async () => ({ error: { message: 'temporary provider error' } }) };
      } }), logger: {}
    })('ngứa da và nổi mẩn đỏ', specialties);
    assert.equal(calls, 2, `status ${status} should retry once`);
    assert.equal(result.recommendation_source, 'RULE_BASED');
    assert.ok(logs.some((line) => line.includes(`"http_status":${status}`)));
    assert.ok(logs.some((line) => line.includes(`"fallback_reason":"provider_http_${status}"`)));
  }

  let timeoutCalls = 0;
  const timeoutLogs = [];
  const timedOut = await createSymptomClassifier({
    provider: (args) => requestOpenAI({ ...args, provider: 'gemini', apiKey1: 'primary', model: 'mock-model', baseUrl: 'https://gemini.example/v1beta', timeoutMs: 15, logger: { info: (line) => timeoutLogs.push(line) }, fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      timeoutCalls += 1;
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    }) }), logger: {}
  })('ngứa da và nổi mẩn đỏ', specialties);
  assert.equal(timeoutCalls, 1, 'timeout aborts the provider call and falls back without spending another timeout window');
  assert.equal(timedOut.recommendation_source, 'RULE_BASED');
  assert.ok(timeoutLogs.some((line) => line.includes('"fallback_reason":"timeout"')));
});

test('provider giả lập trả HTTP 503 hoặc timeout thì Backend fallback RULE_BASED', async () => {
  const runAgainstMockProvider = async ({ statusCode = null, timeoutMs = 500 }) => {
    const logs = [];
    const classifier = createSymptomClassifier({
      provider: (args) => requestOpenAI({ ...args, provider: 'responses', apiKey: 'local-test-only', model: 'local-test-model', baseUrl: 'https://provider.mock/v1', timeoutMs, logger: { info: (line) => logs.push(line) }, fetchImpl: async (_url, { signal }) => {
        if (statusCode) return { ok: false, status: statusCode, headers: { get: () => null }, json: async () => ({ error: { message: 'simulated provider failure' } }) };
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('simulated timeout'), { name: 'AbortError' })), { once: true }));
      } }), logger: {}
    });
    return { result: await classifier('Tôi bị ngứa da và nổi mẩn đỏ ở cánh tay.', specialties), logs };
  };

  const { result: unavailable, logs: unavailableLogs } = await runAgainstMockProvider({ statusCode: 503 });
  assert.equal(unavailable.recommendation_source, 'RULE_BASED');
  assert.equal(unavailable.specialty_id, 9);
  assert.equal(unavailable.booking_allowed, true);
  assert.ok(unavailableLogs.some((line) => line.includes('"http_status":503')));

  const { result: timedOut, logs: timeoutLogs } = await runAgainstMockProvider({ timeoutMs: 20 });
  assert.equal(timedOut.recommendation_source, 'RULE_BASED');
  assert.equal(timedOut.specialty_id, 9);
  assert.ok(timeoutLogs.some((line) => line.includes('"fallback_reason":"timeout"')));
});

test('retry 503 không kéo dài tổng thời gian AI vượt timeout đã cấu hình', async () => {
  let calls = 0;
  const startedAt = Date.now();
  const result = await createSymptomClassifier({
    provider: (args) => requestOpenAI({ ...args, provider: 'responses', apiKey: 'fake-key', model: 'fake-model', baseUrl: 'https://provider.mock/v1', timeoutMs: 400, logger: {}, fetchImpl: async (_url, { signal }) => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 503, headers: { get: () => null }, json: async () => ({ error: { message: 'temporary unavailable' } }) };
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }));
    } }), logger: {}
  })('Tôi bị ngứa da và nổi mẩn đỏ ở cánh tay.', specialties);
  const elapsedMs = Date.now() - startedAt;
  assert.equal(calls, 2);
  assert.equal(result.recommendation_source, 'RULE_BASED');
  assert.ok(elapsedMs < 550, `elapsed ${elapsedMs}ms should stay within the 400ms request budget plus scheduling tolerance`);
});

test('default 12 giây chủ động hủy provider và chuyển sang Rule-Based', async () => {
  let aborted = false;
  const startedAt = Date.now();
  const result = await createSymptomClassifier({
    provider: (args) => requestOpenAI({ ...args, provider: 'gemini', apiKey1: 'fake-key', model: 'fake-model', baseUrl: 'https://provider.mock/v1beta', logger: {}, fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        aborted = true;
        reject(Object.assign(new Error('simulated abort'), { name: 'AbortError' }));
      }, { once: true });
    }) }), logger: {}
  })('Tôi bị ngứa da và nổi mẩn đỏ ở cánh tay.', specialties);
  const elapsedMs = Date.now() - startedAt;
  assert.equal(aborted, true);
  assert.equal(result.recommendation_source, 'RULE_BASED');
  assert.ok(elapsedMs >= 11900 && elapsedMs < 13000, `expected approximately 12,000ms; actual ${elapsedMs}ms`);
});

test('public guest API accepts symptom and existing per-IP quota is enforced', async () => {
  const db = { query: async () => [specialties] };
  const controller = createAIController({ db, classify: async () => makeCandidate() });
  const router = createAIRouter(controller);
  const route = router.stack.find((layer) => layer.route?.path === '/classify-symptom')?.route;
  assert.ok(route?.methods?.post);
  assert.equal(route.stack.length, 2, 'public route retains rate limiter and controller, without auth middleware');
  const [limiter, handler] = route.stack.map((layer) => layer.handle);
  let statusCode;
  let payload;
  const response = { set() { return this; }, status(code) { statusCode = code; return this; }, json(body) { payload = body; return this; } };
  for (let index = 0; index < 10; index += 1) {
    statusCode = null;
    payload = null;
    let passed = false;
    const req = { baseUrl: '/api/ai', path: '/classify-symptom', ip: 'test-ai-guest', socket: { remoteAddress: 'test-ai-guest' }, body: { symptoms: 'mô tả triệu chứng' } };
    let completion;
    limiter(req, response, () => { passed = true; completion = handler(req, response, (error) => { throw error; }); });
    if (completion) await completion;
    assert.equal(passed, true);
    assert.equal(statusCode, 200);
    assert.equal(payload.data.specialty_id, 9);
    assert.equal(payload.data.possible_conditions, undefined);
  }
  statusCode = null;
  limiter({ baseUrl: '/api/ai', path: '/classify-symptom', ip: 'test-ai-guest', socket: { remoteAddress: 'test-ai-guest' }, body: {} }, response, () => assert.fail('quota should stop request'));
  assert.equal(statusCode, 429);
});

test('controller rejects guest payload missing symptoms or over limit before DB read', async () => {
  let dbCalled = false;
  const controller = createAIController({ db: { query: async () => { dbCalled = true; return [[]]; } } });
  const run = async (body) => {
    const response = { statusCode: null, body: null, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
    await controller.classifySymptom({ body }, response, (error) => { throw error; });
    return response;
  };
  assert.equal((await run({})).statusCode, 400);
  assert.equal((await run({ symptoms: ' '.repeat(2) })).statusCode, 400);
  assert.equal((await run({ symptoms: 'x'.repeat(2001) })).statusCode, 400);
  assert.equal(dbCalled, false);
});

test('controller accepts the 2,000-character boundary', async () => {
  const controller = createAIController({
    db: { query: async () => [specialties] },
    classify: async (symptom) => { assert.equal(symptom.length, 2000); return makeCandidate(); }
  });
  const response = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await controller.classifySymptom({ body: { symptoms: 'a'.repeat(2000) } }, response, (error) => { throw error; });
  assert.equal(response.statusCode, 200);
});

test('controller returns emergency before database or provider work', async () => {
  let dbCalled = false;
  let providerCalled = false;
  const controller = createAIController({
    db: { query: async () => { dbCalled = true; throw new Error('DB should not be needed'); } },
    classify: async () => { providerCalled = true; throw new Error('provider should not be called'); }
  });
  const response = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await controller.classifySymptom({ body: { symptoms: 'Tôi đang khó thở nặng' } }, response, (error) => { throw error; });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.data.urgency_level, 'EMERGENCY');
  assert.equal(response.body.data.booking_allowed, false);
  assert.equal(dbCalled, false);
  assert.equal(providerCalled, false);
});

test('classification reads only active specialty catalog and never persists/logs symptom text', async () => {
  const symptom = 'triệu chứng riêng để kiểm tra không lưu';
  const queries = [];
  const logged = [];
  const controller = createAIController({
    db: { query: async (sql, params) => { queries.push({ sql, params }); return [specialties]; } },
    classify: createSymptomClassifier({ provider: async () => { throw new Error('offline'); }, logger: { warn: (...args) => logged.push(args) } })
  });
  const response = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await controller.classifySymptom({ body: { symptoms: symptom } }, response, (error) => { throw error; });
  assert.equal(response.statusCode, 200);
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /^SELECT id, name FROM specialties WHERE is_active = TRUE/);
  assert.equal(JSON.stringify(queries).includes(symptom), false);
  assert.equal(JSON.stringify(logged).includes(symptom), false);
  assert.equal(logged[0][0].includes(symptom), false);
});
