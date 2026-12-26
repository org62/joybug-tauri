import { useLayoutEffect, useRef, useState } from 'react';
import { useSessionContext } from '@/contexts/SessionContext';
import { BookmarksView } from '@/components/BookmarksView';
import { useLiveExpressionContext } from '@/hooks/useLiveExpressionContext';
import { useExpressionWatches } from '@/hooks/useExpressionWatches';
import { isTargetLive } from '@/lib/sessionHelpers';

export function ContextBookmarksView() {
  const sessionData = useSessionContext();

  const {
    sessionId,
    bookmarks,
    changedValueIds,
    removeBookmark,
    removeBookmarks,
    updateBookmark,
    setBookmarkValue,
    toggleLock,
  } = sessionData.bookmarkState;
  const context = useLiveExpressionContext();
  const panel = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    // rc-dock keeps inactive tabs mounted at zero height.
    const observer = new ResizeObserver(([entry]) => setVisible(entry.contentRect.height > 0));
    observer.observe(element);
    return () => observer.disconnect();
  }, [sessionId]);
  const watches = useExpressionWatches(
    bookmarks, context, sessionId, isTargetLive(sessionData.displayStatus),
    sessionData.session?.pause_id, sessionData.symbolsRefreshKey, visible,
  );

  return (
    <BookmarksView
      key={sessionId}
      sessionId={sessionId}
      watches={watches}
      panelRef={panel}
      pointerSize={context.pointerSize}
      bookmarks={bookmarks}
      changedValueIds={changedValueIds}
      onRemoveBookmark={removeBookmark}
      onRemoveBookmarks={removeBookmarks}
      onUpdateBookmark={updateBookmark}
      onSetValue={setBookmarkValue}
      onToggleLock={toggleLock}
      onNavigateToDisassembly={sessionData.onNavigateToDisassembly}
      onNavigateToMemory={sessionData.onNavigateToMemory}
      onFindAccesses={sessionData.onFindAccesses}
      canUseMemoryOps={sessionData.canUseMemoryOps}
    />
  );
}
