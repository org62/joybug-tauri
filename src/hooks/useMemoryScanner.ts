import { useEffect, useLayoutEffect, useState, useCallback, useRef } from 'react';
import { useScanRun } from '@/hooks/useScanRun';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { formatTauriError } from '@/lib/sessionHelpers';
import { useLiveRefresh } from '@/hooks/useLiveRefresh';
import { useChangedValues } from '@/hooks/useChangedValues';

export type ScanValueType = 'U8' | 'U16' | 'U32' | 'U64' | 'F32' | 'F64';

export type ScanCompareType =
  | 'ExactValue' | 'UnknownInitialValue' | 'BiggerThan' | 'SmallerThan' | 'ValueBetween'
  | 'IncreasedValue' | 'DecreasedValue' | 'IncreasedValueBy' | 'DecreasedValueBy'
  | 'Changed' | 'Unchanged';

export const FIRST_SCAN_COMPARE_TYPES: ScanCompareType[] = [
  'ExactValue', 'UnknownInitialValue', 'BiggerThan', 'SmallerThan', 'ValueBetween',
];

export const NEXT_SCAN_COMPARE_TYPES: ScanCompareType[] = [
  'ExactValue', 'BiggerThan', 'SmallerThan', 'ValueBetween',
  'Changed', 'Unchanged', 'IncreasedValue', 'DecreasedValue', 'IncreasedValueBy', 'DecreasedValueBy',
];

const NO_VALUE_COMPARE_TYPES: ScanCompareType[] = [
  'UnknownInitialValue', 'Changed', 'Unchanged', 'IncreasedValue', 'DecreasedValue',
];

// IncreasedValueBy/DecreasedValueBy take their amount in the FIRST value slot
// (joybug-core compares against `value`; `value2` is ignored for them).
const TWO_VALUE_COMPARE_TYPES: ScanCompareType[] = [
  'ValueBetween',
];

export function needsValue(ct: ScanCompareType): boolean {
  return !NO_VALUE_COMPARE_TYPES.includes(ct);
}

export function needsSecondValue(ct: ScanCompareType): boolean {
  return TWO_VALUE_COMPARE_TYPES.includes(ct);
}

export interface ScanResultEntry {
  address: string;
  value: { value_type: string; display: string };
}

const PAGE_SIZE = 200;

interface ScanMatchResultPayload {
  session_id: string;
  run_id: number;
  scan_id: number;
  match_count: number;
  scan_time_us: number;
}

interface ScanResultsPayload {
  session_id: string;
  run_id: number;
  scan_id: number;
  addresses: string[];
  values: { value_type: string; display: string }[];
  total_count: number;
}

interface ScanErrorPayload {
  session_id: string;
  run_id: number;
  error: string;
}

