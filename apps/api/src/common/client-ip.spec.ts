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

describe('clientKey edge cases (added by the M1 test pass)', () => {
  it('puts every address of one /64 in the same bucket and the next /64 in another', () => {
    const a = clientKey('2001:db8:1:2::1');
    expect(clientKey('2001:db8:1:2:dead:beef:0:1')).toBe(a);
    expect(clientKey('2001:0db8:0001:0002:0000:0000:0000:0001')).toBe(a);
    expect(clientKey('2001:DB8:1:2::FFFF')).toBe(a);
    expect(clientKey('2001:db8:1:3::1')).not.toBe(a);
    expect(clientKey('2001:db8:2:2::1')).not.toBe(a);
  });

  it('handles "::" at the start, in the middle and at the end', () => {
    expect(clientKey('::')).toBe('0000:0000:0000:0000::/64');
    expect(clientKey('2001:db8::')).toBe('2001:0db8:0000:0000::/64');
    expect(clientKey('fe80::1:2:3:4')).toBe('fe80:0000:0000:0000::/64');
  });

  it('drops an IPv6 zone id', () => {
    expect(clientKey('fe80::1%eth0')).toBe('fe80:0000:0000:0000::/64');
  });

  it('keys IPv4 addresses one by one (no /24 grouping) and trims whitespace', () => {
    expect(clientKey('198.51.100.7')).not.toBe(clientKey('198.51.100.8'));
    expect(clientKey('  198.51.100.7 ')).toBe('198.51.100.7');
    expect(clientKey('::FFFF:198.51.100.7')).toBe('198.51.100.7');
  });

  it.each([
    '2001:db8:::1',
    '2001:db8::1::2',
    '1:2:3:4:5:6:7:8:9',
    '[2001:db8::1]',
    '198.51.100.7:443',
    '01.2.3.4',
    '1.2.3',
    '1.2.3.4\u0000',
  ])('maps malformed value %p to the unknown bucket', (v) => {
    expect(clientKey(v)).toBe(UNKNOWN_CLIENT);
  });

  it('applies the 64-char cap after trimming surrounding whitespace', () => {
    expect(clientKey(`${' '.repeat(80)}198.51.100.7\t`)).toBe('198.51.100.7');
    // 65 chars of a syntactically plausible IPv6 with a zone id
    expect(clientKey(`fe80::1%${'e'.repeat(57)}`)).toBe(UNKNOWN_CLIENT);
    expect(clientKey(`fe80::1%${'e'.repeat(56)}`)).toBe('fe80:0000:0000:0000::/64');
  });
});
