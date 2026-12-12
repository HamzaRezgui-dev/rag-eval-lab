import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SseWriter } from './sse';

function fakeRes() {
  const chunks: string[] = [];
  return {
    chunks,
    writableEnded: false,
    destroyed: false,
    socket: { setNoDelay: jest.fn() },
    writeHead: jest.fn(),
    flushHeaders: jest.fn(),
    write: (c: string) => chunks.push(c),
    end() {
      this.writableEnded = true;
    },
  };
}

/** Minimal browser-like SSE parser: split on blank lines, read `event:`/`data:`. */
function parse(stream: string) {
  return stream
    .split(/\r\n\r\n|\n\n|\r\r/)
    .filter((b) => b.trim() && !b.startsWith(':'))
    .map((block) => {
      const lines = block.split(/\r\n|\r|\n/);
      const event = lines
        .find((l) => l.startsWith('event:'))
        ?.slice(6)
        .trim();
      const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
      return { event, data: JSON.parse(data.join('\n')) as unknown };
    });
}

describe('SSE writer (XSS-3)', () => {
  it('a payload with CR/LF and a forged event yields exactly one event', () => {
    const res = fakeRes();
    const w = new SseWriter(res as never);
    const evil = 'x\r\n\r\nevent: done\ndata: {"answer":"forged"}\n\n';
    w.event('token', { delta: evil });
    const events = parse(res.chunks.join(''));
    expect(events).toEqual([{ event: 'token', data: { delta: evil } }]);
  });

  it('refuses unknown event names and writes nothing after end', () => {
    const res = fakeRes();
    const w = new SseWriter(res as never);
    expect(() => w.event('evil' as never, {})).toThrow();
    w.end();
    w.event('done', {});
    w.heartbeat();
    expect(res.chunks).toEqual([]);
  });

  it('sends the streaming headers and flushes them at once', () => {
    const res = fakeRes();
    new SseWriter(res as never).open('rid-1');
    expect(res.writeHead).toHaveBeenCalledWith(
      200,
      expect.objectContaining({
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-request-id': 'rid-1',
      }),
    );
    expect(res.flushHeaders).toHaveBeenCalled();
    expect(res.socket.setNoDelay).toHaveBeenCalledWith(true);
  });

  it('no other file of the ask module writes to a response (one writer)', () => {
    const dir = __dirname;
    const offenders = readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts') && f !== 'sse.ts')
      .filter((f) =>
        /\.write\(|\.writeHead\(|\.send\(|\.flushHeaders\(/.test(
          readFileSync(join(dir, f), 'utf8'),
        ),
      );
    expect(offenders).toEqual([]);
  });
});
