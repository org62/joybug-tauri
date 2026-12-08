import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { formatTauriError } from '@/lib/sessionHelpers';
import { useLiveRefresh } from '@/hooks/useLiveRefresh';
import { useScanRun } from '@/hooks/useScanRun';
import { customEntryLines } from '@/lib/inputLists';

/// One armed function, returned by `start_code_coverage`. Hit counts arrive
/// separately via polling and are joined by `address` in the view.
export interface CoverageFn {
  address: string; // hex "0x..."
  symbol: string;
  rva: number;
  /// Where the address came from: '.pdata' exception directory, a symbol the
  /// PDB marks as a function, a symbol that passed the code-sanity check, or an
  /// entry the user listed explicitly.
  source: 'pdata' | 'symbol' | 'validated' | 'custom';
}

/// Where a scan draws its addresses from. Independent switches rather than
/// exclusive modes, so they combine: the exception directory plus your own list,
/// with symbols — the only tier that involves guessing — switched off entirely.
export interface TargetSources {
  /// `.pdata` RUNTIME_FUNCTION starts.
  pdata: boolean;
  /// Module symbols: those the debug info marks as functions, plus those that only pass
  /// the code-sanity heuristic.
  symbols: boolean;
  /// The user's explicit list of addresses and symbol names.
  list: boolean;
}

export const TARGET_SOURCES: { key: keyof TargetSources; label: string; hint: string }[] = [
  { key: 'pdata', label: 'Exception directory', hint: '.pdata RUNTIME_FUNCTION (ELF: .eh_frame FDE) starts — the authoritative function table. No heuristics, and available even when the module has no symbols at all.' },
  { key: 'symbols', label: 'Symbols', hint: 'Module symbols: those the debug info marks as functions, plus those that pass a code-sanity check. Widest coverage, but that second group is a heuristic and can place a breakpoint on data.' },
  { key: 'list', label: 'List', hint: 'Your own addresses or symbol names, armed exactly as given — the code-sanity check is not applied to them.' },
];

/// Server-side names of the enabled enumeration tiers. Empty means nothing is
/// enumerated, leaving the custom list (if enabled) to supply every target.
function enabledSources(sources: TargetSources): string[] {
  const names: string[] = [];
  if (sources.pdata) names.push('pdata');
  if (sources.symbols) names.push('symbol', 'validated');
  return names;
}

interface CoverageHit {
  address: string; // hex "0x..."
  hit_count: number;
  first_hit_seq: number; // 1-based first-execution order across the run
  first_hit_us: number; // microseconds from run start to the first hit
  thread_ids: number[]; // distinct hitting threads, first-hit order
}

/// Per-address live coverage data joined into the table by the view.
export interface CoverageCount {
  count: number;
  seq: number;
  /// Microseconds from the start of the run to this address' first hit. Only
  /// the first hit is timed, so this is a point on the execution timeline —
  /// the gap between two functions is the difference of their values.
  us: number;
  tids: number[];
}

export type CoverageSortKey = 'address' | 'hits' | 'symbol' | 'order';

/// Fresh counts identical to the previous snapshot keep the old object so the
/// poll tick doesn't re-render (and re-sort) an unchanged table. seq (and the
/// timestamp stamped with it) is immutable once assigned and tids only grow, so
/// comparing count + seq + tids length is exact (a changed tid set always
/// changes its length).
function sameCounts(a: Record<string, CoverageCount>, b: Record<string, CoverageCount>): boolean {
  const aKeys = Object.keys(a);
  return aKeys.length === Object.keys(b).length && aKeys.every((k) => {
    const x = a[k], y = b[k];
    return y !== undefined && x.count === y.count && x.seq === y.seq && x.tids.length === y.tids.length;
  });
}

/**
 * Drives the server-side code-coverage engine: enumerate a module's functions,
 * arm silent coverage breakpoints, and poll live hit counts while the target
 * runs. `available` gates Start on the session being usable (paused/running/open);
 * `isLive` gates polling on the target actually executing.
 */
