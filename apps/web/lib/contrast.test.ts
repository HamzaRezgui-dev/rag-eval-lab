import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** WCAG 2.x AA contrast for every text/background pair used in app/globals.css. */
const css = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8');
const read = (block: string) =>
  Object.fromEntries(
    [...block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]),
  );
const [lightCss, darkCss = ''] = css.split('@media (prefers-color-scheme: dark)');
const light = read(lightCss);
/** Dark mode overrides some variables and keeps the rest. */
const dark = { ...light, ...read(darkCss) };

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
  ['fg', 'soft'],
  ['muted', 'soft'],
  ['accent', 'soft'],
  ['fg', 'bar-bg'],
  ['on-band', 'band'],
  ['band-soft', 'band'],
  ['on-hi', 'hi'],
  ['on-hi', 'on-band'],
  ['sheet-muted', 'on-band'],
  ['bg', 'fg'],
];

/** Marks that carry meaning need 3:1 (WCAG 1.4.11). */
const MARKS: [string, string][] = [
  ['c-dense', 'bg'],
  ['c-hybrid', 'bg'],
  ['c-fts', 'bg'],
  ['c-dense', 'bar-bg'],
  ['c-hybrid', 'bar-bg'],
  ['c-fts', 'bar-bg'],
  // The lines cross the highlighted cutoff in the Eval lab chart.
  ['c-dense', 'gold-bg'],
  ['c-hybrid', 'gold-bg'],
  ['c-fts', 'gold-bg'],
  ['focus', 'bg'],
  ['hi', 'band'],
  ['band-line', 'band'],
];

describe('color contrast (WCAG AA, 4.5:1 for text)', () => {
  it('reads the palette from globals.css', () => {
    expect(Object.keys(light).length).toBeGreaterThan(25);
    expect(Object.keys(read(darkCss)).length).toBeGreaterThan(15);
  });

  describe.each([
    ['light', light],
    ['dark', dark],
  ])('%s', (_, vars) => {
    const check = (min: number) => (fg: string, bg: string) => {
      expect(vars[fg], fg).toBeDefined();
      expect(vars[bg], bg).toBeDefined();
      expect(contrast(vars[fg], vars[bg])).toBeGreaterThanOrEqual(min);
    };
    it.each(PAIRS)('text --%s on --%s', check(4.5));
    it.each(MARKS)('mark --%s on --%s', check(3));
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
