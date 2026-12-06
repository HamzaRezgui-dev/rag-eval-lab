import { runLabel } from '@/lib/metrics';
import type { RunSummary } from '@/lib/types';

export const OFFLINE_NOTE =
  'Evaluated offline only: too expensive to serve on this 4-core CPU box (ADR-027). ' +
  'Its numbers come from the offline evaluation runs.';

/** Config name, search mode and live/offline status of a run. */
export function RunName({
  run,
}: {
  run: Pick<RunSummary, 'configName' | 'config' | 'searchMode' | 'liveAvailable'>;
}) {
  const { name, detail } = runLabel(run);
  return (
    <span className="run-name">
      <code>{name}</code> <span className="run-detail">{detail}</span>{' '}
      {run.liveAvailable ? (
        <span className="badge live-badge">live</span>
      ) : (
        <span className="badge offline-badge" data-testid="offline-badge">
          evaluated offline
        </span>
      )}
    </span>
  );
}

export function hostLabel(host: Record<string, unknown>): string | null {
  return typeof host.label === 'string' ? host.label : null;
}
