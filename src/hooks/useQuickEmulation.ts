import { useState, useLayoutEffect, useRef, useCallback, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useLocalStorageState } from "./useLocalStorageState";
import { useDebugSettings } from "./useDebugSettings";
import { buildTraceSteps, indexTraceByAddress, type RowTrace } from "@/lib/emulationTrace";
import { reportSessionError } from "@/lib/sessionHelpers";

interface EmulationInstructionInfo {
  address: string;
  symbol: string | null;
  mnemonic: string;
  op_str: string;
}

interface MemorySnapshotEntry {
  address: string;
  data: number[];
}

export interface QuickEmulationResult {
  session_id: string;
  request_id: string | null;
  mode: string;
  final_pc: string | null;
  instructions_executed: number;
  stop_reason: string;
  emulation_time_us: number;
  pages_loaded: number | null;
  basic_blocks: string[];
  trace_text: string | null;
  trace_time_us: number | null;
  instruction_info: EmulationInstructionInfo[];
  stats_text: string;
  memory_snapshots: MemorySnapshotEntry[];
}

/** Footer trace granularity. `Calls` is a client-side view over an
 *  instruction trace (call/ret destinations), so it shares the
 *  `InstructionTrace` backend mode. */
export type TraceMode = "InstructionTrace" | "BasicBlock" | "Calls";
const TRACE_MODE_CYCLE: TraceMode[] = ["InstructionTrace", "BasicBlock", "Calls"];
export function backendTraceMode(mode: TraceMode): "InstructionTrace" | "BasicBlock" {
  return mode === "BasicBlock" ? "BasicBlock" : "InstructionTrace";
}

/** Runs one probe and resolves with its result. Hosts without a debug session
 *  (the PE viewer's process-less emulation) supply one; session hosts leave it
 *  unset and results arrive as `emulation-result` events instead. */
export type EmulationRunner = (mode: string, maxInstructions: number, requestId: string) => Promise<QuickEmulationResult>;

export interface QuickEmulationOptions {
  runner?: EmulationRunner;
  /** Backend identities, not selected-thread PC or debounced display state. */
  runId?: number;
  pauseId?: number;
  stopped?: boolean;
  /** Footer text while nothing has run yet. */
  idleHint?: string;
}

/** The three optional Quick Emulation probes, each switchable on its own. */
export type EmulationToggle = "module" | "syscall" | "instructions";
export type EmulationToggles = Record<EmulationToggle, boolean>;

/** What the always-on lightning run did, shaped for the disassembly rows. */
export interface LightningTrace {
  byAddress: Map<string, RowTrace>;
  /** Where emulation stopped (uppercase hex) — the instruction that would run next. */
  finalPc: string | null;
}

export interface QuickEmulationState {
  syscallResult: QuickEmulationResult | null;
  moduleResult: QuickEmulationResult | null;
  traceResult: QuickEmulationResult | null;
  lightning: LightningTrace | null;
  toggles: EmulationToggles;
  setToggle: (name: EmulationToggle, on: boolean) => void;
  /** The always-on lightning run can be switched off per user (…-menu). */
  lightningEnabled: boolean;
  setLightningEnabled: (on: boolean) => void;
  traceMode: TraceMode;
  maxInstructions: number;
  setMaxInstructions: (value: number) => void;
  isLoading: boolean;
  toggleTraceMode: () => void;
  /** Footer text while nothing has run yet (file hosts have no pause to wait for). */
  idleHint?: string;
}

// Emulation fires only after the view settles at a location — long enough
// that active stepping (and the disassembly refresh each step triggers) never
// races it. Emulation is a "what happens if I sit here" tool; firing it 150ms
// after every step both wasted work mid-stepping and competed with the post-step
// disassembly render. Each real pause (or offline origin change) restarts it.
const DEBOUNCE_MS = 400;
const MAX_INSTRUCTIONS_KEY = "assembly-quick-emulation-max-instructions";
const TOGGLES_KEY = "assembly-quick-emulation-toggles";
/** Lightning off-switch. Also what the e2e fixture sets (as `"true"`, which
 *  parses to boolean `true`) so the per-pause run costs nothing in specs that
 *  don't test it. */
