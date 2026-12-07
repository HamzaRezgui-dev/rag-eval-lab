import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** WCAG 2.x AA contrast for every text/background pair used in app/globals.css. */
const css = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8');
const vars = Object.fromEntries(
  [...css.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]),
);

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const PAIRS: [string, string][] = [
  ['fg', 'bg'],
  ['fg', 'card'],
  ['muted', 'bg'],
  ['muted', 'card'],
  ['muted', 'badge-bg'],
  ['fg', 'badge-bg'],
  ['accent', 'card'],
  ['accent', 'bg'],
  ['accent', 'badge-bg'],
  ['on-accent', 'accent'],
  ['fg', 'accent-soft'],
  ['muted', 'accent-soft'],
  ['gold', 'gold-bg'],
  ['gold', 'card'],
  ['gold', 'bg'],
  ['muted', 'gold-bg'],
  ['live-fg', 'live-bg'],
  ['live-fg', 'card'],
  ['pos', 'card'],
  ['neg', 'card'],
  ['error-fg', 'error-bg'],
  ['warn-fg', 'warn-bg'],
];

describe('color contrast (WCAG AA, 4.5:1 for text)', () => {
  it('reads the palette from globals.css', () => {
    expect(Object.keys(vars).length).toBeGreaterThan(15);
  });

  it.each(PAIRS)('--%s on --%s', (fg, bg) => {
    expect(vars[fg], fg).toBeDefined();
    expect(vars[bg], bg).toBeDefined();
    expect(contrast(vars[fg], vars[bg])).toBeGreaterThanOrEqual(4.5);
  });
});

describe('scroll regions contain their visually hidden text', () => {
  // .sr-only is position: absolute; inside a table it must be clipped by the nearest
  // scroll region, which therefore has to be positioned (e2e found a 768 px page at 390).
  it('.table-wrap is positioned and scrolls', () => {
    const rule = /\.table-wrap\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/position:\s*relative/);
    expect(rule).toMatch(/overflow-x:\s*auto/);
  });
});
