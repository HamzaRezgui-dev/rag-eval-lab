'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { GROUP_LABEL } from '@/lib/metrics';
import {
  CHART_KS,
  METHODS,
  METHOD_NAME,
  bothFound,
  exactDense,
  fmtShare,
  methodRuns,
  type ChartK,
  type MethodId,
} from '@/lib/methods';
import type { Group, RunSummary } from '@/lib/types';
import { fmtMs } from '../Timings';

const HEIGHT = 330;
const PAD = { left: 46, right: 62, top: 12, bottom: 30 };
const TICKS = [0, 0.25, 0.5, 0.75, 1];
const CONFIG: Record<MethodId, string> = { dense: 'dense', hybrid: 'hybrid', fts: 'fts' };

const yOf = (v: number) => HEIGHT - PAD.bottom - v * (HEIGHT - PAD.bottom - PAD.top);

/** Drawn at its real width, so labels keep their size on a phone. */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Measured before the first paint; the observer then follows window changes.
    const measure = () => {
      if (el.clientWidth > 0) setWidth(Math.max(260, el.clientWidth));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

function Grid({ width }: { width: number }) {
  return TICKS.map((t) => (
    <g key={t}>
      <line className="grid-line" x1={PAD.left} x2={width} y1={yOf(t)} y2={yOf(t)} />
      <text x={PAD.left - 8} y={yOf(t) + 5} textAnchor="end">
        {t * 100}%
      </text>
    </g>
  ));
}

/** Labels at the line ends, pushed apart when two lines end close together. */
function endLabels(values: number[]): { v: number; y: number }[] {
  let last = -Infinity;
  return [...values]
    .sort((a, b) => b - a)
    .map((v) => {
      last = Math.max(yOf(v) + 5, last + 17);
      return { v, y: last };
    });
}

function CutoffChart({ runs, group, k }: { runs: RunSummary[]; group: Group; k: ChartK }) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<ChartK | null>(null);
  const methods = methodRuns(runs);
  const step = (width - PAD.left - PAD.right - 22) / (CHART_KS.length - 1);
  const x = (i: number) => PAD.left + 22 + i * step;
  const lines = METHODS.map((m) => ({
    m,
    points: CHART_KS.map((c, i) => ({ c, x: x(i), v: bothFound(methods[m], group, c) })).filter(
      (p): p is { c: ChartK; x: number; v: number } => p.v !== undefined,
    ),
  })).filter((l) => l.points.length > 0);
  const last = CHART_KS[CHART_KS.length - 1];

  return (
    <div className="plot" ref={ref}>
      {/* The plot is a picture of values the sr-only list and the table below also give. */}
      <svg height={HEIGHT} width={width} aria-hidden="true" onPointerLeave={() => setHover(null)}>
        <Grid width={width} />
        <rect
          className="cutoff"
          x={x(CHART_KS.indexOf(k)) - 22}
          y={4}
          width={44}
          height={HEIGHT - 30}
          rx={12}
        />
        {CHART_KS.map((c, i) => (
          <text key={c} x={x(i)} y={HEIGHT - 5} textAnchor="middle">
            Top {c}
          </text>
        ))}
        {lines.map(({ m, points }) => (
          <g key={m} className={`s-${m}`}>
            <polyline points={points.map((p) => `${p.x},${yOf(p.v)}`).join(' ')} />
            {points.map((p) => (
              <circle key={p.c} cx={p.x} cy={yOf(p.v)} r={6} />
            ))}
          </g>
        ))}
        {endLabels(lines.flatMap((l) => l.points.filter((p) => p.c === last).map((p) => p.v))).map(
          ({ v, y }, i) => (
            <text key={i} className="value" x={x(CHART_KS.length - 1) + 13} y={y}>
              {fmtShare(v)}
            </text>
          ),
        )}
        {CHART_KS.map((c, i) => (
          <rect
            key={c}
            className="hit"
            x={x(i) - step / 2}
            y={0}
            width={step}
            height={HEIGHT}
            onPointerEnter={() => setHover(c)}
          />
        ))}
      </svg>
      {hover !== null && (
        <div
          className="plot-tip"
          aria-hidden="true"
          style={{ left: Math.min(x(CHART_KS.indexOf(hover)) + 14, width - 170) }}
        >
          Top {hover}
          {lines.map(({ m, points }) => (
            <span key={m}>
              <strong>{fmtShare(points.find((p) => p.c === hover)?.v)}</strong> {METHOD_NAME[m]}
            </span>
          ))}
        </div>
      )}
      <ul className="sr-only">
        {lines.map(({ m, points }) => (
          <li key={m}>
            {METHOD_NAME[m]}: {points.map((p) => `top ${p.c} ${fmtShare(p.v)}`).join(', ')}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SpeedChart({ runs, group, k }: { runs: RunSummary[]; group: Group; k: ChartK }) {
  const [ref, width] = useWidth();
  const methods = methodRuns(runs);
  const exact = exactDense(runs);
  const points = [
    ...METHODS.map((m) => ({ key: m as string, m, name: METHOD_NAME[m], run: methods[m] })),
    { key: 'exact', m: 'dense' as MethodId, name: 'Exact', run: exact ?? undefined },
  ].flatMap(({ run, ...rest }) => {
    const v = bothFound(run, group, k);
    const ms = run?.metrics.latency_ms?.p50;
    return v === undefined || typeof ms !== 'number' || ms <= 0 ? [] : [{ ...rest, v, ms }];
  });
  if (points.length === 0) return <p className="hint">These runs have no stored times.</p>;

  // Log scale over whole decades, 1 to 100 ms at least.
  const lo = Math.min(0, Math.floor(Math.log10(Math.min(...points.map((p) => p.ms)))));
  const hi = Math.max(2.4, Math.log10(Math.max(...points.map((p) => p.ms))) + 0.2);
  const x = (ms: number) =>
    PAD.left + 18 + ((Math.log10(ms) - lo) / (hi - lo)) * (width - PAD.left - 36);
  const decades = Array.from({ length: Math.floor(hi) - lo + 1 }, (_, i) => 10 ** (lo + i));

  return (
    <div className="plot" ref={ref}>
      <svg height={HEIGHT} width={width} aria-hidden="true">
        <Grid width={width} />
        {decades.map((d) => (
          <text key={d} x={x(d)} y={HEIGHT - 5} textAnchor="middle">
            {d} ms
          </text>
        ))}
        {points.map((p) => {
          // A label moves under its dot when another dot is right above it.
          const crowded = points.some(
            (o) =>
              o !== p &&
              Math.abs(x(o.ms) - x(p.ms)) < 70 &&
              yOf(p.v) - yOf(o.v) >= 0 &&
              yOf(p.v) - yOf(o.v) < 40 &&
              (o.v > p.v || o.key < p.key),
          );
          return (
            <g key={p.key} className={`s-${p.m}`}>
              <circle
                className={p.key === 'exact' ? 'hollow' : undefined}
                cx={x(p.ms)}
                cy={yOf(p.v)}
                r={9}
              />
              <text
                className="value"
                x={x(p.ms)}
                y={yOf(p.v) + (crowded || yOf(p.v) < 34 ? 26 : -16)}
                textAnchor="middle"
              >
                {p.name}
              </text>
            </g>
          );
        })}
      </svg>
      <ul className="point-list">
        {points.map((p) => (
          <li key={p.key}>
            {p.name}: {fmtShare(p.v)} in {fmtMs(p.ms)}
          </li>
        ))}
      </ul>
    </div>
  );
}

function TypeBars({ runs, k }: { runs: RunSummary[]; k: ChartK }) {
  const methods = methodRuns(runs);
  return (['bridge', 'comparison'] as const).map((g) => {
    const n = METHODS.map((m) => methods[m]?.metrics[g]?.n).find((v) => typeof v === 'number');
    return (
      <div key={g} className="type-bars">
        <h4>
          {GROUP_LABEL[g]}
          {n !== undefined && `, ${n.toLocaleString('en-US')} questions`}
        </h4>
        <ul>
          {METHODS.map((m) => {
            const v = bothFound(methods[m], g, k);
            return (
              v !== undefined && (
                <li key={m}>
                  <span>{METHOD_NAME[m]}</span>
                  <span className="bar">
                    <span className={`fill c-${m}`} style={{ width: `${v * 100}%` }} />
                  </span>
                  <strong>{fmtShare(v)}</strong>
                </li>
              )
            );
          })}
        </ul>
      </div>
    );
  });
}

/** Both-hit charts for the three methods. The runs table below has every stored run. */
export function EvalCharts({ runs, group, k }: { runs: RunSummary[]; group: Group; k: ChartK }) {
  const methods = methodRuns(runs);
  const shown = METHODS.filter((m) => bothFound(methods[m], group, k) !== undefined);
  if (shown.length === 0) return null;
  const who = group === 'overall' ? 'All questions' : `${GROUP_LABEL[group]} questions`;

  return (
    <div data-testid="eval-charts">
      <section aria-labelledby="cutoff-h">
        <h2 id="cutoff-h">Both passages found, by how far you read</h2>
        <p className="hint">{who}: share with both needed passages in the first results.</p>
        <ul className="legend">
          {shown.map((m) => (
            <li key={m}>
              <span className={`dot c-${m}`} aria-hidden="true" />
              {METHOD_NAME[m]} <code>{CONFIG[m]}</code>
            </li>
          ))}
        </ul>
        <CutoffChart runs={runs} group={group} k={k} />
      </section>
      <div className="chart-pair">
        <section aria-labelledby="speed-h">
          <h3 id="speed-h">Quality against speed</h3>
          <p className="hint">
            Higher is better, further left is faster. Median search time in the stored runs, log
            scale, not on this server. A live search by meaning or combined search takes longer: it
            must also turn the question into a vector, which these times leave out.
          </p>
          <SpeedChart runs={runs} group={group} k={k} />
        </section>
        <section aria-labelledby="type-h">
          <h3 id="type-h">By question type, top {k}</h3>
          <p className="hint">
            In bridge questions, one passage leads to the next. Comparison questions set two
            subjects side by side.
          </p>
          <TypeBars runs={runs} k={k} />
        </section>
      </div>
    </div>
  );
}
