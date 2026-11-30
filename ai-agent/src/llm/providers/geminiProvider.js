/*
 * Gemini provider: gọi Gemini API (Google AI Studio) qua REST bằng axios.
 * Không dùng SDK @google/genai vì SDK cần Node >= 18, dự án đang chạy Node 16.
 *
 *   POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
 *   header x-goog-api-key: GEMINI_API_KEY
 *
 * - Ép đầu ra đúng JSON schema của tác vụ (responseMimeType + responseJsonSchema). Nếu model/phiên bản API
 *   không nhận responseJsonSchema thì tự chuyển sang responseSchema (dạng OpenAPI rút gọn).
 * - Gói miễn phí giới hạn số request/phút: gặp 429 thì đợi đúng thời gian Google yêu cầu (RetryInfo)
 *   rồi thử lại; quá lâu thì báo lỗi retryable để hàng đợi của AI Agent thử lại sau.
 * - Chuẩn hóa confidence 0-100 -> 0-1 và citations "[KB-101] Tiêu đề" -> "KB-101" (dùng chung với Ollama).
 */

const axios = require('axios')
const { LLMError } = require('../errors')
const { normalize } = require('./ollamaProvider')

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta'
const BLOCKED_FINISH = ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION', 'IMAGE_SAFETY']
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** JSON Schema -> Schema dạng OpenAPI mà responseSchema nhận (bỏ additionalProperties, type viết hoa). */
function toOpenApiSchema (schema) {
  if (!schema || typeof schema !== 'object') return schema
  const out = {}
  if (schema.type) out.type = String(schema.type).toUpperCase()
  if (schema.description) out.description = schema.description
  if (schema.enum) out.enum = schema.enum
  if (schema.properties) {
    out.properties = {}
    for (const [k, v] of Object.entries(schema.properties)) out.properties[k] = toOpenApiSchema(v)
    out.propertyOrdering = Object.keys(schema.properties)
  }
  if (schema.required) out.required = schema.required
  if (schema.items) out.items = toOpenApiSchema(schema.items)
  if (schema.minimum !== undefined) out.minimum = schema.minimum
  if (schema.maximum !== undefined) out.maximum = schema.maximum
  return out
}

/** Thời gian chờ Google yêu cầu khi bị 429 (google.rpc.RetryInfo hoặc header Retry-After), đơn vị ms. */
function retryDelayMs (err) {
  const details = err.response && err.response.data && err.response.data.error && err.response.data.error.details
  const info = (details || []).find(d => String(d['@type'] || '').indexOf('RetryInfo') !== -1)
  if (info && info.retryDelay) {
    const s = parseFloat(String(info.retryDelay))
    if (Number.isFinite(s)) return Math.ceil(s * 1000)
  }
  const header = err.response && err.response.headers && err.response.headers['retry-after']
  if (header && Number.isFinite(Number(header))) return Number(header) * 1000
  return null
}

function apiMessage (err) {
  const e = err.response && err.response.data && err.response.data.error
  return e && e.message ? e.message : err.message
}

class GeminiProvider {
  /**
   * @param {Object} opts
   * @param {String} opts.apiKey          GEMINI_API_KEY
   * @param {String} opts.model           vd gemini-3.1-flash-lite
   * @param {Number} [opts.timeoutMs]
   * @param {Number} [opts.maxOutputTokens]  gồm cả token "suy nghĩ" của model
   * @param {String} [opts.thinkingLevel]    tùy chọn, vd 'minimal' | 'low' (bỏ trống = mặc định của model)
   * @param {Number} [opts.maxRateLimitWaitMs] chờ tối đa bao lâu khi bị 429 trước khi trả lỗi cho hàng đợi
   * @param {Object} [opts.http]           axios instance (test truyền bản giả)
   */
  constructor ({
    apiKey,
    model = 'gemini-3.1-flash-lite',
    timeoutMs = 60000,
    maxOutputTokens = 4096,
    thinkingLevel = '',
    maxRateLimitWaitMs = 30000,
    http,
    sleepFn
  } = {}) {
    if (!apiKey) throw new LLMError('GEMINI_API_KEY chưa đặt trong ai-agent/.env', { kind: 'auth' })
    this.name = 'gemini'
    this.model = model
    this.maxOutputTokens = maxOutputTokens
    this.thinkingLevel = thinkingLevel
    this.maxRateLimitWaitMs = maxRateLimitWaitMs
    this.schemaMode = 'json' // 'json' = responseJsonSchema, 'openapi' = responseSchema
    this.sleep = sleepFn || sleep
    this.http =
      http ||
      axios.create({
        baseURL: API_BASE,
        timeout: timeoutMs,
        headers: { 'x-goog-api-key': apiKey.trim(), 'Content-Type': 'application/json' }
      })
  }