export function useCodeExplorer(
  sessionId: string | undefined,
  available: boolean,
  isLive: boolean,
  runId: number | undefined,
) {
  const run = useScanRun(sessionId, runId, available);
  // The armed function table (stable between polls) and the live address -> count map.
  const [functions, setFunctions] = useState<CoverageFn[]>([]);
  const [counts, setCounts] = useState<Record<string, CoverageCount>>({});
  const [active, setActive] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Short name of the module the current table was armed on (the selection can
  // change after a scan; the table keeps describing what was actually armed).
  const [armedModule, setArmedModule] = useState('');

  // Controls
  const [selectedModule, setSelectedModule] = useState<string | null>(null); // module full name
  const [hitLimit, setHitLimit] = useState('1');
  const [targetSources, setTargetSources] = useState<TargetSources>({
    pdata: true, symbols: true, list: false,
  });
  // Raw text of the custom list, kept as typed so the dialog round-trips
  // exactly what was pasted; split into entries only at scan time.
  const [customList, setCustomList] = useState('');
  // Custom entries that named nothing, surfaced so a typo isn't silent.
  const [unresolved, setUnresolved] = useState<string[]>([]);

  // View state (client-side filter/sort over the in-memory table)
  const [filter, setFilter] = useState('');
  const [sortKey, setSortKey] = useState<CoverageSortKey>('order');
  const [sortAsc, setSortAsc] = useState(true); // order: first executed first by default
  const [hitOnly, setHitOnly] = useState(true); // hide functions not reached yet

  // Whether the current source selection would arm anything: any enumeration
  // tier on, or the list on with at least one entry. The single owner of this
  // condition — the view binds Start's disabled state to it, `start` reuses it.
  const hasTargets = useMemo(
    () => enabledSources(targetSources).length > 0
      || (targetSources.list && customEntryLines(customList).length > 0),
    [targetSources, customList],
  );

  const poll = useCallback(async () => {
    if (!run.current()) return;
    try {
      const hits = await invoke<CoverageHit[]>('get_code_coverage', { sessionId, runId });
      if (!run.current()) return;
      setCounts((prev) => {
        const map: Record<string, CoverageCount> = {};
        for (const h of hits) {
          map[h.address] = { count: h.hit_count, seq: h.first_hit_seq, us: h.first_hit_us, tids: h.thread_ids };
        }
        return sameCounts(prev, map) ? prev : map;
      });
    } catch {
      // Transient (e.g. the process resumed between poll calls); keep the last
      // snapshot and try again on the next tick.
    }
  }, [sessionId, runId, run]);

  // Poll live counts on the shared cadence while coverage is armed and the
  // target runs; refresh once more on the Running -> Paused transition so a
  // pause snapshots the final counts.
  useLiveRefresh(sessionId, active && isLive, () => {
    if (active) poll();
  });

  const start = useCallback(async () => {
    if (!run.current() || !selectedModule) return;
    const limit = parseInt(hitLimit, 10);
    if (isNaN(limit) || limit < 0) {
      setError('Hit limit must be 0 or greater');
      return;
    }
    const sources = enabledSources(targetSources);
    const entries = targetSources.list ? customEntryLines(customList) : [];
    if (sources.length === 0 && entries.length === 0) {
      setError(targetSources.list
        ? 'Add at least one address or symbol name to the list'
        : 'Enable at least one target source');
      return;
    }
    setIsStarting(true);
    setError(null);
    setCounts({});
    setUnresolved([]);
    try {
      const result = await invoke<{ functions: CoverageFn[]; unresolved: string[] }>(
        'start_code_coverage',
        {
          sessionId,
          runId,
          moduleName: selectedModule,
          hitLimit: limit,
          sources,
          customEntries: entries,
        },
      );
      if (!run.current()) return;
      setFunctions(result.functions);
      setUnresolved(result.unresolved);
      setArmedModule(selectedModule);
      setActive(true);
      poll();
    } catch (e) {
      if (run.current()) setError(formatTauriError(e));
    } finally {
      if (run.current()) setIsStarting(false);
    }
  }, [sessionId, runId, run, selectedModule, hitLimit, targetSources, customList, poll]);

  const stop = useCallback(async () => {
    if (!run.current()) return;
    setActive(false);
    try {
      await invoke('stop_code_coverage', { sessionId, runId });
    } catch {
      /* best-effort: the session/process may already be gone */
    }
  }, [sessionId, runId, run]);

  // Keep the operator's setup. The armed rows and counts belong to one run,
  // even if the platform recycles the PID or the UI misses the Stopped edge.
  useLayoutEffect(() => {
    setFunctions([]);
    setCounts({});
    setActive(false);
    setIsStarting(false);
    setError(null);
    setArmedModule('');
    setUnresolved([]);
  }, [run]);

  // Reset everything when the session ends.
  useEffect(() => {
    if (!sessionId) {
      setSelectedModule(null);
      setHitLimit('1');
      setTargetSources({ pdata: true, symbols: true, list: false });
      setCustomList('');
      setFilter('');
      setSortKey('order');
      setSortAsc(true);
      setHitOnly(true);
    }
  }, [sessionId]);

  const toggleSort = useCallback((key: CoverageSortKey) => {
    // Sensible default direction per column: names A -> Z, execution order
    // first-hit first, counts high -> low.
    setSortAsc(sortKey === key ? !sortAsc : key === 'symbol' || key === 'order');
    setSortKey(key);
  }, [sortKey, sortAsc]);

  return {
    // State
    functions, counts, active, isStarting, error, armedModule, unresolved, hasTargets,
    selectedModule, hitLimit, targetSources, customList, filter, sortKey, sortAsc, hitOnly,
    // Setters
    setSelectedModule, setHitLimit, setTargetSources, setCustomList, setFilter, setHitOnly,
    // Actions
    start, stop, toggleSort,
  };
}