export function useMemoryScanner(sessionId: string | undefined, runId: number | undefined, available: boolean, isLive: boolean) {
  const run = useScanRun(sessionId, runId, available);
  const [scanId, setScanId] = useState<number | null>(null);
  const [valueType, setValueType] = useState<ScanValueType>('U32');
  const [compareType, setCompareType] = useState<ScanCompareType>('ExactValue');
  const [value, setValue] = useState('');
  const [value2, setValue2] = useState('');
  const [alignment, setAlignment] = useState<string>('');
  const [floatTolerance, setFloatTolerance] = useState<string>('');
  const [writableOnly, setWritableOnly] = useState(true);

  const [matchCount, setMatchCount] = useState<number>(0);
  const [scanTimeUs, setScanTimeUs] = useState<number>(0);
  const [isScanning, setIsScanning] = useState(false);
  const [isFirstScan, setIsFirstScan] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [results, setResults] = useState<ScanResultEntry[]>([]);
  const [totalCount, setTotalCount] = useState<number>(0);
  const [currentPage, setCurrentPage] = useState(0);

  const scanIdRef = useRef<number | null>(null);
  scanIdRef.current = scanId;

  const compareTypeRef = useRef(compareType);
  compareTypeRef.current = compareType;

  const currentPageRef = useRef(0);
  currentPageRef.current = currentPage;

  const resetScan = useCallback(() => {
    scanIdRef.current = null;
    setScanId(null);
    setMatchCount(0);
    setScanTimeUs(0);
    setIsScanning(false);
    setIsFirstScan(true);
    setError(null);
    setResults([]);
    setTotalCount(0);
    setCurrentPage(0);
    if (!FIRST_SCAN_COMPARE_TYPES.includes(compareTypeRef.current)) setCompareType('ExactValue');
  }, []);

  // Results stay readable after stop, but addresses and IDs are local to a run.
  useLayoutEffect(resetScan, [sessionId, runId, resetScan]);
  useEffect(() => { if (!available) setIsScanning(false); }, [available]);

  // Fetch a page of results
  const loadPage = useCallback(async (page: number) => {
    if (!run.current() || scanIdRef.current === null) return;
    try {
      await invoke('request_scan_memory_get_results', {
        sessionId, runId,
        scanId: scanIdRef.current,
        offset: page * PAGE_SIZE,
        count: PAGE_SIZE,
      });
      if (run.current()) setCurrentPage(page);
    } catch (e) {
      if (!run.current()) return;
      setError(formatTauriError(e));
    }
  }, [sessionId, runId, run]);

  // Listen for events
  useEffect(() => {
    if (!sessionId) return;

    const unlistenStart = listen<ScanMatchResultPayload>('scan-memory-start-result', (event) => {
      if (!run.accepts(event.payload)) return;
      const sid = event.payload.scan_id;
      setScanId(sid);
      scanIdRef.current = sid;
      setMatchCount(event.payload.match_count);
      setScanTimeUs(event.payload.scan_time_us);
      setIsScanning(false);
      setIsFirstScan(false);
      setError(null);
      // The compare type set changes between first and next scans; a stale
      // UnknownInitialValue would be rejected by the next scan.
      if (!NEXT_SCAN_COMPARE_TYPES.includes(compareTypeRef.current)) {
        setCompareType('Changed');
      }
      void loadPage(0);
    });

    const unlistenNext = listen<ScanMatchResultPayload>('scan-memory-next-result', (event) => {
      if (!run.accepts(event.payload) || event.payload.scan_id !== scanIdRef.current) return;
      setMatchCount(event.payload.match_count);
      setScanTimeUs(event.payload.scan_time_us);
      setIsScanning(false);
      setError(null);
      void loadPage(0);
    });

    const unlistenResults = listen<ScanResultsPayload>('scan-memory-results', (event) => {
      if (!run.accepts(event.payload) || event.payload.scan_id !== scanIdRef.current) return;
      const entries: ScanResultEntry[] = event.payload.addresses.map((addr, i) => ({
        address: addr,
        value: event.payload.values[i] ?? { value_type: '', display: '' },
      }));
      setResults(entries);
      setTotalCount(event.payload.total_count);
    });

    const unlistenError = listen<ScanErrorPayload>('scan-memory-error', (event) => {
      if (!run.accepts(event.payload)) return;
      setError(event.payload.error);
      setIsScanning(false);
    });

    return () => {
      unlistenStart.then(f => f());
      unlistenNext.then(f => f());
      unlistenResults.then(f => f());
      unlistenError.then(f => f());
    };
  }, [sessionId, run, loadPage]);

  // Poll current-page values while the target runs live (Running / non-invasive
  // Open) and re-fetch once after each step, on the shared cadence — the
  // process keeps mutating, so re-read the visible result addresses.
  useLiveRefresh(sessionId, isLive, () => {
    if (!run.current() || scanIdRef.current === null) return;
    invoke('request_scan_memory_get_results', {
      sessionId, runId,
      scanId: scanIdRef.current,
      offset: currentPageRef.current * PAGE_SIZE,
      count: PAGE_SIZE,
    }).catch(() => {});
  });

  // Values that changed since the previous results fetch (red highlight);
  // baseline cleared when the scan or session changes so a new scan doesn't
  // diff against the old one.
  const changedAddresses = useChangedValues(
    results,
    (e) => e.address,
    (e) => e.value.display,
    `${sessionId}:${runId}:${scanId}`,
  );

  const handleFirstScan = useCallback(async () => {
    if (!run.current()) return;
    setIsScanning(true);
    setError(null);
    setResults([]);
    try {
      const alignVal = alignment ? parseInt(alignment, 10) : undefined;
      // 0 is a valid tolerance (strict comparison), so only blank/NaN become null
      const ftVal = floatTolerance ? parseFloat(floatTolerance) : NaN;
      await invoke('request_scan_memory_start', {
        sessionId, runId,
        valueType,
        compareType,
        value: needsValue(compareType) ? (value || undefined) : undefined,
        value2: needsSecondValue(compareType) ? (value2 || undefined) : undefined,
        alignment: alignVal && !isNaN(alignVal) ? alignVal : null,
        floatTolerance: isNaN(ftVal) ? null : ftVal,
        writableOnly,
      });
    } catch (e) {
      if (!run.current()) return;
      setError(formatTauriError(e));
      setIsScanning(false);
    }
  }, [sessionId, runId, run, valueType, compareType, value, value2, alignment, floatTolerance, writableOnly]);

  const handleNextScan = useCallback(async () => {
    if (!run.current() || scanId === null) return;
    setIsScanning(true);
    setError(null);
    try {
      const ftVal = floatTolerance ? parseFloat(floatTolerance) : NaN;
      await invoke('request_scan_memory_next', {
        sessionId, runId,
        scanId,
        valueType,
        compareType,
        value: needsValue(compareType) ? (value || undefined) : undefined,
        value2: needsSecondValue(compareType) ? (value2 || undefined) : undefined,
        floatTolerance: isNaN(ftVal) ? null : ftVal,
      });
    } catch (e) {
      if (!run.current()) return;
      setError(formatTauriError(e));
      setIsScanning(false);
    }
  }, [sessionId, runId, run, scanId, valueType, compareType, value, value2, floatTolerance]);

  const handleNewScan = useCallback(async () => {
    if (!run.current()) return;
    if (scanId !== null) {
      try {
        await invoke('request_scan_memory_reset', { sessionId, runId, scanId });
      } catch { /* best effort */ }
      if (!run.current()) return;
    }
    resetScan();
  }, [sessionId, runId, run, scanId, resetScan]);

  const totalPages = Math.ceil(totalCount / PAGE_SIZE);

  return {
    // State
    scanId, valueType, compareType, value, value2,
    alignment, floatTolerance, writableOnly,
    matchCount, scanTimeUs, isScanning, isFirstScan, error,
    results, changedAddresses, totalCount, currentPage, totalPages, pageSize: PAGE_SIZE,
    // Setters
    setValueType, setCompareType, setValue, setValue2,
    setAlignment, setFloatTolerance, setWritableOnly,
    // Actions
    handleFirstScan, handleNextScan, handleNewScan, loadPage,
  };
}
