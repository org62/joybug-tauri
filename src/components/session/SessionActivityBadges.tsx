import { useEffect, useReducer } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Square } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { DebugSession } from '@/contexts/SessionContext';
import type { SymbolActivity } from '@/hooks/useDebugSession';
import { useSessionActivity } from '@/hooks/useSessionActivity';
import type { ActivitySample } from '@/lib/sessionActivity';
import { isPausedSession, reportSessionError } from '@/lib/sessionHelpers';

const REVEAL_MS = 300;
const LABELS: Readonly<Record<string, string | undefined>> = {
  symbols: 'Loading symbols', line_tables: 'Loading line tables',
  emulation: 'Emulating', image_patches: 'Scanning image patches',
  memory_search: 'Searching memory', value_scan: 'Scanning values',
  pointer_scan: 'Scanning pointers', string_scan: 'Scanning strings',
  decompile: 'Decompiling', function_graph: 'Building function graph',
  dump: 'Writing dump', coverage_setup: 'Preparing coverage',
  coverage_removal: 'Removing coverage', module_image: 'Preparing module image',
  source_index: 'Indexing source', source_verify: 'Verifying source',
  saved_patches: 'Applying saved patches', module_breakpoints: 'Resolving module breakpoints',
};

function jobLabel({ kind, state }: ActivitySample) {
  if (kind === 'emulation') {
    if (state === 'queued') return 'Emulation queued';
    if (state === 'stopping') return 'Stopping emulation';
  }
  return LABELS[kind];
}

/** One wakeup for the whole header: the next reveal, or the oldest visible
 * job's next elapsed second. No clock runs in an empty or hidden view. */
function useBadgeWakeup(deadline: number) {
  const [wakeups, tick] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(tick, Math.max(0, Math.ceil(deadline - performance.now())));
    };
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [deadline, wakeups]);
}

export function SessionActivityBadges({ session, symbolActivity }: {
  session: DebugSession;
  symbolActivity: readonly SymbolActivity[];
}) {
  const jobs = useSessionActivity(session.id, session.run_id);
  const now = performance.now();
  let deadline = Infinity;
  let oldestVisible = Infinity;
  const badges = [];
  const samples: readonly ActivitySample[] = [...symbolActivity, ...jobs];
  for (const job of samples) {
    const label = jobLabel(job);
    if (!label) continue;
    const age = now - job.startedAt;
    if (age < REVEAL_MS) {
      deadline = Math.min(deadline, job.startedAt + REVEAL_MS);
      continue;
    }
    oldestVisible = Math.min(oldestVisible, job.startedAt);
    const seconds = Math.floor(age / 1000);
    badges.push(
      <Badge key={job.kind} variant="outline" size="xs" data-activity-kind={job.kind}>
        {label}{job.count > 1 ? ` (${job.count})` : ''}
        <time data-activity-elapsed dateTime={`PT${seconds}S`} className="tabular-nums" title="Elapsed time">
          {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
        </time>
        {job.kind === 'emulation' && (
          <Button type="button" size="icon-xs" variant="ghost" className="focus-visible:ring-inset"
            aria-label="Stop emulation" title="Stop emulation at this pause"
            disabled={job.state === 'stopping' || !isPausedSession(session.status) || session.emulation_stopped}
            onClick={() => void invoke('stop_emulation', {
              sessionId: session.id, runId: session.run_id, pauseId: session.pause_id,
            }).catch(error => reportSessionError('stop emulation', error, session.id))}>
            <Square aria-hidden="true" />
          </Button>
        )}
      </Badge>,
    );
  }
  if (Number.isFinite(oldestVisible)) {
    deadline = Math.min(deadline, oldestVisible + (Math.floor((now - oldestVisible) / 1000) + 1) * 1000);
  }
  useBadgeWakeup(deadline);
  return <>{badges}</>;
}
