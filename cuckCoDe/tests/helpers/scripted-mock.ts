// Scripted OpenAI-compatible SSE mock on an ephemeral port (never touches 127.0.0.1:8080).
import http from 'node:http';
import type { MockLlama } from './harness';

export interface ScriptedStep {
  text?: string;
  /** Native reasoning_content deltas emitted before the answer. */
  reasoning?: string;
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
  /** finish_reason override (default: tool_calls when calls are present, else stop). */
  finish?: string;
  /** Non-200 HTTP status: the body is `errorBody` and no stream is sent. */
  status?: number;
  errorBody?: string;
}

export type ScriptedRequest = Omit<MockLlama['requests'][number], 'messages'> & {
  messages: Array<{ role: string; content?: string | null; tool_calls?: unknown; reasoning_content?: string }>;
};

export interface ScriptedMock extends MockLlama {
  requests: ScriptedRequest[];
}

export async function startScriptedMock(handler: (req: ScriptedRequest, callIndex: number) => ScriptedStep): Promise<ScriptedMock> {
  const requests: ScriptedRequest[] = [];
  let idx = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'POST' || url.pathname !== '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ScriptedRequest;
    requests.push(body);
    const n = idx++;
    const step = handler(body, n);
    if (step.status && step.status !== 200) {
      res.writeHead(step.status, { 'Content-Type': 'application/json' });
      res.end(step.errorBody ?? JSON.stringify({ error: { message: 'scripted error' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      res.write(`data: ${JSON.stringify({ id: `scripted-${n}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    send({ role: 'assistant', content: '' });
    if (step.reasoning) send({ reasoning_content: step.reasoning });
    if (step.text) send({ content: step.text });
    (step.toolCalls ?? []).forEach((tc, i) =>
      send({ tool_calls: [{ index: i, id: `call_${n}_${i}`, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args) } }] }),
    );
    send({}, step.finish ?? (step.toolCalls?.length ? 'tool_calls' : 'stop'));
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