  buildBody ({ system, prompt, schema }) {
    const generationConfig = {
      temperature: 0.1,
      maxOutputTokens: this.maxOutputTokens,
      responseMimeType: 'application/json'
    }
    if (this.schemaMode === 'json') generationConfig.responseJsonSchema = schema
    else generationConfig.responseSchema = toOpenApiSchema(schema)
    if (this.thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel: this.thinkingLevel }

    return {
      systemInstruction: { parts: [{ text: system || '' }] },
      contents: [{ role: 'user', parts: [{ text: prompt || '' }] }],
      generationConfig
    }
  }

  async complete (req, attempt = 1) {
    let res
    try {
      res = await this.http.post(`/models/${encodeURIComponent(this.model)}:generateContent`, this.buildBody(req))
    } catch (err) {
      const status = err.response && err.response.status
      const msg = apiMessage(err)

      // Model/phiên bản API không nhận responseJsonSchema -> chuyển sang responseSchema một lần
      if (status === 400 && this.schemaMode === 'json' && /responseJsonSchema|response_json_schema/i.test(msg)) {
        this.schemaMode = 'openapi'
        return this.complete(req, attempt)
      }
      // thinkingLevel không hợp lệ với model này -> bỏ cấu hình suy nghĩ
      if (status === 400 && this.thinkingLevel && /thinking/i.test(msg)) {
        this.thinkingLevel = ''
        return this.complete(req, attempt)
      }
      if (status === 429) {
        const wait = retryDelayMs(err)
        if (attempt < 3 && wait !== null && wait <= this.maxRateLimitWaitMs) {
          await this.sleep(wait + 500)
          return this.complete(req, attempt + 1)
        }
        throw new LLMError(`gemini rate limit (429): ${msg}`, { retryable: true, kind: 'rate_limit' })
      }
      if (status >= 500 || !status) {
        if (attempt < 2) {
          await this.sleep(2000)
          return this.complete(req, attempt + 1)
        }
        throw new LLMError(`gemini ${status || 'network'}: ${msg}`, { retryable: true, kind: status ? 'server' : 'network' })
      }
      if (status === 401 || status === 403) throw new LLMError(`gemini auth (${status}): ${msg}`, { kind: 'auth' })
      if (status === 404) throw new LLMError(`gemini model "${this.model}" không tồn tại: ${msg}`, { kind: 'bad_request' })
      throw new LLMError(`gemini ${status}: ${msg}`, { kind: 'bad_request' })
    }

    const data = res.data || {}
    if (data.promptFeedback && data.promptFeedback.blockReason) {
      throw new LLMError(`gemini từ chối prompt: ${data.promptFeedback.blockReason}`, { kind: 'refusal' })
    }
    const cand = (data.candidates || [])[0]
    if (!cand) throw new LLMError('gemini không trả về kết quả', { kind: 'invalid_json' })
    if (BLOCKED_FINISH.indexOf(cand.finishReason) !== -1) {
      throw new LLMError(`gemini dừng vì ${cand.finishReason}`, { kind: 'refusal' })
    }
    if (cand.finishReason === 'MAX_TOKENS') {
      throw new LLMError('gemini hết maxOutputTokens trước khi trả lời xong', { kind: 'truncated' })
    }

    const text = ((cand.content && cand.content.parts) || [])
      .filter(p => typeof p.text === 'string' && !p.thought)
      .map(p => p.text)
      .join('')

    let json
    try {
      json = JSON.parse(text)
    } catch (e) {
      if (attempt < 2) return this.complete(req, attempt + 1)
      throw new LLMError('invalid JSON from gemini', { kind: 'invalid_json' })
    }

    const u = data.usageMetadata || {}
    return {
      json: normalize(json),
      usage: {
        input_tokens: u.promptTokenCount || 0,
        output_tokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0)
      },
      model: data.modelVersion || this.model
    }
  }
}

module.exports = { GeminiProvider, toOpenApiSchema, retryDelayMs }
