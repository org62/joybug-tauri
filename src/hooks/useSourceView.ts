import { useState, useCallback, useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import { formatTauriError, isBenignSessionError } from '@/lib/sessionHelpers';
import { useNavigationChannel } from '@/hooks/useNavigationChannel';
import { sourceNavigation } from '@/lib/navigationStore';
import { perfInvoke, perfRecord } from '@/lib/perf';

export interface SourceFileInfo {
  path: string;
  guest_grant?: string;
  checksum_kind: string;
  checksum: string;
}

// Payloads mirror the backend events in session/source.rs
interface SourceLineResolvedPayload {
  session_id: string;
  address: string;
  info: {
    module_path: string;
    module_base: string;
    file_path: string;
    guest_grant?: string;
    line: number;
    checksum_kind: string;
    checksum: string;
  } | null;
  /** No answer yet: the module's line table is still being parsed. */
  pending?: boolean;
  unavailable?: string;
}

interface SourceFileLineMapPayload {
  session_id: string;
  module_base: string;
  file_path: string;
  guest_grant?: string;
  checksum_kind: string | null;
  checksum: string | null;
  entries: { address: string; rva: number; length: number; line: number; line_end: number }[];
}

interface SourceFilesListedPayload {
  session_id: string;
  module_base: string;
  files: SourceFileInfo[];
}

// Synchronous command results (commands/source.rs)
interface SourceFileMeta {
  resolved_path: string;
  line_count: number;
  checksum_matches: boolean | null;
  unavailable?: string;
}
interface SourceWindow {
  start_line: number;
  lines: string[];
}

/** A pending scroll instruction for the view; `seq` guarantees fresh identity. */
export interface ScrollToLine {
  line: number;
  transient: boolean;
  seq: number;
}

// Sliding-window sizing. The window is always ≤ MAX_WINDOW lines, so the webview
// holds a bounded amount of text even for multi-GB files, and syntax highlighting
// (capped at 20k lines) always covers the whole window.
const WINDOW_CHUNK = 2000; // lines fetched per edge extension
const INITIAL_HALF = 2000; // lines loaded on each side of a goto/PC target
const MAX_WINDOW = 12000; // trim the far edge past this
const META_CACHE_MAX = 8;

function normAddr(hex: string): string {
  try {
    return BigInt(hex).toString(16).toLowerCase();
  } catch {
    return hex.toLowerCase();
  }
}

function fileKey(moduleBase: string, filePath: string, grant?: string): string {
  return JSON.stringify([normAddr(moduleBase), grant ?? '', grant ? filePath : filePath.toLowerCase()]);
}

export interface UseSourceViewOptions {
  sessionId: string | undefined;
  runId?: number;
  processScope: string | null;
  isPaused?: boolean;
  /** False when the session has no process (Stopped): the view clears. */
  canUseMemoryOps?: boolean;
  pcAddress?: number;
  /** Changes when a module's symbols finish loading or its line table lands;
   * triggers a PC re-resolve so line info appears once it is available. */
  symbolsRefreshKey?: string;
}

export interface SourceViewState {
  filePath: string | null;
  /** Total line count of the current file (the window is a slice of this). */
  lineCount: number;
  /** 1-based line number of `windowLines[0]`. */
  windowStart: number;
  /** The currently loaded slice of source text. */
  windowLines: string[];
  /** Source line number → instruction addresses (hex, ascending), for the loaded window. */
  lineMap: Map<number, string[]>;
  pcLine: number | null;
  navTargetLine: number | null;
  fileList: SourceFileInfo[];
  followPc: boolean;
  fileMissing: boolean;
  unavailable?: string;
  listenerError?: string;
  checksumMismatch: boolean;
  noLineInfo: boolean;
  /** The PC's module is still parsing its line table; the line follows. */
  lineInfoLoading: boolean;
  isLoading: boolean;
  scrollToLine: ScrollToLine | null;
}

export interface SourceViewActions {
  selectFile: (filePath: string) => void;
  locateFile: () => Promise<void>;
  toggleFollowPc: () => void;
  refresh: () => void;
  /** Extend the window toward the top; returns true if a fetch started. */
  extendUp: () => boolean;
  /** Extend the window toward the bottom; returns true if a fetch started. */
  extendDown: () => boolean;
  /** Navigate the disassembly view to a source line's first instruction. */
  lineToAddress: (line: number) => string | null;
}

interface OpenFile {
  key: string;
  moduleBase: string;
  filePath: string;
  resolvedPath: string;
  guestGrant?: string;
  lineCount: number;
}

export function useSourceView(options: UseSourceViewOptions): SourceViewState & SourceViewActions {
  const { sessionId, runId, processScope, isPaused, canUseMemoryOps, pcAddress: pcAddressProp, symbolsRefreshKey } = options;

  const [filePath, setFilePath] = useState<string | null>(null);
  const [moduleBase, setModuleBase] = useState<string | null>(null);
  const [lineCount, setLineCount] = useState(0);
  const [windowStart, setWindowStart] = useState(1);
  const [windowLines, setWindowLines] = useState<string[]>([]);
  const [lineMap, setLineMap] = useState<Map<number, string[]>>(new Map());
  const [pcLine, setPcLine] = useState<number | null>(null);
  const [navTargetLine, setNavTargetLine] = useState<number | null>(null);
  const [fileList, setFileList] = useState<SourceFileInfo[]>([]);
  const [followPc, setFollowPc] = useState(true);
  const [fileMissing, setFileMissing] = useState(false);
  const [unavailable, setUnavailable] = useState<string>();
  const [checksumMismatch, setChecksumMismatch] = useState(false);
  const [noLineInfo, setNoLineInfo] = useState(false);
  const [lineInfoLoading, setLineInfoLoading] = useState(false);
  // A disassembly → source jump whose module was still parsing its line
  // table: asked again when the table lands.
  const pendingNavRef = useRef<bigint | null>(null);
  // When the view started waiting for a line table, and when it last asked
  // for the window's line map (telemetry).
  const lineInfoWaitRef = useRef<number | null>(null);
  const lineMapRequestedRef = useRef<number | null>(null);
  // Whether the current PC already resolved to a source line.
  const pcResolvedRef = useRef(false);
  const [isLoading, setIsLoading] = useState(false);
  const [scrollToLine, setScrollToLine] = useState<ScrollToLine | null>(null);

  const pcAddress = pcAddressProp != null ? BigInt(pcAddressProp) : null;
  const followPcRef = useRef(followPc);
  followPcRef.current = followPc;

  // normalized address -> intent of an in-flight resolve_address_to_line
  const pendingResolvesRef = useRef(new Map<string, { isPc: boolean; started: number }>());
  // Accept requests only when this session's listeners have finished
  // registering over IPC, including after StrictMode's setup/cleanup replay.
  const [listenerAttempt, retryListeners] = useState(0);
  const [binding, setBinding] = useState<{session: string; attempt: number; error?: string}>();
  const currentBinding = binding?.session === sessionId && binding?.attempt === listenerAttempt ? binding : undefined;
  const listenerError = currentBinding?.error;
  const ready = !!currentBinding && !listenerError;
  // The currently open file (identity + resolved path + total lines), for handlers.
  const openRef = useRef<OpenFile | null>(null);
  // Serializes window reads (open/extend) so they don't interleave.
  const fetchingRef = useRef(false);
  // Increments on every openFile so stale async results can be discarded.
  const openTokenRef = useRef(0);
  const requestedGrant = useRef<string | undefined>(undefined);
  // key -> cached meta so switching back to a file skips the re-scan open call.
  const metaCacheRef = useRef(new Map<string, SourceFileMeta & { fileMissing: boolean }>());
  // key -> the open of that file still in progress. Opening a file the app has
  // not indexed yet takes as long as reading it (seconds for a huge one), and
  // every step in the meantime asks for the same file again: those requests
  // join the open under way instead of starting another and discarding it.
  const openingRef = useRef(new Map<string, Promise<SourceFileMeta & { fileMissing: boolean }>>());
  // File key (including guest module load when managed) -> explicit local override.
  const manualPathsRef = useRef(new Map<string, string>());
  const listedBasesRef = useRef(new Set<string>());
  const seqRef = useRef(0);
  // Mirror window bounds for scroll/extend handlers without stale closures.
  const windowRef = useRef({ start: 1, len: 0 });
  windowRef.current = { start: windowStart, len: windowLines.length };

  const requestScroll = useCallback((line: number, transient: boolean) => {
    seqRef.current += 1;
    setScrollToLine({ line, transient, seq: seqRef.current });
  }, []);

  const cacheEpoch = useRef(0);
  const release = useCallback((meta?: SourceFileMeta) => {
    if (sessionId && meta?.resolved_path.startsWith('guest-source:')) {
      void invoke('release_source_window', { sessionId, resolvedPath: meta.resolved_path }).catch(() => {});
    }
  }, [sessionId]);
  const forget = useCallback((key: string) => {
    release(metaCacheRef.current.get(key));
    metaCacheRef.current.delete(key);
  }, [release]);
  const clearMeta = useCallback(() => {
    ++cacheEpoch.current;
    ++openTokenRef.current;
    for (const meta of metaCacheRef.current.values()) release(meta);
    metaCacheRef.current.clear();
    openingRef.current.clear();
  }, [release]);
  useEffect(() => clearMeta, [clearMeta]);

  const cacheMeta = useCallback((key: string, meta: SourceFileMeta & { fileMissing: boolean }) => {
    const cache = metaCacheRef.current;
    forget(key);
    cache.set(key, meta);
    while (cache.size > META_CACHE_MAX) {
      const oldest = [...cache.keys()].find(k => k !== openRef.current?.key && k !== key);
      if (oldest === undefined) break;
      forget(oldest);
    }
  }, [forget]);

  // Read a window [start, start+count) and apply it (replace / prepend / append).
  // The line map for the resulting window is fetched by a separate effect that
  // watches the window bounds, so this only touches the text.
  const loadWindow = useCallback(
    async (start: number, count: number, mode: 'replace' | 'prepend' | 'append', token: number) => {
      const of = openRef.current;
      // Missing files have no resolved path — nothing to read.
      if (!of || !of.resolvedPath) return;
      try {
        const win = await perfInvoke<SourceWindow>('source.window', 'read_source_window', {
          resolvedPath: of.resolvedPath,
          sessionId,
          runId,
          localOverride: manualPathsRef.current.has(of.key),
          startLine: Math.max(1, start),
          count,
        }, sessionId, (w) => ({ lines: w.lines.length }));
        if (token !== openTokenRef.current) return; // superseded by a newer open
        if (mode === 'replace') {
          setWindowStart(win.start_line);
          setWindowLines(win.lines);
        } else if (mode === 'prepend') {
          setWindowLines((prev) => {
            let combined = [...win.lines, ...prev];
            if (combined.length > MAX_WINDOW) combined = combined.slice(0, MAX_WINDOW);
            return combined;
          });
          setWindowStart(win.start_line);
        } else {
          // append — trim the top if the window grows past MAX_WINDOW
          const { start: prevStart, len: prevLen } = windowRef.current;
          const dropFront = Math.max(0, prevLen + win.lines.length - MAX_WINDOW);
          setWindowLines((prev) => {
            const combined = [...prev, ...win.lines];
            return dropFront > 0 ? combined.slice(dropFront) : combined;
          });
          if (dropFront > 0) setWindowStart(prevStart + dropFront);
        }
      } catch (err) {
        const msg = formatTauriError(err);
        if (token === openTokenRef.current && of.guestGrant) {
          setFileMissing(true); setUnavailable(msg); setWindowLines([]);
        }
        if (!isBenignSessionError(msg)) console.warn('read_source_window failed:', msg);
      }
    },
    [sessionId, runId],
  );

  // Open a file (if not already open) and reveal `targetLine`. Loads a window
  // centered on the target rather than the whole file.
  const openFile = useCallback(
    async (mBase: string, fPath: string, checksumKind: string, checksum: string, targetLine: number, transient: boolean, grant?: string, refresh = false) => {
      if (!sessionId) return;
      requestedGrant.current = grant;
      const key = fileKey(mBase, fPath, grant);
      const clampAndScroll = (lc: number) => Math.min(Math.max(targetLine, 1), Math.max(1, lc));

      // Already open: just move the window to the target and scroll.
      if (openRef.current?.key === key) {
        const lc = openRef.current.lineCount;
        const line = clampAndScroll(lc);
        const start = Math.max(1, line - INITIAL_HALF);
        const { start: ws, len } = windowRef.current;
        if (line < ws || line >= ws + len) {
          const token = openTokenRef.current;
          void loadWindow(start, INITIAL_HALF * 2, 'replace', token);
        }
        requestScroll(line, transient);
        return;
      }

      const token = ++openTokenRef.current;
      setIsLoading(true);

      const applyMeta = (meta: SourceFileMeta & { fileMissing: boolean }) => {
        openRef.current = { key, moduleBase: mBase, filePath: fPath, resolvedPath: meta.resolved_path, lineCount: meta.line_count, guestGrant: grant };
        setModuleBase(mBase);
        setFilePath(fPath);
        setLineCount(meta.line_count);
        setChecksumMismatch(meta.checksum_matches === false);
        setFileMissing(meta.fileMissing);
        setUnavailable(meta.unavailable);
        setLineMap(new Map());
        if (meta.fileMissing) {
          setWindowStart(1);
          setWindowLines([]);
          return;
        }
        const line = clampAndScroll(meta.line_count);
        const start = Math.max(1, line - INITIAL_HALF);
        void loadWindow(start, INITIAL_HALF * 2, 'replace', token);
        requestScroll(line, transient);
      };

      let meta = metaCacheRef.current.get(key);
      if (!meta) {
        let opening = openingRef.current.get(key);
        if (!opening) {
          const epoch = cacheEpoch.current;
          opening = (async () => {
            let opened: SourceFileMeta & { fileMissing: boolean };
            try {
              const override = manualPathsRef.current.get(key);
              const result = await perfInvoke<SourceFileMeta>('source.open', 'open_source_file', {
                filePath: override ?? fPath,
                sessionId,
                runId,
                localOverride: !!override,
                guestGrant: override ? null : grant,
                moduleBase: mBase,
                refresh,
                checksumKind: checksumKind || null,
                checksum: checksum || null,
              }, sessionId, (r) => ({ lines: r.line_count }));
              opened = { ...result, fileMissing: false };
            } catch (err) {
              const msg = formatTauriError(err);
              if (!isBenignSessionError(msg)) console.warn('Source file unavailable:', msg);
              // The miss is cached (negatively): every PC move / disasm click
              // re-resolves the same file, and without this each one re-invokes
              // open_source_file. Refresh and Locate drop the cache to re-check disk.
              opened = { resolved_path: '', line_count: 0, checksum_matches: null, fileMissing: true, unavailable: msg };
            }
            // Cached whoever is still waiting for it: the work is done either way.
            if (cacheEpoch.current === epoch) {
              cacheMeta(key, opened);
              openingRef.current.delete(key);
            } else {
              release(opened);
            }
            return opened;
          })();
          openingRef.current.set(key, opening);
        }
        meta = await opening;
        // Superseded: a newer request owns the view. If it is for this same
        // file it awaited this same open and applies it with its own line.
        if (token !== openTokenRef.current) return;
      }
      applyMeta(meta);
      setIsLoading(false);
    },
    [sessionId, runId, loadWindow, cacheMeta, requestScroll, release],
  );

  // --- Edge extensions (called by the view on scroll near a boundary) ---
  const extendUp = useCallback((): boolean => {
    const open = openRef.current;
    const { start } = windowRef.current;
    if (!open || fetchingRef.current || start <= 1) return false;
    fetchingRef.current = true;
    const newStart = Math.max(1, start - WINDOW_CHUNK);
    void loadWindow(newStart, start - newStart, 'prepend', openTokenRef.current).finally(() => {
      fetchingRef.current = false;
    });
    return true;
  }, [loadWindow]);

  const extendDown = useCallback((): boolean => {
    const open = openRef.current;
    const { start, len } = windowRef.current;
    if (!open || fetchingRef.current || start + len - 1 >= open.lineCount) return false;
    fetchingRef.current = true;
    void loadWindow(start + len, WINDOW_CHUNK, 'append', openTokenRef.current).finally(() => {
      fetchingRef.current = false;
    });
    return true;
  }, [loadWindow]);

  // Issue a resolve_address_to_line, recording whether it follows the PC.
  const resolveAddress = useCallback(
    async (address: bigint, isPc: boolean) => {
      if (!sessionId || !ready) return;
      const hex = `0x${address.toString(16)}`;
      for (const [key, intent] of pendingResolvesRef.current) {
        if (intent.isPc === isPc) pendingResolvesRef.current.delete(key);
      }
      const key = normAddr(hex);
      const intent = { isPc, started: performance.now() };
      pendingResolvesRef.current.set(key, intent);
      try {
        await invoke('resolve_address_to_line', { sessionId, address: hex });
      } catch (err) {
        if (pendingResolvesRef.current.get(key) !== intent) return;
        pendingResolvesRef.current.delete(key);
        const msg = formatTauriError(err);
        if (!isBenignSessionError(msg)) console.warn('resolve_address_to_line failed:', msg);
      }
    },
    [sessionId, ready],
  );

  // --- Event listeners ---
  useEffect(() => {
    if (!sessionId) return;

    let active = true;
    const unlistenResolved = listen<SourceLineResolvedPayload>('source-line-resolved', (event) => {
      if (!active || event.payload.session_id !== sessionId) return;
      const intent = pendingResolvesRef.current.get(normAddr(event.payload.address));
      if (!intent) return;
      pendingResolvesRef.current.delete(normAddr(event.payload.address));
      const now = performance.now();
      perfRecord('ui.source.resolve', intent.started, now - intent.started, {
        pending: event.payload.pending ? 1 : 0,
        is_pc: intent.isPc ? 1 : 0,
      }, sessionId);

      // Not an answer yet: the module's line table is being parsed in the
      // background. The symbol status follows it; when it turns ready the
      // refresh-key effect below asks again.
      if (event.payload.pending) {
        lineInfoWaitRef.current ??= now;
        if (intent.isPc) {
          setPcLine(null);
          setNoLineInfo(false);
          setLineInfoLoading(true);
        } else {
          try { pendingNavRef.current = BigInt(event.payload.address); } catch { /* ignore */ }
        }
        return;
      }
      if (lineInfoWaitRef.current !== null) {
        perfRecord('ui.source.line_info_wait', lineInfoWaitRef.current, now - lineInfoWaitRef.current, undefined, sessionId);
        lineInfoWaitRef.current = null;
      }

      const info = event.payload.info;
      if (event.payload.unavailable && (!intent.isPc || followPcRef.current)) {
        // A failed lookup is terminal, not a reason to leave the last file's
        // text/navigation visible at this address. Supersede late window reads.
        ++openTokenRef.current;
        openRef.current = null;
        requestedGrant.current = undefined;
        listedBasesRef.current.clear();
        if (intent.isPc) pcResolvedRef.current = false;
        lineMapRequestedRef.current = null;
        setFilePath(null);
        setModuleBase(null);
        setLineCount(0);
        setWindowStart(1);
        setWindowLines([]);
        setLineMap(new Map());
        setFileList([]);
        setPcLine(null);
        setNavTargetLine(null);
        setFileMissing(false);
        setChecksumMismatch(false);
        setLineInfoLoading(false);
        setIsLoading(false);
        setNoLineInfo(true);
        setUnavailable(event.payload.unavailable);
        return;
      }
      if (!info) {
        if (!openRef.current) setUnavailable(undefined);
        if (intent.isPc) {
          setPcLine(null);
          setLineInfoLoading(false);
          setNoLineInfo(true);
        }
        return;
      }

      if (intent.isPc) {
        pcResolvedRef.current = true;
        setLineInfoLoading(false);
        setNoLineInfo(false);
        setPcLine(info.line);
        if (followPcRef.current) {
          openFile(info.module_base, info.file_path, info.checksum_kind, info.checksum, info.line, false, info.guest_grant);
        } else {
          // Not following: only keep the highlight if the PC is in the shown file.
          const open = openRef.current;
          const inView = open
            && open.key === fileKey(info.module_base, info.file_path, info.guest_grant);
          if (!inView) setPcLine(null);
        }
      } else {
        // Disassembly → source sync: reveal the file and flash the line.
        setNavTargetLine(info.line);
        openFile(info.module_base, info.file_path, info.checksum_kind, info.checksum, info.line, true, info.guest_grant);
      }
    });

    const unlistenMap = listen<SourceFileLineMapPayload>('source-file-line-map', (event) => {
      if (!active || event.payload.session_id !== sessionId) return;
      const open = openRef.current;
      if (!open) return;
      // Ignore maps for a different file than the one displayed.
      if (normAddr(event.payload.module_base) !== normAddr(open.moduleBase)) return;
      if (fileKey(open.moduleBase, event.payload.file_path, event.payload.guest_grant) !== open.key) return;

      const map = new Map<number, string[]>();
      for (const entry of event.payload.entries) {
        const arr = map.get(entry.line);
        if (arr) arr.push(entry.address);
        else map.set(entry.line, [entry.address]);
      }
      for (const arr of map.values()) {
        arr.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
      }
      if (lineMapRequestedRef.current !== null) {
        const started = lineMapRequestedRef.current;
        lineMapRequestedRef.current = null;
        perfRecord('ui.source.line_map', started, performance.now() - started, { entries: event.payload.entries.length }, sessionId);
      }
      setLineMap(map);
    });

    const unlistenFiles = listen<SourceFilesListedPayload>('source-files-listed', (event) => {
      if (!active || event.payload.session_id !== sessionId) return;
      const open = openRef.current;
      if (!open || normAddr(open.moduleBase) !== normAddr(event.payload.module_base) || event.payload.files.some(file => (file.guest_grant ?? '') !== (open.guestGrant ?? ''))) return;
      setFileList(event.payload.files);
    });
    const unlistenUnload = listen<{session_id: string; scope: string; base: string}>('guest-module-unloaded', ({payload}) => {
      if (!active || payload.session_id !== sessionId) return;
      listedBasesRef.current.delete(normAddr(payload.base));
      if (payload.scope !== requestedGrant.current) return;
      requestedGrant.current = undefined;
      ++openTokenRef.current;
      openRef.current = null;
      pcResolvedRef.current = false;
      lastPcRef.current = null;
      setFilePath(null); setModuleBase(null); setWindowLines([]); setLineMap(new Map());
      setFileList([]); setLineCount(0); setPcLine(null); setIsLoading(false); setNoLineInfo(true);
    });

    // A file opens before its checksum is verified (hashing a large file takes
    // seconds); this is the verdict arriving. Remembered for every cached open
    // of that file, shown if it is the one on screen.
    const unlistenChecksum = listen<{ resolved_path: string; matches: boolean }>('source-checksum-verified', (event) => {
      if (!active) return;
      const { resolved_path, matches } = event.payload;
      for (const meta of metaCacheRef.current.values()) {
        if (meta.resolved_path === resolved_path) {
          meta.checksum_matches = matches;
        }
      }
      if (openRef.current?.resolvedPath === resolved_path) setChecksumMismatch(!matches);
    });

    const listeners = [unlistenResolved, unlistenMap, unlistenFiles, unlistenUnload, unlistenChecksum];
    void Promise.all(listeners).then(() => {
      if (active) setBinding({ session: sessionId, attempt: listenerAttempt });
    }, error => {
      if (active) setBinding({ session: sessionId, attempt: listenerAttempt, error: formatTauriError(error) || 'Unknown error' });
    });

    return () => {
      active = false;
      pendingResolvesRef.current.clear();
      lastPcRef.current = null;
      for (const registered of listeners) {
        // A registration that rejected has no handler to remove.
        void registered.then(unlisten => unlisten(), () => {}).catch(error => console.warn('Could not remove source listener:', error));
      }
    };
  }, [sessionId, openFile, listenerAttempt]);

  // Follow the PC while paused.
  const lastPcRef = useRef<bigint | null>(null);
  useEffect(() => {
    if (!ready || !sessionId || pcAddress === null || isPaused === false) return;
    if (lastPcRef.current === pcAddress) return;
    lastPcRef.current = pcAddress;
    pcResolvedRef.current = false;
    setNavTargetLine(null);
    resolveAddress(pcAddress, true);
  }, [ready, sessionId, pcAddress, isPaused, resolveAddress]);

  // When symbols finish loading — or a line table that was still being parsed
  // lands — re-resolve the PC so line info can appear, and redo a disassembly →
  // source jump that was waiting for the same table.
  const prevSymbolsKey = useRef(symbolsRefreshKey);
  useEffect(() => {
    if (symbolsRefreshKey === prevSymbolsKey.current) return;
    prevSymbolsKey.current = symbolsRefreshKey;
    // Only when the PC has no line yet: one that resolved stays resolved, and
    // re-asking on every module's symbols landing reopened the file each time.
    if (pcAddress !== null && !pcResolvedRef.current) {
      lastPcRef.current = null;
      resolveAddress(pcAddress, true);
    }
    const nav = pendingNavRef.current;
    if (nav !== null) {
      pendingNavRef.current = null;
      resolveAddress(nav, false);
    }
  }, [symbolsRefreshKey, pcAddress, resolveAddress]);

  // List a module's source files once its base becomes known (for the file picker).
  useEffect(() => {
    if (!sessionId || !moduleBase) return;
    const norm = normAddr(moduleBase);
    if (listedBasesRef.current.has(norm)) return;
    listedBasesRef.current.add(norm);
    invoke('list_source_files', { sessionId, moduleBase }).catch(() => {});
  }, [sessionId, moduleBase]);

  // Fetch the line map for the currently loaded window range only (bounded
  // response even for huge files). Debounced so rapid extends coalesce.
  useEffect(() => {
    if (!sessionId || !moduleBase || !filePath || fileMissing || windowLines.length === 0) return;
    const start = windowStart;
    const end = windowStart + windowLines.length - 1;
    const timer = setTimeout(() => {
      lineMapRequestedRef.current = performance.now();
      invoke('get_source_file_line_map', {
        sessionId,
        moduleBase,
        filePath,
        startLine: start,
        endLine: end,
      }).catch(() => {});
    }, 60);
    return () => clearTimeout(timer);
  }, [sessionId, moduleBase, filePath, fileMissing, windowStart, windowLines.length]);

  // Disassembly → source navigation channel (passive; does not steal focus).
  useNavigationChannel(sourceNavigation, ({ address }) => {
    try {
      resolveAddress(BigInt(address), false);
    } catch {
      /* ignore malformed address */
    }
  }, target => target.scope === processScope, ready && !!processScope);

  // Reset all state when the session ends or its process goes away. While the
  // target merely runs, keep the file in view (like the disassembly) and only
  // drop the PC-line highlight, which is stale until the next pause.
  useEffect(() => {
    if (sessionId && canUseMemoryOps !== false) {
      // A process, just not paused: keep the file in view (like the
      // disassembly) and drop only the PC line, stale until the next pause.
      if (isPaused === false) setPcLine(null);
      return;
    }
    {
      setFilePath(null);
      setModuleBase(null);
      setLineCount(0);
      setWindowStart(1);
      setWindowLines([]);
      setLineMap(new Map());
      setPcLine(null);
      setNavTargetLine(null);
      setFileList([]);
      setFileMissing(false);
      setUnavailable(undefined);
      setChecksumMismatch(false);
      setNoLineInfo(false);
      setLineInfoLoading(false);
      pendingNavRef.current = null;
      pcResolvedRef.current = false;
      lineInfoWaitRef.current = null;
      lineMapRequestedRef.current = null;
      setIsLoading(false);
      setScrollToLine(null);
      pendingResolvesRef.current.clear();
      clearMeta();
      openRef.current = null;
      fetchingRef.current = false;
      listedBasesRef.current.clear();
      lastPcRef.current = null;
    }
  }, [sessionId, isPaused, canUseMemoryOps, clearMeta]);

  // --- Actions ---
  const selectFile = useCallback(
    (targetPath: string) => {
      if (!moduleBase) return;
      const info = fileList.find((f) => f.path === targetPath);
      openFile(moduleBase, targetPath, info?.checksum_kind ?? '', info?.checksum ?? '', 1, false, info?.guest_grant);
    },
    [moduleBase, fileList, openFile],
  );

  const locateFile = useCallback(async () => {
    if (!filePath || !moduleBase) return;
    const picked = await openFileDialog({ multiple: false, directory: false, title: `Locate ${filePath}` });
    if (typeof picked !== 'string') return;
    // Drop cached meta + force re-open from the override.
    const grant = openRef.current?.guestGrant;
    const key = fileKey(moduleBase, filePath, grant);
    manualPathsRef.current.set(key, picked);
    forget(key);
    openRef.current = null;
    const info = fileList.find((f) => f.path === filePath);
    await openFile(moduleBase, filePath, info?.checksum_kind ?? '', info?.checksum ?? '', pcLine ?? 1, false, grant);
  }, [filePath, moduleBase, fileList, pcLine, openFile, forget]);

  const toggleFollowPc = useCallback(() => {
    setFollowPc((prev) => {
      const next = !prev;
      if (next && pcAddress !== null) {
        lastPcRef.current = null;
        resolveAddress(pcAddress, true);
      }
      return next;
    });
  }, [pcAddress, resolveAddress]);

  const refresh = useCallback(() => {
    if (listenerError) { retryListeners(n => n + 1); return; }
    // Re-check the disk for the current file and any negative "file missing"
    // entries (e.g. after the user copied sources into place). Other files'
    // metas stay cached — re-opening one re-streams the whole file.
    const current = openRef.current;
    const currentKey = current?.key;
    for (const [k, m] of metaCacheRef.current) {
      if (m.fileMissing || k === currentKey) forget(k);
    }
    // Dropping a meta must also clear openRef, or the already-open fast path
    // in openFile skips the re-open (same pairing as locateFile).
    openRef.current = null;
    if (current?.guestGrant) {
      const info = fileList.find(f => f.path === current.filePath);
      void openFile(current.moduleBase, current.filePath, info?.checksum_kind ?? '', info?.checksum ?? '', pcLine ?? 1, false, current.guestGrant, true);
    } else if (pcAddress !== null) {
      lastPcRef.current = null;
      resolveAddress(pcAddress, true);
    }
  }, [listenerError, pcAddress, resolveAddress, openFile, fileList, pcLine, forget]);

  const lineToAddress = useCallback((line: number): string | null => lineMap.get(line)?.[0] ?? null, [lineMap]);

  return {
    filePath,
    lineCount,
    windowStart,
    windowLines,
    lineMap,
    pcLine,
    navTargetLine,
    fileList,
    followPc,
    fileMissing,
    unavailable,
    listenerError,
    checksumMismatch,
    noLineInfo,
    lineInfoLoading,
    isLoading,
    scrollToLine,
    selectFile,
    locateFile,
    toggleFollowPc,
    refresh,
    extendUp,
    extendDown,
    lineToAddress,
  };
}
