/* eslint-disable no-unused-expressions */
/* eslint-env mocha */
/* Test GeminiProvider bằng HTTP giả (không gọi Google, không tốn hạn mức). Chạy: npx mocha ai-agent/test */
const { expect } = require('chai')
const { GeminiProvider, toOpenApiSchema } = require('../src/llm/providers/geminiProvider')
const { createProvider } = require('../src/llm/llmClient')
const { load } = require('../src/config')
const { followUpSchema } = require('../src/llm/schemas')

const ok = (text, extra = {}) => ({
  data: {
    candidates: [{ content: { parts: [{ text: 'thinking...', thought: true }, { text }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5 },
    modelVersion: 'gemini-3.1-flash-lite',
    ...extra
  }
})
const httpError = (status, message, details) =>
  Object.assign(new Error('Request failed'), { response: { status, data: { error: { message, details } }, headers: {} } })

function fakeHttp (responses) {
  const calls = []
  return {
    calls,
    post: async (url, body) => {
      calls.push({ url, body })
      const r = responses.shift()
      if (r instanceof Error) throw r
      return r
    }
  }
}

const req = { task: 'follow_up', system: 'phân loại', prompt: 'Em làm được rồi', schema: followUpSchema }

describe('ai-agent / Gemini provider', function () {
  it('gửi system, prompt, schema JSON đúng endpoint; bỏ phần "thought"; chuẩn hóa điểm', async function () {
    const http = fakeHttp([ok('{"label":"resolved","confidence":95}')])
    const p = new GeminiProvider({ apiKey: 'k', model: 'gemini-3.1-flash-lite', http })
    const res = await p.complete(req)
    const call = http.calls[0]
    expect(call.url).to.equal('/models/gemini-3.1-flash-lite:generateContent')
    expect(call.body.systemInstruction.parts[0].text).to.equal('phân loại')
    expect(call.body.contents[0]).to.deep.equal({ role: 'user', parts: [{ text: 'Em làm được rồi' }] })
    expect(call.body.generationConfig).to.include({ responseMimeType: 'application/json', temperature: 0.1 })
    expect(call.body.generationConfig.responseJsonSchema).to.deep.equal(followUpSchema)
    expect(res.json).to.deep.equal({ label: 'resolved', confidence: 0.95 })
    expect(res.usage).to.deep.equal({ input_tokens: 100, output_tokens: 25 })
  })

  it('API không nhận responseJsonSchema -> tự chuyển sang responseSchema (OpenAPI)', async function () {
    const http = fakeHttp([httpError(400, 'Invalid JSON payload received. Unknown name "responseJsonSchema"'), ok('{"label":"other","confidence":0.6}')])
    const p = new GeminiProvider({ apiKey: 'k', http })
    await p.complete(req)
    const cfg = http.calls[1].body.generationConfig
    expect(cfg.responseJsonSchema).to.be.undefined
    expect(cfg.responseSchema.type).to.equal('OBJECT')
    expect(cfg.responseSchema.properties.label).to.include({ type: 'STRING' })
    expect(JSON.stringify(cfg.responseSchema)).to.not.include('additionalProperties')
  })

  it('429 có RetryInfo ngắn -> đợi rồi thử lại; dài quá -> lỗi rate_limit retryable', async function () {
    const waits = []
    const retry = [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '3s' }]
    const http = fakeHttp([httpError(429, 'quota', retry), ok('{"label":"resolved","confidence":1}')])
    const p = new GeminiProvider({ apiKey: 'k', http, sleepFn: async ms => waits.push(ms) })
    await p.complete(req)
    expect(waits).to.deep.equal([3500])

    const longRetry = [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '120s' }]
    const p2 = new GeminiProvider({ apiKey: 'k', http: fakeHttp([httpError(429, 'quota', longRetry)]), sleepFn: async () => {} })
    try {
      await p2.complete(req)
      throw new Error('should fail')
    } catch (e) {
      expect(e).to.include({ kind: 'rate_limit', retryable: true })
    }
  })

  it('bị chặn vì an toàn / hết token / sai khóa / sai tên model -> lỗi rõ ràng', async function () {
    const cases = [
      [ok('', { candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] }), 'refusal'],
      [ok('{"label":"resolved"', { candidates: [{ content: { parts: [{ text: '{' }] }, finishReason: 'MAX_TOKENS' }] }), 'truncated'],
      [httpError(403, 'API key not valid'), 'auth'],
      [httpError(404, 'models/xyz is not found'), 'bad_request']
    ]
    for (const [response, kind] of cases) {
      const p = new GeminiProvider({ apiKey: 'k', http: fakeHttp([response]), sleepFn: async () => {} })
      try {
        await p.complete(req)
        throw new Error('should fail: ' + kind)
      } catch (e) {
        expect(e.kind).to.equal(kind)
      }
    }
  })

  it('thiếu GEMINI_API_KEY -> báo lỗi khi khởi tạo', function () {
    expect(() => new GeminiProvider({ apiKey: '' })).to.throw(/GEMINI_API_KEY/)
  })

  it('chuyển JSON Schema sang OpenAPI: bỏ additionalProperties, giữ enum/required/min-max', function () {
    const out = toOpenApiSchema(followUpSchema)
    expect(out.required).to.deep.equal(['label', 'confidence'])
    expect(out.properties.label.enum).to.include('resolved')
    expect(out.properties.confidence).to.include({ type: 'NUMBER', minimum: 0, maximum: 1 })
  })

  it('bản nháp một dòng được tách mỗi bước một dòng; không đụng "lỗi 809." hay "5.2"', function () {
    const { formatDraft } = require('../src/skills')
    const one = 'Chào anh/chị, lỗi 809. Làm như sau: 1. Kiểm tra mạng. 2. Cài lại VPN client phiên bản 5.2 từ Software Center. Nếu vẫn lỗi, gửi ảnh cho IT.'
    expect(formatDraft(one)).to.equal(
      'Chào anh/chị,\n\nLỗi 809. Làm như sau:\n1. Kiểm tra mạng.\n2. Cài lại VPN client phiên bản 5.2 từ Software Center.\n\nNếu vẫn lỗi, gửi ảnh cho IT.'
    )
    expect(formatDraft('Chào anh/chị,\n1. A\n2. B')).to.equal('Chào anh/chị,\n1. A\n2. B') // đã có xuống dòng: giữ nguyên
    expect(formatDraft('Lỗi 809. Vui lòng gửi ảnh.')).to.equal('Lỗi 809. Vui lòng gửi ảnh.')
  })

  it('config + createProvider: AI_PROVIDER=gemini dùng model mặc định; tên provider sai thì báo lỗi', function () {
    const p = createProvider(load({ AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'k' }))
    expect(p).to.include({ name: 'gemini', model: 'gemini-3.1-flash-lite' })
    expect(() => createProvider(load({ AI_PROVIDER: 'gemni' }))).to.throw(/không hợp lệ/)
  })
})
