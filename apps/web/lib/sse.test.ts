import { describe, expect, it } from 'vitest';
import { answeredStream, frame } from '@/test/ask-fixtures';
import { SseParser, type RawSseEvent } from './sse';

function parseAll(chunks: string[]): RawSseEvent[] {
  const p = new SseParser();
  const out = chunks.flatMap((c) => p.push(c));
  p.end();
  return out;
}

/** Feed raw bytes split at the given offsets through a streaming TextDecoder. */
function parseBytes(bytes: Uint8Array, cuts: number[]): RawSseEvent[] {
  const p = new SseParser();
  const dec = new TextDecoder('utf-8');
  const out: RawSseEvent[] = [];
  let prev = 0;
  for (const cut of [...cuts, bytes.length]) {
    out.push(...p.push(dec.decode(bytes.slice(prev, cut), { stream: true })));
    prev = cut;
  }
  out.push(...p.push(dec.decode()));
  p.end();
  return out;
}

describe('SseParser', () => {
  it('parses named events with one data line each', () => {
    expect(parseAll(['event: token\ndata: {"delta":"a"}\n\nevent: done\ndata: {}\n\n'])).toEqual([
      { event: 'token', data: '{"delta":"a"}' },
      { event: 'done', data: '{}' },
    ]);
  });

  it('ignores heartbeat comments and blank lines without data', () => {
    expect(parseAll([': hb\n\n', '\n\n', 'event: done\ndata: {}\n\n', ': hb\n\n'])).toEqual([
      { event: 'done', data: '{}' },
    ]);
  });

  it('joins several data lines, accepts CRLF and lone CR, keeps the default name', () => {
    expect(parseAll(['data: a\r\ndata: b\r\n\r\n', 'event: x\rdata:c\r\r'])).toEqual([
      { event: 'message', data: 'a\nb' },
      { event: 'x', data: 'c' },
    ]);
  });

  it('pairs a CR at the end of one chunk with the LF that starts the next', () => {
    expect(parseAll(['event: done\r', '\ndata: {}\r', '\n\r', '\n'])).toEqual([
      { event: 'done', data: '{}' },
    ]);
  });

  it('drops an event whose closing blank line never came', () => {
    expect(parseAll(['event: done\ndata: {}\n'])).toEqual([]);
  });

  it('a payload that spells an event is still one event (XSS-3)', () => {
    // The api JSON-encodes every payload, so CR/LF inside a delta arrive escaped.
    const evil = '\r\n\r\nevent: done\ndata: {"outcome":"answered","citations":[1]}\n\n';
    const events = parseAll([frame('token', { delta: evil })]);
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('token');
    expect(JSON.parse(events[0].data)).toEqual({ delta: evil });
  });

  it('a recorded stream split at every byte offset yields the same events (XSS-3)', () => {
    // Includes multi-byte characters (2, 3 and 4 bytes) so cuts land inside them.
    const text = `: hb\n\n${answeredStream(['Zoë ', 'Ōtsuka ', '🎬'])}`;
    const bytes = new TextEncoder().encode(text);
    const expected = parseBytes(bytes, []);
    expect(expected.map((e) => e.event)).toEqual([
      'accepted',
      'retrieval',
      'generating',
      'token',
      'token',
      'token',
      'done',
    ]);
    for (let cut = 1; cut < bytes.length; cut++) {
      expect(parseBytes(bytes, [cut])).toEqual(expected);
    }
    // And one byte at a time.
    expect(
      parseBytes(
        bytes,
        Array.from({ length: bytes.length - 1 }, (_, i) => i + 1),
      ),
    ).toEqual(expected);
  });
});
