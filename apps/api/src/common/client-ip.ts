import { isIP } from 'node:net';

export const UNKNOWN_CLIENT = 'unknown';
export const CLIENT_IP_HEADER = 'x-client-ip';

function expandIpv6(addr: string): string[] | null {
  const [head, tail] = addr.split('::');
  if (addr.split('::').length > 2) return null;
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const missing = tail === undefined ? 0 : 8 - h.length - t.length;
  const groups = [...h, ...Array<string>(missing).fill('0'), ...t];
  return groups.length === 8 ? groups.map((g) => g.toLowerCase().padStart(4, '0')) : null;
}

/**
 * Rate-limit key for a request (threat model DOS-1).
 *
 * Only the X-Client-IP header is used. `web` always overwrites it with the rightmost
 * X-Forwarded-For entry (the peer Traefik saw); X-Forwarded-For itself is ignored here.
 * IPv4 keys by address, IPv6 by /64, IPv4-mapped IPv6 as IPv4. Anything missing or
 * unparseable shares one strict "unknown" bucket.
 */
export function clientKey(header: string | string[] | undefined): string {
  const raw = (Array.isArray(header) ? header[0] : header)?.trim();
  if (!raw || raw.length > 64) return UNKNOWN_CLIENT;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(raw);
  const value = mapped ? mapped[1] : raw;
  const family = isIP(value);
  if (family === 4) return value;
  if (family === 6) {
    const groups = expandIpv6(value.split('%')[0]);
    return groups ? `${groups.slice(0, 4).join(':')}::/64` : UNKNOWN_CLIENT;
  }
  return UNKNOWN_CLIENT;
}
