import { useState, useEffect, useCallback, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { DebugSession, ResolvedBookmark } from '@/contexts/SessionContext';
import { useLiveRefresh } from '@/hooks/useLiveRefresh';
import { useChangedValues } from '@/hooks/useChangedValues';
import { reportSessionError } from '@/lib/sessionHelpers';

export type { ResolvedBookmark } from '@/contexts/SessionContext';

export interface AddBookmarkParams {
  kind: 'value' | 'pointer' | 'code';
  address: string;            // absolute address (hex) of the cell / static base
  valueType?: string;         // U8..F64 for value/pointer kinds
  name?: string;
  comment?: string;
  pointerOffsets?: string[];  // hex offsets for pointer kind
  baseSymbol?: string;
  asmText?: string;
}

interface BookmarksUpdatedPayload {
  session_id: string;
  run_id: number;
  bookmark_revision: number;
  bookmarks: ResolvedBookmark[];
}

const EMPTY: ResolvedBookmark[] = [];

export function useBookmarks(session: DebugSession | null, canUseMemoryOps: boolean, isLive: boolean) {
  const sessionId = session?.id;
  const runId = session?.run_id;
  const [latest, setLatest] = useState<BookmarksUpdatedPayload | null>(null);
  // The session snapshot has definitions, but no live reads. Prefer the matching
  // event on a tie; a newer snapshot (even an empty one) always supersedes it.
  const bookmarks = session && latest?.session_id === session.id && latest.run_id === runId
    && latest.bookmark_revision >= session.bookmark_revision ? latest.bookmarks : session?.bookmarks ?? EMPTY;
  const needsReads = canUseMemoryOps && bookmarks.some(b => b.kind !== 'expression');

  const refresh = useCallback(async () => {
    if (!sessionId) return;
    try {
      await invoke('refresh_bookmarks', { sessionId });
    } catch {
      // Session may not be paused; ignore.
    }
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    let active = true;
    // Revisions are monotonic across runs. A new run's event can precede
    // React's session snapshot, so retain it until their run IDs match.
    const publish = (payload: BookmarksUpdatedPayload, snapshot = false) => {
      if (!active || payload.session_id !== sessionId) return;
      setLatest(prev => prev?.session_id === sessionId && (prev.bookmark_revision > payload.bookmark_revision ||
        (snapshot && prev.bookmark_revision === payload.bookmark_revision)) ? prev : payload);
    };
    const unlisten = listen<BookmarksUpdatedPayload>('bookmarks-updated', ({ payload }) => publish(payload));
    // Close the initial snapshot → listener gap, including stopped sessions
    // and expression-only lists which have no backend poll to repair it.
    void unlisten.then(async () => {
      if (!active) return;
      const current = await invoke<DebugSession | null>('get_debug_session', { sessionId });
      if (current) publish({ session_id: sessionId, run_id: current.run_id,
        bookmark_revision: current.bookmark_revision, bookmarks: current.bookmarks }, true);
    }).catch(error => { if (active) reportSessionError('load bookmarks', error, sessionId); });
    return () => {
      active = false;
      void unlisten.then(f => f());
    };
  }, [sessionId]);

  useEffect(() => {
    if (needsReads) void refresh();
  }, [needsReads, refresh, runId]);

  useLiveRefresh(needsReads ? sessionId : undefined, isLive, refresh);
  const changedValueIds = useChangedValues(bookmarks, b => b.id, b => b.current_value, `${sessionId}:${runId}`);

  const addBookmark = useCallback(async (params: AddBookmarkParams) => {
    if (!sessionId) return;
    try {
      await invoke('add_bookmark', {
        sessionId,
        kind: params.kind,
        address: params.address,
        valueType: params.valueType ?? null,
        name: params.name ?? null,
        comment: params.comment ?? null,
        pointerOffsets: params.pointerOffsets ?? null,
        baseSymbol: params.baseSymbol ?? null,
        asmText: params.asmText ?? null,
      });
    } catch (e) {
      reportSessionError('add bookmark', e, sessionId);
    }
  }, [sessionId]);

  const removeBookmark = useCallback(async (id: string) => {
    if (!sessionId) return;
    try {
      await invoke('remove_bookmark', { sessionId, id });
    } catch (e) {
      reportSessionError('remove bookmark', e, sessionId);
    }
  }, [sessionId]);

  const removeBookmarks = useCallback(async (ids: string[]) => {
    if (!sessionId) return;
    try {
      await invoke('remove_bookmarks', { sessionId, ids });
    } catch (e) {
      reportSessionError('remove bookmarks', e, sessionId);
    }
  }, [sessionId]);

  const updateBookmark = useCallback(async (
    id: string,
    fields: { name?: string | null; comment?: string | null; group?: string | null; valueType?: string | null },
  ) => {
    if (!sessionId) return;
    try {
      await invoke('update_bookmark', {
        sessionId,
        id,
        name: fields.name ?? null,
        comment: fields.comment ?? null,
        group: fields.group ?? null,
        valueType: fields.valueType ?? null,
      });
    } catch (e) {
      reportSessionError('update bookmark', e, sessionId);
    }
  }, [sessionId]);

  const setBookmarkValue = useCallback(async (id: string, value: string) => {
    if (!sessionId) return;
    try {
      await invoke('set_bookmark_value', { sessionId, id, value });
    } catch (e) {
      reportSessionError('set bookmark value', e, sessionId);
    }
  }, [sessionId]);

  const toggleLock = useCallback(async (id: string, locked: boolean) => {
    if (!sessionId) return;
    try {
      await invoke('toggle_bookmark_lock', { sessionId, id, locked });
    } catch (e) {
      reportSessionError('toggle bookmark lock', e, sessionId);
    }
  }, [sessionId]);

  return useMemo(() => ({
    sessionId,
    bookmarks,
    changedValueIds,
    addBookmark,
    removeBookmark,
    removeBookmarks,
    updateBookmark,
    setBookmarkValue,
    toggleLock,
    refresh,
  }), [sessionId, bookmarks, changedValueIds, addBookmark, removeBookmark, removeBookmarks, updateBookmark, setBookmarkValue, toggleLock, refresh]);
}

export type BookmarkState = ReturnType<typeof useBookmarks>;
