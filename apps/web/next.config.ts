import type { NextConfig } from 'next';

// Static security headers (CFG-3). The CSP, which needs a per-request nonce, is set in
// proxy.ts. HSTS without includeSubDomains: not every *.hamzabuilds.dev host is HTTPS.
const securityHeaders = [
  { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
];

const nextConfig: NextConfig = {
  output: 'standalone',
  poweredByHeader: false,
  // Built-in gzip can buffer streamed responses (SSE in M4, system-design 4.5).
  compress: false,
  productionBrowserSourceMaps: false,
  images: { unoptimized: true },
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
