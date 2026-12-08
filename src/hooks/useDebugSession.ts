import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { save as saveFileDialog } from '@tauri-apps/plugin-dialog';
import { toast } from 'sonner';
import { DebugSession, Module, ModuleSymbolStatus, PdbLoadResult, type PauseLocation, Thread, Symbol, hasUsableSymbols } from '@/contexts/SessionContext';
import { isProcessAvailable, isPausedSession, isTargetLive, canStopSession, formatTauriError, reportSessionError, sessionDisplayName, dumpMenuLabels } from '@/lib/sessionHelpers';
import { useDisplayStatus } from '@/hooks/useDisplayStatus';
import { usePlatform } from '@/hooks/usePlatform';
import { perfInvoke, perfSessionUpdate, perfStepIssued } from "@/lib/perf";

// The 1s live poll returns fresh arrays every tick even when nothing changed;
// keeping the previous reference when contents match stops every context
// consumer from re-rendering each second.
function sameModules(a: Module[], b: Module[]): boolean {
  return a.length === b.length && a.every((m, i) => m.base_address === b[i].base_address && m.name === b[i].name &&
    m.size === b[i].size && m.guest_scope === b[i].guest_scope);
}

function sameThreads(a: Thread[], b: Thread[]): boolean {
  return a.length === b.length && a.every((t, i) => {
    const other = b[i];
    return t.id === other.id
      && t.start_address === other.start_address
      && t.suspend_count === other.suspend_count
      && t.name === other.name
      && t.teb_address === other.teb_address
      && t.teb_architecture === other.teb_architecture
      && t.instruction_pointer === other.instruction_pointer
      && t.instruction_pointer_architecture === other.instruction_pointer_architecture
      && t.priority === other.priority
      && t.thread_state === other.thread_state
      && t.wait_reason === other.wait_reason
      && t.last_error === other.last_error
      && t.user_time_100ns === other.user_time_100ns
      && t.kernel_time_100ns === other.kernel_time_100ns
      && t.creation_time_filetime_100ns === other.creation_time_filetime_100ns
      && t.cpu_cycles === other.cpu_cycles;
  });
}

// `line_info` is deliberately not compared: line tables land one module at a
// time, and a fresh array for each would re-render every context consumer.
// Their state is carried separately (`lineTablesReadyKey`, `symbolActivity`).
function sameSymbolStatuses(a: ModuleSymbolStatus[], b: ModuleSymbolStatus[]): boolean {
  return a.length === b.length && a.every((s, i) =>
    s.base_address === b[i].base_address && s.module_path === b[i].module_path && s.status === b[i].status &&
    s.symbol_count === b[i].symbol_count && s.pdb_path === b[i].pdb_path && s.error === b[i].error);
}

type WorkSample = { id: number; age_ms: number };
type PolledSymbols = ModuleSymbolStatus & {
  symbol_jobs: number;
  oldest_symbol_job: WorkSample | null;
  line_job: WorkSample | null;
};
export type SymbolActivity = { kind: 'symbols' | 'line_tables'; count: number; startedAt: number };
type SampledActivity = SymbolActivity & { id: number };
const noSymbolActivity: SampledActivity[] = [];

function sampleActivity(rows: PolledSymbols[], now: number): SampledActivity[] {
  const samples: SampledActivity[] = [];
  for (const kind of ['symbols', 'line_tables'] as const) {
    let count = 0;
    let oldest: WorkSample | null = null;
    for (const row of rows) {
      const job = kind === 'symbols' ? row.oldest_symbol_job : row.line_job;
      if (!job) continue;
      count += kind === 'symbols' ? row.symbol_jobs : 1;
      if (!oldest || job.age_ms > oldest.age_ms || (job.age_ms === oldest.age_ms && job.id < oldest.id)) oldest = job;
    }
    if (oldest) samples.push({ kind, count, id: oldest.id, startedAt: now - oldest.age_ms });
  }
  return samples;
}

