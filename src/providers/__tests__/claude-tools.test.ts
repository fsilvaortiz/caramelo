import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as vscode from 'vscode';
import { ClaudeProvider } from '../claude.js';
import type { AgentEvent, Tool } from '../../agent/types.js';

// Minimal SecretStorage stub for the provider constructor.
const secrets = {
  get: vi.fn().mockResolvedValue('test-key'),
  store: vi.fn().mockResolvedValue(undefined),
  delete: vi.fn().mockResolvedValue(undefined),
} as unknown as import('vscode').SecretStorage;

function streamOf(lines: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line));
      controller.close();
    },
  });
}

async function collect(iter: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

const readTool: Tool = {
  name: 'file_read',
  description: 'read a file',
  readOnly: true,
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
  async execute() {
    return { summary: 'ok', content: 'ok' };
  },
};

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('ClaudeProvider.chatWithTools', () => {
  it('yields text deltas and a tool_call assembled from streaming input_json_delta', async () => {
    const transcript = [
      // Text block
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Reading file.' } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
      // Tool-use block — deliberately split the JSON across two deltas to exercise reassembly.
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_123', name: 'file_read', input: {} } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"sr' } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'c/a.ts"}' } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ];
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      body: streamOf(transcript),
    } as unknown as Response);

    const provider = new ClaudeProvider(
      {
        id: 'c',
        name: 'Claude',
        endpoint: 'https://api.anthropic.com',
        model: 'claude-opus-4-7',
        apiKeyId: 'k',
      },
      secrets,
    );
    await provider.authenticate();

    const events = await collect(
      provider.chatWithTools({
        messages: [{ role: 'user', content: 'Read it' }],
        tools: [readTool],
      }),
    );

    const textEvents = events.filter((e): e is Extract<AgentEvent, { kind: 'text' }> => e.kind === 'text');
    const toolCalls = events.filter((e): e is Extract<AgentEvent, { kind: 'tool_call' }> => e.kind === 'tool_call');
    expect(textEvents.map((e) => e.delta).join('')).toBe('Reading file.');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].call).toEqual({
      id: 'toolu_123',
      name: 'file_read',
      arguments: { path: 'src/a.ts' },
    });
  });

  it('emits a done error event when the provider streams an error event', async () => {
    const transcript = [
      `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'too busy' } })}\n\n`,
    ];
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      body: streamOf(transcript),
    } as unknown as Response);

    const provider = new ClaudeProvider(
      { id: 'c', name: 'Claude', endpoint: 'https://api.anthropic.com', model: 'x', apiKeyId: 'k' },
      secrets,
    );
    await provider.authenticate();

    const events = await collect(
      provider.chatWithTools({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      }),
    );
    const last = events.at(-1);
    expect(last?.kind).toBe('done');
    if (last?.kind === 'done') {
      expect(last.reason).toBe('error');
      expect(last.error).toMatch(/too busy/);
    }
  });

  it('passes tools, messages, and system into the request body', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      body: streamOf([
        `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
      ]),
    } as unknown as Response);
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const provider = new ClaudeProvider(
      { id: 'c', name: 'Claude', endpoint: 'https://api.anthropic.com', model: 'x', apiKeyId: 'k' },
      secrets,
    );
    await provider.authenticate();

    await collect(
      provider.chatWithTools({
        system: 'SYSTEM',
        messages: [
          { role: 'user', content: 'u1' },
          {
            role: 'assistant',
            content: 'thinking',
            toolCalls: [{ id: 'c1', name: 'file_read', arguments: { path: 'x' } }],
          },
          {
            role: 'tool',
            toolCallId: 'c1',
            toolName: 'file_read',
            content: 'file contents',
          },
        ],
        tools: [readTool],
      }),
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0];
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.system).toBe('SYSTEM');
    expect(body.tools).toEqual([
      {
        name: 'file_read',
        description: 'read a file',
        input_schema: readTool.inputSchema,
      },
    ]);
    // Messages: user, assistant (with tool_use), user (with tool_result)
    expect(body.messages).toHaveLength(3);
    expect(body.messages[0]).toEqual({ role: 'user', content: 'u1' });
    expect(body.messages[1].role).toBe('assistant');
    expect(body.messages[1].content).toEqual([
      { type: 'text', text: 'thinking' },
      { type: 'tool_use', id: 'c1', name: 'file_read', input: { path: 'x' } },
    ]);
    expect(body.messages[2].role).toBe('user');
    expect(body.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 'c1', content: 'file contents' },
    ]);
  });

  it('merges consecutive role:tool messages into a single user turn', async () => {
    // Anthropic requires tool_result blocks to be grouped after the
    // matching assistant turn; emitting them as separate user messages
    // would trigger a 400. The runtime produces one role:'tool' message
    // per tool call — the provider MUST merge them.
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      body: streamOf([
        `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
      ]),
    } as unknown as Response);
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const provider = new ClaudeProvider(
      { id: 'c', name: 'Claude', endpoint: 'https://api.anthropic.com', model: 'x', apiKeyId: 'k' },
      secrets,
    );
    await provider.authenticate();

    await collect(
      provider.chatWithTools({
        messages: [
          { role: 'user', content: 'u' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              { id: 'c1', name: 'file_read', arguments: { path: 'a' } },
              { id: 'c2', name: 'file_read', arguments: { path: 'b' } },
            ],
          },
          { role: 'tool', toolCallId: 'c1', toolName: 'file_read', content: 'body-a' },
          { role: 'tool', toolCallId: 'c2', toolName: 'file_read', content: 'body-b', isError: true },
        ],
        tools: [readTool],
      }),
    );
    const body = JSON.parse((fetchSpy.mock.calls[0][1] as RequestInit).body as string);
    // Expected shape: user(u) → assistant(tool_use ×2) → user(tool_result ×2)
    expect(body.messages).toHaveLength(3);
    expect(body.messages[2].role).toBe('user');
    expect(body.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 'c1', content: 'body-a' },
      { type: 'tool_result', tool_use_id: 'c2', content: 'body-b', is_error: true },
    ]);
  });

  it('dispatches 401 as AuthError with provider-name prefix', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      text: async () => 'invalid key',
    } as unknown as Response);

    const provider = new ClaudeProvider(
      { id: 'c', name: 'Claude', endpoint: 'https://api.anthropic.com', model: 'x', apiKeyId: 'k' },
      secrets,
    );
    await provider.authenticate();
    await expect(
      collect(
        provider.chatWithTools({ messages: [{ role: 'user', content: 'hi' }], tools: [readTool] }),
      ),
    ).rejects.toThrow(/401 Unauthorized/);
  });

  it('dispatches 500 as ProviderError', async () => {
    vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: (k: string) => (k === 'caramelo.retry.maxRetries' ? 0 : undefined) } as never);
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: async () => 'overloaded',
    } as unknown as Response);

    const provider = new ClaudeProvider(
      { id: 'c', name: 'Claude', endpoint: 'https://api.anthropic.com', model: 'x', apiKeyId: 'k' },
      secrets,
    );
    await provider.authenticate();
    await expect(
      collect(
        provider.chatWithTools({ messages: [{ role: 'user', content: 'hi' }], tools: [readTool] }),
      ),
    ).rejects.toThrow(/500 Internal Server Error/);
  });

  it('retries a transient 503 before any content and then streams normally', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0); // no backoff wait
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503, statusText: 'Service Unavailable' }))
      .mockResolvedValueOnce({ ok: true, body: streamOf([`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`]) } as unknown as Response);
    const provider = new ClaudeProvider(
      { id: 'c', name: 'Claude', endpoint: 'https://api.anthropic.com', model: 'x', apiKeyId: 'k' },
      secrets,
    );
    await provider.authenticate();
    const events = await collect(provider.chatWithTools({ messages: [{ role: 'user', content: 'hi' }], tools: [readTool] }));
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(events.some((e) => e.kind === 'done' && e.reason === 'error')).toBe(false);
  });

  it('reports attempts and a next step when retries run out', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: (k: string) => (k === 'caramelo.retry.maxRetries' ? 2 : undefined) } as never);
    globalThis.fetch = vi.fn().mockImplementation(async () => new Response('slow down', { status: 429, statusText: 'Too Many Requests' }));
    const provider = new ClaudeProvider(
      { id: 'c', name: 'Claude', endpoint: 'https://api.anthropic.com', model: 'x', apiKeyId: 'k' },
      secrets,
    );
    await provider.authenticate();
    await expect(collect(provider.chatWithTools({ messages: [{ role: 'user', content: 'hi' }], tools: [readTool] })))
      .rejects.toThrow(/429 Too Many Requests \(after 3 attempts\).*switch to another provider/);
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
  });

  it('handles two concurrent tool_use blocks in a single turn', async () => {
    // Claude streams two tool_use blocks interleaved by index (not always
    // 0 then 1 serially). We reassemble by index.
    const transcript = [
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call-0', name: 'file_read', input: {} } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call-1', name: 'file_read', input: {} } })}\n\n`,
      // Interleaved deltas for both blocks.
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"a"}' } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"b"}' } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ];
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      body: streamOf(transcript),
    } as unknown as Response);

    const provider = new ClaudeProvider(
      { id: 'c', name: 'Claude', endpoint: 'https://api.anthropic.com', model: 'x', apiKeyId: 'k' },
      secrets,
    );
    await provider.authenticate();
    const events = await collect(
      provider.chatWithTools({ messages: [{ role: 'user', content: 'dual' }], tools: [readTool] }),
    );
    const toolCalls = events.filter((e): e is Extract<AgentEvent, { kind: 'tool_call' }> => e.kind === 'tool_call');
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0].call.arguments).toEqual({ path: 'a' });
    expect(toolCalls[1].call.arguments).toEqual({ path: 'b' });
  });

  it('emits done:error on malformed tool input JSON instead of silently using {}', async () => {
    // list_dir has no required fields; a silent `{}` would happily list
    // the workspace root. Regression guard for CR5.
    const transcript = [
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_x', name: 'list_dir', input: {} } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"src' } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ];
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      body: streamOf(transcript),
    } as unknown as Response);

    const provider = new ClaudeProvider(
      { id: 'c', name: 'Claude', endpoint: 'https://api.anthropic.com', model: 'x', apiKeyId: 'k' },
      secrets,
    );
    await provider.authenticate();
    const events = await collect(
      provider.chatWithTools({ messages: [{ role: 'user', content: 'x' }], tools: [readTool] }),
    );
    const done = events.find((e) => e.kind === 'done');
    expect(done?.kind).toBe('done');
    if (done?.kind === 'done') {
      expect(done.reason).toBe('error');
      expect(done.error).toMatch(/malformed input JSON/);
    }
    // And crucially: no tool_call event was emitted.
    expect(events.some((e) => e.kind === 'tool_call')).toBe(false);
  });

  it('does not abort an in-flight request when a second chatWithTools call starts (parallel [P] tasks)', async () => {
    // First call: never finishes (stream stays open).
    const firstStream = new ReadableStream<Uint8Array>({ start() { /* never enqueue */ } });
    const secondStream = streamOf([
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ]);
    let firstSignal: AbortSignal | undefined;
    globalThis.fetch = vi.fn().mockImplementation((_url, init) => {
      if (firstSignal === undefined) {
        firstSignal = (init as RequestInit).signal as AbortSignal;
        return Promise.resolve({ ok: true, body: firstStream } as unknown as Response);
      }
      return Promise.resolve({ ok: true, body: secondStream } as unknown as Response);
    });

    const provider = new ClaudeProvider(
      { id: 'c', name: 'Claude', endpoint: 'https://api.anthropic.com', model: 'x', apiKeyId: 'k' },
      secrets,
    );
    await provider.authenticate();

    // Kick off the first call but do NOT await it — we just need it to
    // register as in-flight.
    void collect(
      provider.chatWithTools({ messages: [{ role: 'user', content: '1' }], tools: [readTool] }),
    ).catch(() => { /* expected abort */ });
    // Let the fetch fire.
    await new Promise((r) => setImmediate(r));

    // Second call runs concurrently and must leave the first one alone.
    await collect(
      provider.chatWithTools({ messages: [{ role: 'user', content: '2' }], tools: [readTool] }),
    );
    expect(firstSignal?.aborted).toBe(false);

    // dispose() still cancels everything that is in flight.
    provider.dispose();
    expect(firstSignal?.aborted).toBe(true);
  });

  it('aborts only the request whose caller signal fires', async () => {
    const signals: AbortSignal[] = [];
    globalThis.fetch = vi.fn().mockImplementation((_url, init) => {
      signals.push((init as RequestInit).signal as AbortSignal);
      return Promise.resolve({
        ok: true,
        body: new ReadableStream<Uint8Array>({ start() { /* stays open */ } }),
      } as unknown as Response);
    });

    const provider = new ClaudeProvider(
      { id: 'c', name: 'Claude', endpoint: 'https://api.anthropic.com', model: 'x', apiKeyId: 'k' },
      secrets,
    );
    await provider.authenticate();

    const a = new AbortController();
    const b = new AbortController();
    void collect(provider.chatWithTools({ messages: [{ role: 'user', content: 'a' }], tools: [readTool], signal: a.signal })).catch(() => {});
    void collect(provider.chatWithTools({ messages: [{ role: 'user', content: 'b' }], tools: [readTool], signal: b.signal })).catch(() => {});
    await new Promise((r) => setImmediate(r));

    a.abort();
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    provider.dispose();
  });
});
