import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { reportSessionError } from '@/lib/sessionHelpers';
import { sampleSessionActivity, type ActivitySnapshot, type ActivitySample, type RunSample } from '@/lib/sessionActivity';

const NO_JOBS: readonly ActivitySample[] = [];

export function useSessionActivity(sessionId: string, runId: number): readonly ActivitySample[] {
  const [sample, setSample] = useState<RunSample | null>(null);
  useEffect(() => {
    let active = true;
    setSample(null);
    const accept = (snapshot: ActivitySnapshot) => {
      if (!active || snapshot.session_id !== sessionId || snapshot.run_id !== runId) return;
      const receivedAt = performance.now();
      setSample(previous => sampleSessionActivity(previous, snapshot, receivedAt));
    };
    // A job can start or finish while the initial snapshot is in flight. Subscribe
    // first and feed both paths through the same revision check, even for empty lists.
    const subscription = listen<ActivitySnapshot>('session-activity-changed', ({ payload }) => accept(payload));
    void subscription.then(async () => {
      if (active) accept(await invoke<ActivitySnapshot>('get_session_activity', { sessionId }));
    }).catch(error => { if (active) reportSessionError('read session activity', error, sessionId); });
    return () => {
      active = false;
      void subscription.then(unlisten => unlisten(), () => {});
    };
  }, [sessionId, runId]);
  return sample?.sessionId === sessionId && sample.runId === runId ? sample.jobs : NO_JOBS;
}
