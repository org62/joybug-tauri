import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useSnapshotOnPause } from '@/hooks/useSnapshotOnPause';
import { useScanRun } from '@/hooks/useScanRun';
import { formatTauriError } from '@/lib/sessionHelpers';

/** One contiguous run of in-memory code differing from the on-disk image. */
export interface ImagePatch {
  address: string;            // first changed byte (restore)
  instruction_address: string | null; // first covering live instruction (navigation)
  module: string;             // module short name (e.g. "ntdll.dll")
  rva: string;                // hex string "0x..."
  symbol: string | null;      // "module!name+0xoff"
  original_bytes: string;     // space-separated hex
  current_bytes: string;      // space-separated hex
  original_disasm: string;
  current_disasm: string;
  tracked: boolean;           // overlaps a tracked user patch
}

interface ImagePatchesPayload {
  session_id: string;
  run_id: number;
  patches: ImagePatch[];
  capped: boolean;
}

interface ImagePatchScanFailed {
  session_id: string;
  run_id: number;
  error: string;
}

/**
 * Backing state for the Image Patches window. Scans on demand (and re-scans
 * when the session pauses or the patch set changes) — the hook lives in the
 * view's context wrapper so no scanning happens while the tab is closed.
 *
 * A scan reads every module's code out of the target, so the backend runs it
 * as a background job, off the session thread, and keeps only the latest
 * request: asking again while one runs cancels it and starts over. Asking is
 * therefore cheap, but still not free — hence the `changed` gate below.
 *
 * `canScan` is "a process is reachable", not "paused": the backend runs the
 * scan over the out-of-band connection when the session isn't paused, so a
 * running target — or a non-invasive `Open` one that was never attached — scans
 * just the same.
 */
export function useImagePatches(sessionId: string | undefined, runId: number | undefined, canScan: boolean, isPaused: boolean, managed: boolean) {
  const run = useScanRun(sessionId, runId, canScan);
  const [patches, setPatches] = useState<ImagePatch[]>([]);
  const [capped, setCapped] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanned, setScanned] = useState(false);
  const [scanError, setScanError] = useState<string>();

  const clear = useCallback(() => {
    setPatches([]);
    setCapped(false);
    setScanning(false);
    setScanError(undefined);
    setScanned(false);
  }, []);
  useLayoutEffect(clear, [clear, sessionId, runId]);
  // Keep a desktop snapshot readable after Stop, never across Restart.
  useLayoutEffect(() => {
    if (!canScan) {
      if (managed) clear();
      else setScanning(false);
    }
  }, [clear, canScan, managed]);

  // Resolves once this hook's event listeners are attached. The result comes
  // back as an event, so a scan requested before then is emitted into the void
  // and the view sits on "Scanning..." forever. That's reachable now that the
  // first scan fires on mount: with the module images already cached from an
  // earlier scan, the backend can answer in well under the listener's own IPC
  // round-trip.
  const listenersReady = useRef<Promise<unknown> | null>(null);

  const failed = useCallback((error: string) => {
    setScanning(false);
    if (!managed) return;
    setPatches([]);
    setCapped(false);
    setScanned(false);
    setScanError(error);
  }, [managed]);

  const scan = useCallback(async () => {
    if (!run.current()) return;
    setScanning(true);
    try {
      await listenersReady.current;
      if (run.current()) await invoke('scan_image_patches', { sessionId, runId });
    } catch (e) {
      if (run.current()) failed(formatTauriError(e));
    }
  }, [sessionId, runId, run, failed]);

  useEffect(() => {
    if (!run.current()) return;

    const unlistenUpdated = listen<ImagePatchesPayload>('image-patches-updated', (event) => {
      if (run.accepts(event.payload)) {
        setScanError(undefined);
        setPatches(event.payload.patches);
        setCapped(event.payload.capped);
        setScanning(false);
        setScanned(true);
      }
    });

    // Preserve legacy scan results if the process goes away. A managed scan
    // with missing image evidence must never present an older clean verdict.
    const unlistenFailed = listen<ImagePatchScanFailed>('image-patches-scan-failed', (event) => {
      if (run.accepts(event.payload)) failed(event.payload.error);
    });

    // Patch changes and image-byte restores emit patches-updated; the scan
    // result is stale the moment that fires. The backend also re-emits the
    // event on every pause with the list unchanged, flagged `changed: false`.
    // A pause already triggers its own scan below, so only a real change asks
    // for another.
    const unlistenPatches = listen<{ session_id: string; changed: boolean }>('patches-updated', (event) => {
      if (event.payload.session_id === sessionId && event.payload.changed) scan();
    });

    listenersReady.current = Promise.all([unlistenUpdated, unlistenFailed, unlistenPatches]);

    return () => {
      listenersReady.current = null;
      unlistenUpdated.then(f => f());
      unlistenFailed.then(f => f());
      unlistenPatches.then(f => f());
    };
  }, [sessionId, run, scan, failed]);

  // Auto-scan on every (debounced) pause, and once when the target first
  // becomes reachable.
  useSnapshotOnPause(runId, canScan, isPaused, scan);

  return useMemo(() => ({
    patches,
    capped,
    scanning,
    scanned,
    scanError,
    scan,
  }), [patches, capped, scanning, scanned, scanError, scan]);
}