const LIGHTNING_DISABLED_KEY = "assembly-lightning-disabled";
const DEFAULT_MAX_INSTRUCTIONS = 10000;
const DEFAULT_TOGGLES: EmulationToggles = { module: false, syscall: false, instructions: false };

type Probe = "lightning" | "syscall" | "module" | "trace";
type LiveScope = { session_id: string; run_id: number; pause_id: number };

export function useQuickEmulation(
  sessionId: string | undefined,
  isPaused: boolean | undefined,
  pcAddress?: bigint,
  // Whether the always-on probes may auto-fire on each pause/step. Off for
  // sandbox (and other high-latency remote) sessions, where emulation is
  // server-side work reached over a slow TCP link — auto-firing it stalled every
  // step by ~8s. Manual toggles still fire once, user-initiated.
  autoEmulate: boolean = true,
  options: QuickEmulationOptions = {},
): QuickEmulationState {
  const { runner, idleHint, runId, pauseId, stopped = false } = options;
  // The runner may change identity with its origin (the PE viewer rebuilds it
  // per "Emulate from here"); probes always call the latest one.
  const runnerRef = useRef(runner);
  runnerRef.current = runner;
  const [syscallResult, setSyscallResult] = useState<QuickEmulationResult | null>(null);
  const [moduleResult, setModuleResult] = useState<QuickEmulationResult | null>(null);
  const [traceResult, setTraceResult] = useState<QuickEmulationResult | null>(null);
  const [lightningResult, setLightningResult] = useState<QuickEmulationResult | null>(null);
  const [traceMode, setTraceMode] = useState<TraceMode>("InstructionTrace");
  const [maxInstructions, setMaxInstructionsPersisted] = useLocalStorageState(MAX_INSTRUCTIONS_KEY, DEFAULT_MAX_INSTRUCTIONS);
  const [storedToggles, setStoredToggles] = useLocalStorageState<Partial<EmulationToggles>>(TOGGLES_KEY, DEFAULT_TOGGLES);
  const toggles = useMemo<EmulationToggles>(() => ({ ...DEFAULT_TOGGLES, ...storedToggles }), [storedToggles]);
  const [lightningDisabled, setLightningDisabled] = useLocalStorageState<boolean>(LIGHTNING_DISABLED_KEY, false);
  const lightningEnabled = !lightningDisabled;
  const lightningEnabledRef = useRef(lightningEnabled);
  lightningEnabledRef.current = lightningEnabled;
  const [isLoading, setIsLoading] = useState(false);
  const { settings } = useDebugSettings();
  const lightningInstructions = Math.max(1, settings.lightning_instructions || 100);

  const pending = useRef(new Map<Probe, string>());
  const subscribed = useRef<Promise<boolean> | null>(null);
  const maxInstructionsRef = useRef(maxInstructions);
  const lightningInstructionsRef = useRef(lightningInstructions);
  lightningInstructionsRef.current = lightningInstructions;
  const togglesRef = useRef(toggles);
  togglesRef.current = toggles;
  const traceModeRef = useRef(traceMode);
  traceModeRef.current = traceMode;

  // Replacements occupy only their own slot. Neither their older reply nor
  // another probe's terminal event can clear the spinner or publish a trace.
  const finish = useCallback((requestId: string | null) => {
    for (const [probe, id] of pending.current) {
      if (id === requestId) {
        pending.current.delete(probe);
        setIsLoading(!runnerRef.current && pending.current.size > 0);
        return probe;
      }
    }
  }, []);

  const handleResult = useCallback((payload: QuickEmulationResult) => {
    switch (finish(payload.request_id)) {
      case "lightning": setLightningResult(payload); break;
      case "syscall": setSyscallResult(payload); break;
      case "module": setModuleResult(payload); break;
      case "trace": setTraceResult(payload); break;
    }
  }, [finish]);

  const fireProbes = useCallback((probes: Probe[]) => {
    if (!sessionId || !isPaused || stopped || probes.length === 0) return;
    if (!runnerRef.current && (runId === undefined || pauseId === undefined)) return;
    setIsLoading(true);

    const send = async (probe: Probe, mode: string, maxInstructions: number) => {
      const requestId = `quick-${probe}-${crypto.randomUUID()}`;
      pending.current.set(probe, requestId);
      const run = runnerRef.current;
      try {
        if (run) {
          handleResult(await run(mode, maxInstructions, requestId));
        } else {
          if (!await subscribed.current) { finish(requestId); return; }
          if (pending.current.get(probe) !== requestId) return;
          const accepted = await invoke<boolean>("request_emulation", {
            sessionId, runId, pauseId, maxInstructions, mode, requestId,
          });
          if (!accepted) finish(requestId); // Stop or a newer pause beat admission.
        }
      } catch (error) {
        if (finish(requestId) && !run) reportSessionError("emulate", error, sessionId);
      }
    };

    for (const probe of probes) {
      switch (probe) {
        case "lightning": send(probe, "InstructionTrace", lightningInstructionsRef.current); break;
        case "syscall": send(probe, "Syscall", maxInstructionsRef.current); break;
        case "module": send(probe, "ModuleTransition", maxInstructionsRef.current); break;
        case "trace": send(probe, backendTraceMode(traceModeRef.current), maxInstructionsRef.current); break;
      }
    }
  }, [sessionId, isPaused, stopped, runId, pauseId, handleResult, finish]);

  const enabledProbes = useCallback((): Probe[] => {
    const t = togglesRef.current;
    const probes: Probe[] = [];
    if (lightningEnabledRef.current) probes.push("lightning");
    if (t.syscall) probes.push("syscall");
    if (t.module) probes.push("module");
    if (t.instructions) probes.push("trace");
    return probes;
  }, []);

  const setMaxInstructions = useCallback((value: number) => {
    const clamped = Math.max(100, value);
    maxInstructionsRef.current = clamped;
    setMaxInstructionsPersisted(clamped);
  }, [setMaxInstructionsPersisted]);

  const scope = useRef({ sessionId, runId, pauseId, isPaused });
  useLayoutEffect(() => {
    scope.current = { sessionId, runId, pauseId, isPaused };
  }, [sessionId, runId, pauseId, isPaused]);

  useLayoutEffect(() => {
    pending.current.clear();
    setIsLoading(false);
    setSyscallResult(null);
    setModuleResult(null);
    setTraceResult(null);
    setLightningResult(null);
    return () => { pending.current.clear(); };
  }, [sessionId, runId, pauseId, isPaused]);

  const live = runId !== undefined;
  useLayoutEffect(() => {
    if (!live || !sessionId) return;
    let mounted = true;
    const matches = (event: LiveScope) => {
      const current = scope.current;
      // Stop gates admission, not publication. The backend retires only the
      // losing IDs; a previously committed sibling can arrive after Stop.
      return mounted && current.isPaused && current.sessionId === event.session_id
        && current.runId === event.run_id && current.pauseId === event.pause_id;
    };
    const listeners = [
      listen<QuickEmulationResult & LiveScope>("emulation-result", ({ payload }) => {
        if (matches(payload)) handleResult(payload);
      }),
      listen<LiveScope & { request_id: string; error: string }>("emulation-error", ({ payload }) => {
        if (matches(payload) && finish(payload.request_id)) reportSessionError("emulate", payload.error, sessionId);
      }),
      listen<LiveScope & { request_id: string }>("emulation-cancelled", ({ payload }) => {
        if (matches(payload)) finish(payload.request_id);
      }),
    ];
    subscribed.current = Promise.all(listeners).then(() => true, error => {
      if (mounted) reportSessionError("subscribe to emulation results", error, sessionId);
      return false;
    });
    return () => {
      mounted = false;
      subscribed.current = null;
      for (const listener of listeners) void listener.then(unlisten => unlisten(), () => {});
    };
  }, [sessionId, live, handleResult, finish]);

  useLayoutEffect(() => {
    if (!isPaused || !sessionId || !autoEmulate || stopped) return;
    const timer = setTimeout(() => fireProbes(enabledProbes()), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [isPaused, sessionId, pcAddress, autoEmulate, stopped, fireProbes, enabledProbes, maxInstructions, lightningInstructions]);

  // Flipping a toggle off discards its result in the same render batch so the
  // footer clears instantly; flipping it on fires only that probe right away.
  const setToggle = useCallback((name: EmulationToggle, on: boolean) => {
    setStoredToggles((prev) => ({ ...DEFAULT_TOGGLES, ...prev, [name]: on }));
    togglesRef.current = { ...togglesRef.current, [name]: on };
    if (!on) {
      pending.current.delete(name === "instructions" ? "trace" : name);
      setIsLoading(pending.current.size > 0);
      if (name === "syscall") setSyscallResult(null);
      if (name === "module") setModuleResult(null);
      if (name === "instructions") setTraceResult(null);
      return;
    }
    if (sessionId && isPaused) {
      fireProbes([name === "instructions" ? "trace" : name]);
    }
  }, [setStoredToggles, sessionId, isPaused, fireProbes]);

  const toggleTraceMode = useCallback(() => {
    const next = TRACE_MODE_CYCLE[(TRACE_MODE_CYCLE.indexOf(traceMode) + 1) % TRACE_MODE_CYCLE.length];
    const backendChanged = backendTraceMode(next) !== backendTraceMode(traceMode);
    setTraceMode(next);
    traceModeRef.current = next;
    // Only a backend-mode change invalidates the current trace; Calls is a
    // view over the same instruction trace.
    if (backendChanged && sessionId && isPaused && togglesRef.current.instructions) {
      setTraceResult(null);
      fireProbes(["trace"]);
    }
  }, [traceMode, sessionId, isPaused, fireProbes]);

  // Switching lightning off drops its annotations in the same render; on
  // fires just that probe.
  const setLightningEnabled = useCallback((on: boolean) => {
    setLightningDisabled(!on);
    lightningEnabledRef.current = on;
    if (!on) {
      pending.current.delete("lightning");
      setIsLoading(pending.current.size > 0);
      setLightningResult(null);
    } else if (sessionId && isPaused) {
      fireProbes(["lightning"]);
    }
  }, [setLightningDisabled, sessionId, isPaused, fireProbes]);

  // The lightning run, indexed by address for the disassembly rows.
  const lightning = useMemo<LightningTrace | null>(() => {
    if (!lightningResult) return null;
    return {
      byAddress: indexTraceByAddress(buildTraceSteps(lightningResult)),
      finalPc: lightningResult.final_pc ? lightningResult.final_pc.toUpperCase() : null,
    };
  }, [lightningResult]);

  // Stable identity so memoized consumers (EmulationQuickView) can bail out.
  return useMemo(() => ({
    syscallResult,
    moduleResult,
    traceResult,
    lightning,
    toggles,
    setToggle,
    lightningEnabled,
    setLightningEnabled,
    traceMode,
    maxInstructions,
    setMaxInstructions,
    isLoading,
    toggleTraceMode,
    idleHint,
  }), [syscallResult, moduleResult, traceResult, lightning, toggles, setToggle, lightningEnabled, setLightningEnabled, traceMode, maxInstructions, setMaxInstructions, isLoading, toggleTraceMode, idleHint]);
}