export function useDebugSession(sessionId: string | undefined) {
  const platform = usePlatform();
  const [session, setSession] = useState<DebugSession | null>(null);
  const managed = !!session?.linux_guest;
  const [isLoading, setIsLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<
    "go" | "stepIn" | "stepOut" | "stepOver" | "stop" | "restart" | "pause" | "detach" | "attach" | "dump" | null
  >(null);
  const [modules, setModules] = useState<Module[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  const moduleRequest = useRef(0);
  const symbolRequest = useRef<{ generation: number; dirty: boolean } | null>(null);
  // Advance before committing session events, not in a later effect: an IPC
  // response can arrive between the event and React's next render.
  const targetRef = useRef({
    sessionId,
    runId: undefined as number | undefined,
    canPollSymbols: false,
    processId: undefined as number | undefined,
    generation: 0,
    lastPause: null as PauseLocation | null,
    threadRequest: 0,
    sessionRevision: 0,
    status: undefined as DebugSession["status"] | undefined,
  });
  if (targetRef.current.sessionId !== sessionId) {
    targetRef.current = {
      sessionId,
      runId: undefined,
      canPollSymbols: false,
      processId: undefined,
      generation: targetRef.current.generation + 1,
      lastPause: null,
      threadRequest: 0,
      sessionRevision: 0,
      status: undefined,
    };
  }
  const [symbolStatuses, setSymbolStatuses] = useState<ModuleSymbolStatus[]>([]);
  // Line tables are parsed in the background, after the symbols. The key names
  // the modules whose table is ready (the source view asks again when it
  // changes). Activity counts workers separately from this cache state.
  const [lineTablesReadyKey, setLineTablesReadyKey] = useState('');
  const [activitySample, setActivitySample] = useState({ generation: -1, rows: noSymbolActivity });
  const symbolActivity = targetRef.current.generation === activitySample.generation ? activitySample.rows : noSymbolActivity;

  // Debounced display status - prevents UI flicker during quick stepping
  // operations. Shared with the header's active-session pill so both settle
  // together; see hooks/useDisplayStatus.ts.
  const displayStatus = useDisplayStatus(session?.status);

  const canStep = useMemo(() => displayStatus === "Paused", [displayStatus]);
  const canStop = useMemo(() => canStopSession(session?.status), [session]);
  const canStart = useMemo(() => {
    if (!session || typeof session.status !== "string") return false;
    return ["Stopped"].includes(session.status);
  }, [session]);

  const canPause = useMemo(() => {
    if (!session || typeof session.status !== "string") return false;
    // A run-only ("just launch") sandbox session has no debugger, so there is
    // nothing to break into — Pause doesn't apply even while it's Running.
    if (session.sandbox && !session.sandbox.debug) return false;
    return ["Running"].includes(session.status);
  }, [session]);

  // Detach is sent over the session's own connection from the paused debug loop,
  // so it's only available while paused.
  const canDetach = useMemo(() => isPausedSession(session?.status), [session]);
  // Minidumps are written from inside the paused debug loop as well.
  const canDump = useMemo(() => isPausedSession(session?.status), [session]);

  const loadModules = useCallback(async () => {
    if (!sessionId) return [];
    const generation = targetRef.current.generation;
    const request = ++moduleRequest.current;
    const current = () => targetRef.current.sessionId === sessionId && generation === targetRef.current.generation && request === moduleRequest.current;
    try {
      const mods = await perfInvoke<Module[]>("modules", "get_session_modules", { sessionId }, sessionId);
      if (!current()) return [];
      setModules(prev => sameModules(prev, mods) ? prev : mods);
      return mods;
    } catch (error) {
      if (!current()) return [];
      const errorMessage = `Failed to load modules: ${error}`;
      toast.error(errorMessage);
      console.error(errorMessage);
      return [];
    }
  }, [sessionId]);

  const loadThreads = useCallback(async () => {
    const target = targetRef.current;
    if (!sessionId || target.sessionId !== sessionId || target.processId == null) return [];
    const generation = target.generation;
    const request = ++target.threadRequest;
    const isCurrent = () => targetRef.current.sessionId === sessionId
      && targetRef.current.generation === generation
      && targetRef.current.processId === target.processId
      && targetRef.current.threadRequest === request;
    try {
      const thrs = await perfInvoke<Thread[]>("threads", "get_session_threads", { sessionId }, sessionId);
      if (!isCurrent()) return [];
      setThreads(prev => !isCurrent() || sameThreads(prev, thrs) ? prev : thrs);
      return thrs;
    } catch (error) {
      if (isCurrent()) reportSessionError("load threads", error, sessionId);
      return [];
    }
  }, [sessionId]);

  // At most one outstanding request per process. Lifecycle events invalidate
  // an in-flight sample and request a trailing refresh; timer ticks only join.
  const loadSymbolStatuses = useCallback(async (invalidate = true) => {
    const target = targetRef.current;
    const { generation, runId } = target;
    if (!sessionId || target.sessionId !== sessionId || !target.canPollSymbols || runId == null) return;
    if (symbolRequest.current?.generation === generation) {
      if (invalidate) symbolRequest.current.dirty = true;
      return;
    }
    const request = { generation, dirty: false };
    symbolRequest.current = request;
    const current = () => targetRef.current.generation === generation && targetRef.current.canPollSymbols;
    try {
      do {
        request.dirty = false;
        try {
          const statuses = await perfInvoke<PolledSymbols[]>("symbol_status", "get_session_symbol_status",
            { sessionId, runId, processId: target.processId }, sessionId);
          if (!current() || request.dirty) continue;
          const rows = sampleActivity(statuses, performance.now());
          setActivitySample(prev => !current() || (prev.generation === generation && prev.rows.length === rows.length &&
            prev.rows.every((r, i) => r.id === rows[i].id && r.count === rows[i].count)) ? prev : { generation, rows });
          setSymbolStatuses(prev => !current() || sameSymbolStatuses(prev, statuses) ? prev : statuses);
          setLineTablesReadyKey(statuses.filter(s => s.line_info === 'ready').map(s => s.base_address).sort().join(','));
        } catch {
          // Advisory only. Keep the last successful sample; the next tick retries.
        }
      } while (current() && request.dirty);
    } finally {
      if (symbolRequest.current === request) symbolRequest.current = null;
    }
  }, [sessionId]);

  const loadModulePdb = useCallback(async (baseAddress: string, pdbPath: string, force: boolean, guestScope?: string): Promise<PdbLoadResult> => {
    if (!sessionId) return { loaded: false };
    const result = await invoke<PdbLoadResult>("load_module_pdb", {
      sessionId,
      moduleBase: baseAddress,
      pdbPath,
      force,
      guestScope,
    });
    await loadSymbolStatuses();
    return result;
  }, [sessionId, loadSymbolStatuses]);

  const retryModuleSymbols = useCallback(async (baseAddress: string, guestScope?: string) => {
    if (!sessionId) return;
    await invoke("retry_module_symbols", { sessionId, moduleBase: baseAddress, guestScope });
    await loadSymbolStatuses();
  }, [sessionId, loadSymbolStatuses]);

  const unloadModuleSymbols = useCallback(async (baseAddress: string, guestScope?: string) => {
    if (!sessionId) return;
    try {
      await invoke("unload_module_symbols", { sessionId, moduleBase: baseAddress, guestScope });
      toast.success("Symbols unloaded");
    } catch (error) {
      const errorMessage = `Failed to unload symbols: ${formatTauriError(error)}`;
      toast.error(errorMessage);
      console.error(errorMessage);
    }
    await loadSymbolStatuses();
  }, [sessionId, loadSymbolStatuses]);

  // Identity of the set of modules whose symbols are usable (PDB or export
  // fallback). Consumers refresh symbol-derived views (e.g. disassembly) when
  // it changes so raw addresses upgrade to symbol names as background
  // downloads land. The status is part of each entry so an exports_only →
  // loaded upgrade at an unchanged base still triggers a refresh. A line table
  // landing is deliberately not part of it: only the source view waits for
  // that (`lineTablesReadyKey`), and folding it in here would reload every
  // disassembly and hex view for nothing.
  const symbolStates = useMemo(() => {
    const states = new Map<string, string>();
    for (const s of symbolStatuses) {
      if (hasUsableSymbols(s.status)) {
        states.set(`0x${BigInt(s.base_address).toString(16)}`, `${s.status}:${s.symbol_count ?? 0}:${s.pdb_path ?? ""}`);
      }
    }
    return states;
  }, [symbolStatuses]);
  const symbolsRefreshKey = useMemo(() => JSON.stringify([...symbolStates].sort(([a], [b]) => a.localeCompare(b))), [symbolStates]);

  const searchSymbols = useCallback(async (pattern: string, limit?: number): Promise<Symbol[]> => {
    if (!sessionId) return [];

    // Create a promise that will resolve when we receive the symbols-updated event
    return new Promise(async (resolve) => {
      let settled = false;

      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        unlisten();
        unlistenError();
      };

      // Generous: a broad pattern can return the panel's full 10k-symbol limit,
      // which is a megabyte or two of JSON crossing core -> Tauri -> webview.
      const timeout = setTimeout(() => {
        console.warn('Symbol search timed out for pattern:', pattern);
        cleanup();
        resolve([]);
      }, 30000);

      // Set up one-time listener for the response
      const unlisten = await listen<{ session_id: string; pattern: string; symbols: Symbol[] }>(
        'symbols-updated',
        (event) => {
          if (event.payload.session_id === sessionId && event.payload.pattern === pattern) {
            cleanup();
            resolve(event.payload.symbols);
          }
        }
      );

      // Also listen for errors
      const unlistenError = await listen<{ session_id: string; pattern: string; error: string }>(
        'symbols-error',
        (event) => {
          if (event.payload.session_id === sessionId && event.payload.pattern === pattern) {
            cleanup();
            console.error(`Symbol search error: ${event.payload.error}`);
            resolve([]);
          }
        }
      );

      try {
        await invoke("search_session_symbols", {
          sessionId,
          pattern,
          limit: limit || 30
        });
      } catch (error) {
        cleanup();
        const errorMessage = `Failed to search symbols: ${error}`;
        toast.error(errorMessage);
        console.error(errorMessage);
        resolve([]);
      }
    });
  }, [sessionId]);

  const handleSessionUpdate = useCallback((newSession: DebugSession) => {
    if (newSession.id !== sessionId || targetRef.current.sessionId !== sessionId) return;
    const target = targetRef.current;
    if (newSession.snapshot_revision <= target.sessionRevision) return;
    const processId = isProcessAvailable(newSession.status)
      ? newSession.current_event?.process_id ?? newSession.attach_pid ?? undefined
      : undefined;
    target.sessionRevision = newSession.snapshot_revision;
    target.canPollSymbols = isProcessAvailable(newSession.status) && !(newSession.sandbox && !newSession.sandbox.debug);
    if (target.runId !== newSession.run_id || target.processId !== processId ||
      isProcessAvailable(target.status) !== isProcessAvailable(newSession.status)) {
      target.runId = newSession.run_id;
      target.generation++;
      target.threadRequest++;
      target.processId = processId;
      target.lastPause = null;
      setSymbolStatuses([]);
      setLineTablesReadyKey('');
      setThreads([]);
    } else if (target.status !== newSession.status) {
      // Counts include the debug freeze on Windows. Neither that count nor a
      // stopped IP sample remains valid across a pause/resume transition.
      target.threadRequest++;
      setThreads(previous => previous.map(thread => ({
        ...thread,
        suspend_count: null,
        instruction_pointer: null,
        instruction_pointer_architecture: null,
      })));
    }
    target.status = newSession.status;
    // Keep both exact addresses across resume; the graph retains its function
    // without claiming either instruction is still current while running.
    if (isPausedSession(newSession.status)) {
      const event = newSession.current_event;
      const context = event?.context;
      const eventThread = event && (newSession.selected_thread_id == null || newSession.selected_thread_id === event.thread_id);
      target.lastPause = {
        pc: context ? BigInt(context.arch === "X64" ? context.rip : context.arch === "X86" ? context.eip : context.pc) : null,
        stop: eventThread && newSession.stop_address != null ? BigInt(newSession.stop_address) : null,
      };
    }
    // Before React sees it: the pause must be on record when the views commit.
    perfSessionUpdate(newSession);
    setSession(newSession);
    setIsLoading(false);
    // Persist latest exception code so settings page can pre-populate new rules
    const exc = newSession.current_event;
    if (exc?.event_type === "Exception" && exc.exception_code != null) {
      localStorage.setItem("joybug_last_exception_code", String(exc.exception_code));
    }
  }, [sessionId]);

  useEffect(() => {
    // Track fetch ordering to prevent stale responses from overwriting fresh data.
    // Each fetch increments the counter; only the latest fetch applies its result.
    let fetchSeq = 0;
    let active = true;
    const clearSession = () => {
      const target = targetRef.current;
      target.generation++;
      target.threadRequest++;
      target.processId = undefined;
      target.canPollSymbols = false;
      target.lastPause = null;
      setThreads([]);
      setSession(null);
      setIsLoading(false);
    };
    const fetchSession = async () => {
      if (!sessionId) return;
      const mySeq = ++fetchSeq;
      const revision = targetRef.current.sessionRevision;
      try {
        const result = await invoke<DebugSession | null>("get_debug_session", { sessionId });
        if (active && mySeq === fetchSeq) {
          if (result) handleSessionUpdate(result);
          else if (revision === targetRef.current.sessionRevision) clearSession();
        }
      } catch (error) {
        if (active && mySeq === fetchSeq && revision === targetRef.current.sessionRevision) {
          const errorMessage = `Failed to load session: ${error}`;
          toast.error(errorMessage);
          console.error(errorMessage);
          clearSession();
        }
      }
    };

    fetchSession();

    const listenToSessionUpdates = async () => {
      const unlisten = await listen<DebugSession>(
        "session-updated",
        (event) => {
          if (active && event.payload.id === sessionId) {
            handleSessionUpdate(event.payload);
          }
        }
      );
      // Re-fetch after listener is active to catch events that fired
      // between the initial fetch and listener setup
      if (active) fetchSession();
      return unlisten;
    };

    const unlistenPromise = listenToSessionUpdates();

    return () => {
      active = false;
      fetchSeq++;
      targetRef.current.generation++;
      targetRef.current.threadRequest++;
      unlistenPromise.then(unlisten => {
        if (unlisten) unlisten();
      });
    };
  }, [sessionId, handleSessionUpdate]);

  useEffect(() => {
    if (session?.id === sessionId && isProcessAvailable(session?.status)) {
      loadModules();
      loadThreads();
      loadSymbolStatuses();
    } else {
      setModules([]);
      setThreads([]);
      setSymbolStatuses([]);
      setLineTablesReadyKey('');
    }
  }, [sessionId, session?.id, session?.run_id, session?.current_event?.process_id, session?.attach_pid, session?.status, loadModules, loadThreads, loadSymbolStatuses]);

  // Poll modules/threads while the target runs live (Running or non-invasive
  // Open): thread/module churn produces no status transition to re-trigger the
  // effect above, and in Open mode no dll events arrive at all.
  //
  // Also re-read the session status here as a self-heal: a `session-updated`
  // event (e.g. the transition to Paused) can be missed if it fires during the
  // listener-registration window, and a paused session emits no further status
  // events — which would leave the UI stuck on "Running" until an unrelated
  // action forced a refetch. Re-reading the session catches that within a
  // second; the effect stops as soon as the status is no longer live.
  useEffect(() => {
    if (!isTargetLive(session?.status)) return;
    let active = true;
    const interval = setInterval(() => {
      loadModules();
      loadThreads();
      if (sessionId) {
        const generation = targetRef.current.generation;
        const revision = targetRef.current.sessionRevision;
        invoke<DebugSession>("get_debug_session", { sessionId })
          .then((s) => {
            // Commit ONLY the transition the self-heal exists for: live → not
            // live. An unconditional commit would hand React a fresh session
            // object every second (re-rendering every consumer and re-firing
            // object-identity effects); and a stale still-"Running" response
            // arriving after a real `session-updated` Paused event must never
            // overwrite it — this direction check makes that impossible.
            if (active && targetRef.current.sessionId === sessionId
              && targetRef.current.generation === generation
              && targetRef.current.sessionRevision === revision
              && s && !isTargetLive(s.status)) handleSessionUpdate(s);
          })
          .catch(() => {});
      }
    }, 1000);
    return () => { active = false; clearInterval(interval); };
  }, [session?.status, sessionId, loadModules, loadThreads, handleSessionUpdate]);

  // A second client or saved override may start a parse while already paused,
  // even over usable symbols. No panel event is required to discover it.
  const pollSymbols = session?.id === sessionId && isProcessAvailable(session?.status) && !(session?.sandbox && !session.sandbox.debug);
  useEffect(() => {
    if (!pollSymbols) return;
    const interval = setInterval(() => { void loadSymbolStatuses(false); }, 1000);
    return () => clearInterval(interval);
  }, [pollSymbols, loadSymbolStatuses]);

  // A source lookup that found its module's line table still unparsed has just
  // started the parse (in the background, in the debug server). Re-read the
  // statuses so the poll above sees the table loading and follows it to
  // `ready` — which is what brings the answer to the views that asked.
  useEffect(() => {
    if (!sessionId) return;
    const unlisten = listen<{ session_id: string; pending?: boolean }>('source-line-resolved', (event) => {
      if (event.payload.session_id === sessionId && event.payload.pending) loadSymbolStatuses();
    });
    return () => { void unlisten.then((fn) => fn()); };
  }, [sessionId, loadSymbolStatuses]);

  // Invalidate before a replacement at the same base can satisfy a view's
  // cache. Ignore any older inventory response that might re-add this token.
  useEffect(() => {
    if (!managed || !sessionId) return;
    let alive = true;
    const unlisten = listen<{ session_id: string; scope: string }>("guest-module-unloaded", ({payload}) => {
      if (!alive || payload.session_id !== sessionId) return;
      moduleRequest.current++;
      setModules(previous => previous.filter(module => module.guest_scope !== payload.scope));
      void loadModules();
      void loadSymbolStatuses();
    });
    return () => { alive = false; void unlisten.then(fn => fn()); };
  }, [sessionId, managed, loadModules, loadSymbolStatuses]);

  // Listen for dll load/unload targeted events to refresh modules quickly
  useEffect(() => {
    if (!sessionId) return;
    let unlistenUnload: (() => void) | undefined;
    let unlistenLoad: (() => void) | undefined;
    const attach = async () => {
      unlistenUnload = await listen<{ session_id: string; pid: number; tid: number; base_of_dll: number; dll_name?: string }>(
        "dll-unloaded",
        async (event) => {
          if (event.payload.session_id !== sessionId) return;
          await Promise.all([loadModules(), loadSymbolStatuses()]);
        }
      );
      unlistenLoad = await listen<{ session_id: string; pid: number; tid: number; dll_name: string; base_of_dll: number; size_of_dll?: number }>(
        "dll-loaded",
        async (event) => {
          if (event.payload.session_id !== sessionId) return;
          await Promise.all([loadModules(), loadSymbolStatuses()]);
        }
      );
    };
    attach();
    return () => {
      if (unlistenUnload) unlistenUnload();
      if (unlistenLoad) unlistenLoad();
    };
  }, [sessionId, loadModules, loadSymbolStatuses]);

  const handleGo = useCallback(async () => {
    if (!sessionId || !canStep) return;
    setBusyAction("go");
    try {
      await invoke("step_debug_session", { sessionId });
    } catch (error) {
      const errorMessage = `Failed to step session: ${error}`;
      toast.error(errorMessage);
      console.error(errorMessage);
    } finally {
      setBusyAction(null);
    }
  }, [sessionId, canStep]);

  const handleGoPassException = useCallback(async () => {
    if (!sessionId || !canStep) return;
    setBusyAction("go");
    try {
      await invoke("step_pass_exception", { sessionId });
    } catch (error) {
      const errorMessage = `Failed to pass exception: ${error}`;
      toast.error(errorMessage);
      console.error(errorMessage);
    } finally {
      setBusyAction(null);
    }
  }, [sessionId, canStep]);

  const handleStepIn = useCallback(async () => {
    if (!sessionId || !canStep) return;
    setBusyAction("stepIn");
    try {
      perfStepIssued(sessionId);
      await invoke("step_in_debug_session", { sessionId });
      // The session-updated event will refresh the state
    } catch (error) {
      const errorMessage = `Failed to step in session: ${error}`;
      toast.error(errorMessage);
      console.error(errorMessage);
    } finally {
      setBusyAction(null);
    }
  }, [sessionId, canStep]);

  const handleStepOut = useCallback(async () => {
    if (!sessionId || !canStep) return;
    setBusyAction("stepOut");
    try {
      perfStepIssued(sessionId);
      await invoke("step_out_debug_session", { sessionId });
    } catch (error) {
      const errorMessage = `Failed to step out session: ${error}`;
      toast.error(errorMessage);
      console.error(errorMessage);
    } finally {
      setBusyAction(null);
    }
  }, [sessionId, canStep]);

  const handleStepOver = useCallback(async () => {
    if (!sessionId || !canStep) return;
    setBusyAction("stepOver");
    try {
      perfStepIssued(sessionId);
      await invoke("step_over_debug_session", { sessionId });
    } catch (error) {
      const errorMessage = `Failed to step over session: ${error}`;
      toast.error(errorMessage);
      console.error(errorMessage);
    } finally {
      setBusyAction(null);
    }
  }, [sessionId, canStep]);

  const handleStart = useCallback(async () => {
    if (!sessionId || !canStart) return;
    try {
      await invoke("start_debug_session", { sessionId });
      toast.success("Debug session started");
    } catch (error) {
      const errorMessage = `Failed to start session: ${error}`;
      toast.error(errorMessage);
      console.error(errorMessage);
    }
  }, [sessionId, canStart]);

  const handleStop = useCallback(async () => {
    if (!sessionId || !canStop) return;
    setBusyAction("stop");
    try {
      // Guest Stop retires the complete attempt (including its owner lease);
      // a one-off terminate signal alone isn't the run-lifecycle operation.
      if (session?.status === "Running" && !session.linux_guest) {
        await invoke("terminate_debug_session", { sessionId });
        toast.success("Terminate signal sent");
      } else {
        await invoke("stop_debug_session", { sessionId });
        toast.success("Debug session stopped");
      }
    } catch (error) {
      const errorMessage = `Failed to stop session: ${error}`;
      toast.error(errorMessage);
      console.error(errorMessage);
    } finally {
      setBusyAction(null);
    }
  }, [sessionId, canStop, session]);

  // Restart = stop + start, orchestrated by the backend (it waits for the old
  // debug loop to unwind before starting the new run).
  const handleRestart = useCallback(async () => {
    if (!sessionId || !canStop) return;
    setBusyAction("restart");
    targetRef.current.generation++;
    targetRef.current.threadRequest++;
    targetRef.current.processId = undefined;
    targetRef.current.lastPause = null;
    setThreads([]);
    const generation = targetRef.current.generation;
    try {
      await invoke("restart_debug_session", { sessionId });
      toast.success("Restarting session…");
    } catch (error) {
      const errorMessage = `Failed to restart session: ${formatTauriError(error)}`;
      toast.error(errorMessage);
      console.error(errorMessage);
      if (targetRef.current.sessionId === sessionId && targetRef.current.generation === generation) {
        try {
          const current = await invoke<DebugSession>("get_debug_session", { sessionId });
          if (targetRef.current.sessionId === sessionId && targetRef.current.generation === generation) {
            handleSessionUpdate(current);
          }
        } catch (refreshError) {
          reportSessionError("refresh session", refreshError, sessionId);
        }
      }
    } finally {
      setBusyAction(null);
    }
  }, [sessionId, canStop, handleSessionUpdate]);

  const handlePause = useCallback(async () => {
    if (!sessionId || !canPause) return;
    setBusyAction("pause");
    try {
      await invoke("pause_debug_session", { sessionId });
      toast.success("Pause signal sent");
    } catch (error) {
      const errorMessage = `Failed to pause session: ${error}`;
      toast.error(errorMessage);
      console.error(errorMessage);
    } finally {
      setBusyAction(null);
    }
  }, [sessionId, canPause]);

  const handleDetach = useCallback(async () => {
    if (!sessionId || !canDetach) return;
    setBusyAction("detach");
    try {
      await invoke("detach_debug_session", { sessionId });
      toast.success("Detached — target left running");
    } catch (error) {
      const errorMessage = `Failed to detach: ${error}`;
      toast.error(errorMessage);
      console.error(errorMessage);
    } finally {
      setBusyAction(null);
    }
  }, [sessionId, canDetach]);

  // Managed paths come only from the guest path dialog. Never use the native
  // picker (or suggest a desktop path) when writing through a guest server.
  const handleCreateDump = useCallback(async (fullMemory: boolean, guestPath?: string) => {
    if (!sessionId || !session || !canDump) return;
    let path = guestPath;
    if (!session.linux_guest) {
      const stem = sessionDisplayName(session).replace(/[<>:"/\\|?*]+/g, "_");
      const suffix = fullMemory ? "-full" : "";
      const dump = dumpMenuLabels(platform.os);
      try {
        path = (await saveFileDialog({
          defaultPath: `${stem}${suffix}.${dump.extension}`,
          filters: [{ name: dump.filterName, extensions: [dump.extension] }, { name: "All Files", extensions: ["*"] }],
        })) ?? undefined;
      } catch (error) {
        toast.error(`Failed to open save dialog: ${formatTauriError(error)}`);
        return;
      }
    }
    if (!path) return;
    setBusyAction("dump");
    try {
      await invoke("write_minidump", { sessionId, path, fullMemory });
    } catch (error) {
      toast.error(`Failed to create dump: ${formatTauriError(error)}`);
    } finally {
      setBusyAction(null);
    }
  }, [sessionId, session, canDump, platform.os]);

  // Promote a non-invasive Open session to a full attached debug session.
  const handleAttach = useCallback(async () => {
    if (!sessionId || session?.linux_guest || session?.status !== "Open") return;
    setBusyAction("attach");
    try {
      await invoke("attach_open_session", { sessionId });
      toast.success("Attaching to process…");
    } catch (error) {
      const errorMessage = `Failed to attach: ${error}`;
      toast.error(errorMessage);
      console.error(errorMessage);
    } finally {
      setBusyAction(null);
    }
  }, [sessionId, session?.status, session?.linux_guest]);

  return {
    session,
    processGeneration: targetRef.current.generation,
    lastPause: targetRef.current.lastPause,
    displayStatus,
    isLoading,
    busyAction,
    modules,
    threads,
    symbolStatuses,
    symbolActivity,
    symbolStates,
    symbolsRefreshKey,
    lineTablesReadyKey,
    loadModules,
    loadThreads,
    loadModulePdb,
    retryModuleSymbols,
    unloadModuleSymbols,
    searchSymbols,
    handleGo,
    handleGoPassException,
    handleStepIn,
    handleStepOut,
    handleStepOver,
    handleStop,
    handleStart,
    handleRestart,
    handlePause,
    handleDetach,
    handleCreateDump,
    handleAttach,
    canStep,
    canStop,
    canStart,
    canPause,
    canDetach,
    canDump,
  };
} 