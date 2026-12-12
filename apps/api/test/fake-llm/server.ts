/**
 * fake-llm: the deterministic llama-server stand-in of test/fake-llama.ts as a container,
 * for the browser e2e path web -> api -> llm without the 2.1 GB GGUF (CI and local e2e
 * only, never deployed; docker-compose.fake-llm.yml).
 *
 * Same wire format and routes as the unit/e2e fake (b13119: /health public, everything
 * else behind `Authorization: Bearer <LLAMA_API_KEY>`), same refusal as the real llm
 * entrypoint when the key is shorter than 32 characters.
 *
 * The answer is chosen from the request, never at random, so a Playwright test can ask
 * for a case by putting a marker in its free-text question:
 *
 *   (no marker)              answered: title of passage [1], citations [1, 2] (or [1])
 *   fake-llm:unsupported     an answer without citations ("Not supported" in the UI)
 *   fake-llm:abstain         {"answer": "not in the passages", "citations": []}
 *   fake-llm:xss             markup and script in the answer text, cites [1] (XSS-4)
 *   fake-llm:invalid         output that is not JSON (invalid_output)
 *   fake-llm:truncated       finish_reason "length" (truncated)
 *   fake-llm:slow            8 s prompt phase with SSE pings (cancel, queue)
 *   fake-llm:error           an error event mid-stream (generator_unavailable)
 *
 * `error` counts as an llm failure in the api's circuit breaker (3 in a row open it for
 * 30 s, LLM_BREAKER_*): use it at most twice per run, or last.
 *
 * The relevance gate runs in the api before any llm call, so "no confident answer" needs
 * no marker: ask something far from the corpus.
 */
import { DEFAULT_SCRIPT, FakeLlama, type Script } from '../fake-llama';

interface Passage {
  n: number;
  title: string;
}

/** The user message of buildLlamaRequest: "Passages:\n[1] Title: ...\n...\n\nQuestion: ..." */
export function parseUser(body: Record<string, unknown>): {
  question: string;
  passages: Passage[];
} {
  const msgs = Array.isArray(body.messages) ? (body.messages as { content?: unknown }[]) : [];
  const user = msgs.length > 1 && typeof msgs[1].content === 'string' ? msgs[1].content : '';
  const at = user.lastIndexOf('\n\nQuestion: ');
  const question = at >= 0 ? user.slice(at + '\n\nQuestion: '.length) : '';
  const passages = [...user.matchAll(/^\[(\d+)\] Title: (.*)$/gm)].map((m) => ({
    n: Number(m[1]),
    title: m[2],
  }));
  return { question, passages };
}

const json = (answer: string, citations: number[]) => JSON.stringify({ answer, citations });

export function scenario(body: Record<string, unknown>): { name: string; script: Partial<Script> } {
  const { question, passages } = parseUser(body);
  const q = question.toLowerCase();
  const first = passages[0]?.title ?? 'unknown';
  const cites = passages.length >= 2 ? [1, 2] : [1];
  const marker = /fake-llm:([a-z]+)/.exec(q)?.[1] ?? 'answered';
  switch (marker) {
    case 'unsupported':
      return { name: marker, script: { output: json(first, []) } };
    case 'abstain':
      return { name: marker, script: { output: json('not in the passages', []) } };
    case 'xss':
      return {
        name: marker,
        script: {
          output: json('<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>', [1]),
        },
      };
    case 'invalid':
      return { name: marker, script: { output: 'The answer is probably Paris.' } };
    case 'truncated':
      return {
        name: marker,
        script: { output: '{"answer": "a very long', finishReason: 'length' },
      };
    case 'slow':
      return { name: marker, script: { output: json(first, cites), promptMs: 8000, pingMs: 1000 } };
    case 'error':
      return { name: marker, script: { output: json(first, cites), fault: 'error' } };
    default:
      return { name: 'answered', script: { output: json(first, cites) } };
  }
}

async function main(): Promise<void> {
  const key = process.env.LLAMA_API_KEY ?? '';
  if (key.length < 32) {
    console.error('fake-llm: refusing to start: LLAMA_API_KEY must be set (32+ characters)');
    process.exit(64);
  }
  const port = Number(process.env.PORT ?? 8080);
  const llm = new FakeLlama(key, (body) => {
    const s = scenario(body);
    // One structured line per generation; never the question or passage text.
    console.log(JSON.stringify({ event: 'completion', scenario: s.name }));
    return s.script;
  });
  // Visible token-by-token streaming in the browser, still fast: 16 chunks, 40 ms apart.
  llm.script = { ...DEFAULT_SCRIPT, tokens: 16, tokenMs: 40, promptMs: 300, pingMs: 100 };
  await llm.start(port, '0.0.0.0');
  console.log(JSON.stringify({ event: 'listening', port }));
  const stop = () => void llm.stop().then(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (require.main === module) void main();
