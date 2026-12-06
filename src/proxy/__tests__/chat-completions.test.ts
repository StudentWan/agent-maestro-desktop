import { describe, it, expect, vi } from 'vitest'
import { Hono } from 'hono'
import {
  registerChatCompletionsRoute,
  normalizeChatCompletionsRequest,
} from '../routes/chat-completions'
import type { CopilotClient } from '../../copilot/client'
import { CopilotUpstreamError } from '../../copilot/upstream-error'
import { createRequestLogger } from '../middleware/request-logger'

function makeClient(overrides: Partial<{
  chatCompletion: ReturnType<typeof vi.fn>
  chatCompletionStream: ReturnType<typeof vi.fn>
}>): CopilotClient {
  return {
    chatCompletion: overrides.chatCompletion ?? vi.fn(),
    chatCompletionStream: overrides.chatCompletionStream ?? vi.fn(),
  } as unknown as CopilotClient
}

function postChatCompletions(
  app: Hono,
  body: unknown,
  opts: { stream?: boolean } = {},
) {
  return app.request('/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('normalizeChatCompletionsRequest', () => {
  it('passes messages/tools through and defaults stream to false', () => {
    const out = normalizeChatCompletionsRequest({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'f', parameters: {} } }],
    })
    expect(out.model).toBe('gpt-4o')
    expect(out.stream).toBe(false)
    expect(out.messages).toHaveLength(1)
    expect(out.tools).toHaveLength(1)
  })

  it('folds max_completion_tokens into max_tokens', () => {
    const out = normalizeChatCompletionsRequest({
      model: 'gpt-4o',
      messages: [],
      max_completion_tokens: 512,
    })
    expect(out.max_tokens).toBe(512)
  })

  it('prefers max_tokens over max_completion_tokens', () => {
    const out = normalizeChatCompletionsRequest({
      model: 'gpt-4o',
      messages: [],
      max_tokens: 256,
      max_completion_tokens: 512,
    })
    expect(out.max_tokens).toBe(256)
  })

  it('copies optional numeric/string fields when present', () => {
    const out = normalizeChatCompletionsRequest({
      model: 'gpt-4o',
      messages: [],
      temperature: 0.7,
      top_p: 0.9,
      n: 2,
      stop: ['\n'],
      reasoning_effort: 'low',
    })
    expect(out.temperature).toBe(0.7)
    expect(out.top_p).toBe(0.9)
    expect(out.n).toBe(2)
    expect(out.stop).toEqual(['\n'])
    expect(out.reasoning_effort).toBe('low')
  })
})

describe('chat completions route', () => {
  it('returns 401 when not authenticated', async () => {
    const app = new Hono()
    registerChatCompletionsRoute(app, () => null)

    const res = await postChatCompletions(app, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    })

    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error.type).toBe('authentication_error')
  })

  it('returns 400 for invalid JSON', async () => {
    const app = new Hono()
    registerChatCompletionsRoute(app, () => makeClient({}))

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not-json',
    })

    expect(res.status).toBe(400)
  })

  it('forwards a non-streaming request and returns the OpenAI response verbatim', async () => {
    const chatCompletion = vi.fn().mockResolvedValue({
      id: 'chatcmpl-123',
      object: 'chat.completion',
      created: 1700000000,
      model: 'gpt-4o',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'Hello!' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })

    const app = new Hono()
    registerChatCompletionsRoute(app, () => makeClient({ chatCompletion }))

    const res = await postChatCompletions(app, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    })

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.id).toBe('chatcmpl-123')
    expect(body.choices[0].message.content).toBe('Hello!')
    expect(chatCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gpt-4o', stream: false }),
    )
  })

  it('sets loggedInputTokens/loggedOutputTokens from usage', async () => {
    const logCallback = vi.fn()
    const chatCompletion = vi.fn().mockResolvedValue({
      id: 'chatcmpl-123',
      object: 'chat.completion',
      created: 1700000000,
      model: 'gpt-4o',
      choices: [{ index: 0, message: { role: 'assistant', content: 'x' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
    })

    const app = new Hono()
    app.use('*', createRequestLogger(logCallback))
    registerChatCompletionsRoute(app, () => makeClient({ chatCompletion }))

    const res = await postChatCompletions(app, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(res.status).toBe(200)

    const entry = logCallback.mock.calls[0][0]
    expect(entry.inputTokens).toBe(12)
    expect(entry.outputTokens).toBe(3)
  })

  it('returns 400 with a hint when the model is Responses-only upstream', async () => {
    const chatCompletion = vi.fn().mockRejectedValue(
      new CopilotUpstreamError(
        'Copilot API error (400)',
        400,
        '{"error":{"message":"model gpt-5.6-sol is not accessible via the /chat/completions endpoint","code":"unsupported_api_for_model"}}',
      ),
    )

    const app = new Hono()
    registerChatCompletionsRoute(app, () => makeClient({ chatCompletion }))

    const res = await postChatCompletions(app, {
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: 'hi' }],
    })

    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('unsupported_api_for_model')
    expect(body.error.message).toContain('/responses')
  })

  it('returns 502 for other upstream errors', async () => {
    const chatCompletion = vi.fn().mockRejectedValue(new Error('Network down'))

    const app = new Hono()
    registerChatCompletionsRoute(app, () => makeClient({ chatCompletion }))

    const res = await postChatCompletions(app, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    })

    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.error.type).toBe('api_error')
    expect(body.error.message).toContain('Network down')
  })

  it('returns 502 when a streaming request has no body', async () => {
    const chatCompletionStream = vi.fn().mockResolvedValue({ body: null })

    const app = new Hono()
    registerChatCompletionsRoute(app, () => makeClient({ chatCompletionStream }))

    const res = await postChatCompletions(app, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    })

    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.error.message).toContain('No response body')
  })

  it('streams the upstream SSE body through unchanged', async () => {
    const encoder = new TextEncoder()
    const upstreamBody = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'))
        controller.close()
      },
    })
    const chatCompletionStream = vi.fn().mockResolvedValue({ body: upstreamBody })

    const app = new Hono()
    registerChatCompletionsRoute(app, () => makeClient({ chatCompletionStream }))

    const res = await postChatCompletions(app, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const text = await res.text()
    expect(text).toContain('data: {"choices"')
    expect(chatCompletionStream).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gpt-4o', stream: true }),
    )
  })
})
