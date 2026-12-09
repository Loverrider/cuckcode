// Empirical probe: does the running llama-server honor a PER-REQUEST reasoning budget?
//
//   node scripts/probe-reasoning-budget.mjs [baseUrl]      (default http://127.0.0.1:8080)
//
// Run it while the server is idle (with -np 1 it would queue behind / evict the prompt cache of an active session).
// It compares the reasoning length of a request without budget against requests carrying `reasoning_budget_tokens`,
// `thinking_budget_tokens` or both (32 tokens). If none is honored, the CLI `--reasoning-budget` (start-server.ps1
// -ReasoningBudget) is overriding the per-request value: start the server with the default -ReasoningBudget -1.
const base = (process.argv[2] ?? 'http://127.0.0.1:8080').replace(/\/+$/, '');
if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(base)) {
  console.error('Only loopback servers are probed.');
  process.exit(2);
}
const BUDGET = 32;
const MESSAGE = 'PROBE-STOP: budget reached.';
const prompt = 'Think step by step and verify carefully which numbers below 60 are prime, then list them.';

async function probe(label, extra) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: prompt }],
      stream: false,
      temperature: 0.6,
      top_p: 0.95,
      top_k: 20,
      max_tokens: 400,
      chat_template_kwargs: { enable_thinking: true },
      ...extra,
    }),
  });
  const txt = await res.text();
  if (!res.ok) return { label, error: `HTTP ${res.status} ${txt.slice(0, 160)}` };
  const j = JSON.parse(txt);
  const m = j.choices?.[0]?.message ?? {};
  const reasoning = String(m.reasoning_content ?? '');
  return { label, reasoningChars: reasoning.length, completion: j.usage?.completion_tokens ?? null, message: /PROBE-STOP|thought long enough/i.test(reasoning + (m.content ?? '')) };
}

const rows = [];
rows.push(await probe('no budget', {}));
rows.push(await probe('reasoning_budget_tokens', { reasoning_budget_tokens: BUDGET, reasoning_budget_message: MESSAGE }));
rows.push(await probe('thinking_budget_tokens', { thinking_budget_tokens: BUDGET, reasoning_budget_message: MESSAGE }));
rows.push(await probe('both keys (cuckCoDe)', { reasoning_budget_tokens: BUDGET, thinking_budget_tokens: BUDGET, reasoning_budget_message: MESSAGE }));
console.table(rows);
const baseline = rows[0].reasoningChars ?? 0;
const honored = (r) => r.reasoningChars !== undefined && baseline > 0 && r.reasoningChars < baseline * 0.5;
for (const r of rows.slice(1)) console.log(`${r.label}: ${r.error ? r.error : honored(r) ? 'HONORED' : 'IGNORED (CLI --reasoning-budget overrides it?)'}`);
process.exit(honored(rows[3]) ? 0 : 1);
