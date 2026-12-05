import { UNKNOWN_CLIENT, clientKey } from './client-ip';
import { requestClientKey } from './client-ip.guard';

describe('clientKey (DOS-1)', () => {
  it('keys IPv4 by address', () => {
    expect(clientKey('198.51.100.7')).toBe('198.51.100.7');
  });

  it('keys IPv6 by /64', () => {
    expect(clientKey('2001:db8:1:2:aaaa::1')).toBe('2001:0db8:0001:0002::/64');
    expect(clientKey('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe('2001:0db8:0001:0002::/64');
    expect(clientKey('::1')).toBe('0000:0000:0000:0000::/64');
  });

  it('treats IPv4-mapped IPv6 as IPv4', () => {
    expect(clientKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
  });

  it.each([undefined, '', 'not-an-ip', '1.2.3.4, 5.6.7.8', '999.1.1.1', 'x'.repeat(100)])(
    'maps missing or invalid values (%p) to the shared unknown bucket',
    (v) => {
      expect(clientKey(v)).toBe(UNKNOWN_CLIENT);
    },
  );

  it('uses the first value when a header is repeated', () => {
    expect(clientKey(['198.51.100.7', '203.0.113.9'])).toBe('198.51.100.7');
  });
});

describe('requestClientKey', () => {
  it('ignores X-Forwarded-For and X-Real-Ip entirely', () => {
    const key = requestClientKey({
      headers: {
        'x-client-ip': '198.51.100.7',
        'x-forwarded-for': '203.0.113.9, 10.0.0.1',
        'x-real-ip': '203.0.113.10',
      },
    });
    expect(key).toBe('198.51.100.7');
  });

  it('does not fall back to X-Forwarded-For when X-Client-IP is missing', () => {
    expect(requestClientKey({ headers: { 'x-forwarded-for': '203.0.113.9' } })).toBe(
      UNKNOWN_CLIENT,
    );
  });
});
