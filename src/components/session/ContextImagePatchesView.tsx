import { useSessionContext } from '@/contexts/SessionContext';
import { ImagePatchesView } from '@/components/ImagePatchesView';
import { useImagePatches } from '@/hooks/useImagePatches';

export function ContextImagePatchesView() {
  const sessionData = useSessionContext();

  // The scan runs over OOB when the session isn't paused, so it needs a process
  // — not a pause. displayStatus is debounced, so rapid stepping doesn't
  // trigger a scan per step.
  const isPaused = sessionData.isPaused;
  const { patches, capped, scanning, scanned, scanError, scan } = useImagePatches(
    sessionData.session?.id,
    sessionData.session?.run_id,
    sessionData.canUseMemoryOps,
    isPaused,
    !!sessionData.session?.linux_guest,
  );

  return (
    <ImagePatchesView
      patches={patches}
      capped={capped}
      scanning={scanning}
      scanned={scanned}
      scanError={scanError}
      canScan={sessionData.canUseMemoryOps}
      onScan={scan}
      onRestore={sessionData.session?.linux_guest ? undefined : sessionData.patchState.restoreImageBytes}
      onNavigateToDisassembly={sessionData.onNavigateToDisassembly}
    />
  );
}
