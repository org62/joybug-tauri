type ActivityState = 'queued' | 'running' | 'stopping';

export interface ActivitySnapshot {
  session_id: string;
  run_id: number;
  revision: number;
  jobs: { kind: string; oldest_id: number; count: number; age_ms: number; state: ActivityState }[];
}

export interface ActivitySample {
  kind: string;
  count: number;
  /** Local monotonic timestamp reconstructed from the backend's oldest worker age. */
  startedAt: number;
  state?: ActivityState;
}

export interface RunSample {
  sessionId: string;
  runId: number;
  revision: number;
  jobs: (ActivitySample & { oldestId: number })[];
}

export function sampleSessionActivity(previous: RunSample | null, snapshot: ActivitySnapshot, receivedAt: number): RunSample {
  const { session_id: sessionId, run_id: runId, revision } = snapshot;
  const sameRun = previous?.sessionId === sessionId && previous.runId === runId;
  if (sameRun && revision <= previous.revision) return previous;
  const jobs = snapshot.jobs.map(({ kind, oldest_id: oldestId, count, age_ms, state }) => {
    const oldJob = sameRun ? previous.jobs.find(job => job.oldestId === oldestId) : undefined;
    // Transit delay can only make the estimated start too late. A newer
    // revision may improve the estimate, but cannot rewind the same worker.
    const estimate = receivedAt - age_ms;
    return { kind, oldestId, count, state, startedAt: oldJob ? Math.min(estimate, oldJob.startedAt) : estimate };
  });
  return { sessionId, runId, revision, jobs };
}
