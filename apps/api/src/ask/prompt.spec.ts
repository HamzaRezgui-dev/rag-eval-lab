import {
  GENERATION,
  GOLDEN_FIXTURE,
  LIMITS,
  LLAMA_REQUEST_KEYS,
  PROMPT_VERSION,
  SYSTEM_PROMPT,
  answerSchema,
  buildLlamaRequest,
  goldenRendered,
  renderUser,
} from './prompt';

describe('llama request builder (EXP-10)', () => {
  const body = buildLlamaRequest(GOLDEN_FIXTURE.passages, GOLDEN_FIXTURE.question);

  it('has exactly the allowed keys, all constants except messages and schema', () => {
    expect(Object.keys(body).sort()).toEqual([...LLAMA_REQUEST_KEYS].sort());
    expect(body).toMatchObject({
      stream: true,
      temperature: 0,
      seed: GENERATION.seed,
      max_tokens: 128,
      cache_prompt: true,
      return_progress: true,
      sse_ping_interval: 5,
      timings_per_token: false,
    });
  });

  it('snapshot of the full body for the golden fixture', () => {
    expect(JSON.stringify(body, null, 2)).toMatchSnapshot();
  });

  it('puts the static instructions first, then passages, then the question', () => {
    expect(body.messages[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT });
    const user = body.messages[1].content;
    expect(user.indexOf('[1] Title: Alien (film)')).toBeLessThan(user.indexOf('[2] Title:'));
    expect(user.endsWith(`Question: ${GOLDEN_FIXTURE.question}`)).toBe(true);
  });

  it('never contains anything from a request beyond the three variable parts', () => {
    const json = JSON.stringify(body);
    for (const forbidden of [
      'n_probs',
      'grammar',
      'n_discard',
      'id_slot',
      'logit_bias',
      'samplers',
    ]) {
      expect(json).not.toContain(forbidden);
    }
  });
});

describe('per-request schema (PI-7)', () => {
  it.each([
    [1, 1, 1],
    [3, 3, 3],
    [5, 5, 4],
  ])('n_in_prompt %i -> maximum %i, maxItems %i', (n, max, maxItems) => {
    const s = answerSchema(n);
    expect(s.properties.citations.items).toEqual({ type: 'integer', minimum: 1, maximum: max });
    expect(s.properties.citations.maxItems).toBe(maxItems);
    expect(s.properties.answer.maxLength).toBe(200);
    expect(s.additionalProperties).toBe(false);
  });

  it('k 5 with room for 3 passages gives maximum 3', () => {
    const three = GOLDEN_FIXTURE.passages.concat({ ...GOLDEN_FIXTURE.passages[0], n: 3 });
    const req = buildLlamaRequest(three, 'q');
    expect(req.response_format.json_schema.schema.properties.citations.items.maximum).toBe(3);
  });
});

describe('golden prompt (SC-15)', () => {
  it('renders the Granite 4.0 template around our messages', () => {
    const g = goldenRendered();
    expect(g.startsWith('<|start_of_role|>system<|end_of_role|>You answer')).toBe(true);
    expect(g.endsWith('<|start_of_role|>assistant<|end_of_role|>')).toBe(true);
    expect(g).toContain(renderUser(GOLDEN_FIXTURE.passages, GOLDEN_FIXTURE.question));
  });

  it('PROMPT_VERSION is a 16-hex hash pinned here: change it only with the template', () => {
    expect(PROMPT_VERSION).toMatch(/^[0-9a-f]{16}$/);
    expect(PROMPT_VERSION).toMatchSnapshot();
  });

  it('limits add up: prompt + max_tokens = ctx', () => {
    expect(LIMITS.maxPromptTokens + GENERATION.maxTokens).toBe(LIMITS.ctx);
  });
});
