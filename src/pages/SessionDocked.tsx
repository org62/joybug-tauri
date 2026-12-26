import React, { useRef, useMemo, useEffect, useState, useLayoutEffect } from "react";
import { SessionTargetContext, useSessionTarget } from "@/contexts/SessionTarget";
import { useParams, useNavigate } from "react-router-dom";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "@/components/ui/button";
import { SessionStatusBadge } from "@/components/session/SessionStatusBadge";
import { DisassemblyGraphTarget, type DisassemblyNavRequest, type MemoryNavRequest, NavigationChannel, memoryRegionsNavigation, sourceNavigation, panelFocus, peviewerModuleNavigation, typesNavigation } from "@/lib/navigationStore";
import {
  SESSION_TAB_DEFS, SESSION_TAB_CATEGORIES, SESSION_TAB_BY_ACTION, tabTitle, sessionTabDefFor, visibleSessionTabs,
  type SessionTabId,
} from "@/lib/sessionTabs";
import { appNavHistory } from "@/lib/navHistory";
import { useNavHistoryDock } from "@/hooks/useNavHistoryDock";
import type { ViewMode } from "@/lib/hexUtils";
import { ArrowLeft, AlertCircle } from "lucide-react";
import DockingLayout, { DockingLayoutRef } from "@/components/DockingLayout";
import { DebuggerDockingConfig } from "@/lib/dockingConfigs";
import { TabData } from "rc-dock";
import { SessionContext, SessionStatus } from "@/contexts/SessionContext";
import { isProcessAvailable, isPausedSession, isTargetLive, dumpMenuLabels } from "@/lib/sessionHelpers";
import { ContextAssemblyView } from "@/components/session/ContextAssemblyView";
import { ContextDisassemblyGraphView } from "@/components/session/ContextDisassemblyGraphView";
import { ContextSourceView } from "@/components/session/ContextSourceView";
import { ContextPseudocodeView } from "@/components/session/ContextPseudocodeView";
import { ContextDisassemblyHelpView } from "@/components/session/ContextDisassemblyHelpView";
import { InstructionHelpTarget } from "@/lib/instructionHelpTarget";
import { ContextRegisterView } from "@/components/session/ContextRegisterView";
import { ContextModulesView } from "@/components/session/ContextModulesView";
import { ContextThreadsView } from "@/components/session/ContextThreadsView";
import { ContextProcessHandlesView } from "@/components/session/ContextProcessHandlesView";
import { ContextCallStackView } from "@/components/session/ContextCallStackView";
import { ContextSymbolsView } from "@/components/session/ContextSymbolsView";
import { ContextTypesView } from "@/components/session/ContextTypesView";
import { ContextHexView } from "@/components/session/ContextHexView";
import { ContextMemoryRegionsView } from "@/components/session/ContextMemoryRegionsView";
import { ContextBreakpointsView } from "@/components/session/ContextBreakpointsView";
import { ContextPatchesView } from "@/components/session/ContextPatchesView";
import { ContextImagePatchesView } from "@/components/session/ContextImagePatchesView";
import { ContextBookmarksView } from "@/components/session/ContextBookmarksView";
import { ContextMemorySearchView } from "@/components/session/ContextMemorySearchView";
import { ContextMemoryScannerView } from "@/components/session/ContextMemoryScannerView";
import { ContextPointerScanView } from "@/components/session/ContextPointerScanView";
import { ContextStringsView } from "@/components/session/ContextStringsView";
import { ContextCodeExplorerView } from "@/components/session/ContextCodeExplorerView";
import { ContextModuleInfoView } from "@/components/session/ContextModuleInfoView";
import { ContextWatchpointAccessView } from "@/components/session/ContextWatchpointAccessView";
import { ContextEtwEventsView } from "@/components/session/ContextEtwEventsView";
import { useDebugSession } from "@/hooks/useDebugSession";
import { useBreakpoints } from "@/hooks/useBreakpoints";
import { useWatchpointTrace } from "@/hooks/useWatchpointTrace";
import { usePatches } from "@/hooks/usePatches";
import { useBookmarks } from "@/hooks/useBookmarks";
import { GuestPathDialog } from "@/components/session/GuestPathDialog";
import { SessionHeader } from "@/components/session/SessionHeader";
import { useKeybindingContext } from "@/contexts/KeybindingContext";
import { keyboardEventToChord } from "@/lib/keybindings";
import { useCommandPaletteContext } from "@/contexts/CommandPaletteContext";
import type { PaletteCommand } from "@/contexts/CommandPaletteContext";
import {
  Play, Square, Pause, ArrowDownToLine, CornerDownRight, ArrowUpFromLine, SkipForward,
  Plus, RotateCcw, Navigation, HardDriveDownload, FileDown,
} from "lucide-react";
import { usePerfRender } from "@/lib/perf";

export default function SessionDocked() {
  // Telemetry: what one update of the session view costs, every panel included.
  usePerfRender("session");
  const { sessionId } = useParams<{ sessionId: string }>();
  const navigate = useNavigate();
  const dockingRef = useRef<DockingLayoutRef>(null);
  const [isDockingReady, setIsDockingReady] = useState(false);

  const {
    session,
    processGeneration,
    lastPause,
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
    handleStepOver,
    handleStepOut,
    handleStop,
    handleStart,
    handleRestart,
    handlePause,
    handleDetach,
    handleCreateDump: createDump,
    handleAttach,
    canStep,
    canStop,
    canStart,
    canPause,
    canDetach,
    canDump,
  } = useDebugSession(sessionId);
  const platform = useSessionTarget(!!session?.linux_guest);
  const visibleTabs = useMemo(() => visibleSessionTabs(platform), [platform]);
  const allowsTab = React.useCallback((id: string) => {
    const def = sessionTabDefFor(id);
    return !!def && visibleTabs.includes(def);
  }, [visibleTabs]);

  // Function to sync window states with backend
  const syncWindowStates = async (activeTabIds: string[]) => {
    if (!sessionId) return;
    
    const isDisassemblyOpen = activeTabIds.includes("disassembly");
    const isRegistersOpen = activeTabIds.includes("registers");
    const isCallstackOpen = activeTabIds.includes("callstack");

    console.log("Syncing window states:", {
      sessionId,
      activeTabIds,
      disassembly: isDisassemblyOpen,
      registers: isRegistersOpen,
      callstack: isCallstackOpen
    });

    try {
      await Promise.all([
        invoke("update_window_state", {
          sessionId,
          windowType: "disassembly",
          isOpen: isDisassemblyOpen,
        }),
        invoke("update_window_state", {
          sessionId,
          windowType: "registers", 
          isOpen: isRegistersOpen,
        }),
        invoke("update_window_state", {
          sessionId,
          windowType: "callstack",
          isOpen: isCallstackOpen,
        }),
      ]);
    } catch (error) {
      console.error("Failed to sync window states:", error);
    }
  };

  // Handle tab changes (opens/closes)
  const handleTabsChanged = async (activeTabIds: string[]) => {
    // Mark docking as ready on first callback
    if (!isDockingReady) {
      setIsDockingReady(true);
    }
    await syncWindowStates(activeTabIds);
  };

  // Toggle (open ⇄ close) — only the Windows menu checkboxes still mean this.
  // onTabsChanged handles backend sync.
  const toggleTabWithBackendUpdate = React.useCallback((tabId: string) => {
    dockingRef.current?.toggleTab(tabId);
  }, []);

  // Quick navigation: activate the tab, opening it at its home if closed, and
  // never closing it. Used by the palette and every panel keyboard chord.
  // The focus request is only claimed by a view that registered its primary
  // input via usePanelFocus(tabId); for other tabs it's inert.
  const goToTab = React.useCallback((tabId: string) => {
    dockingRef.current?.showTab(tabId);
    panelFocus.request(tabId);
  }, []);

  // Where a tab lands when opened into a layout that lacks it: next to a tab
  // sharing its home (so it rejoins the group wherever the user dragged it),
  // else the home panel itself.
  const placement = React.useCallback((tabId: string) => {
    const def = sessionTabDefFor(tabId);
    if (!def) return undefined;
    return {
      homePanelId: def.home,
      minWidth: def.minWidth,
      siblingTabIds: SESSION_TAB_DEFS
        .filter((d) => d.home === def.home && d.id !== def.id)
        .map((d) => d.id),
    };
  }, []);

  // Simple reset function - onTabsChanged will handle backend sync
  const handleResetLayout = React.useCallback(() => {
    dockingRef.current?.resetLayout();
  }, []);

  // Close the currently focused dock tab
  const handleCloseActiveTab = React.useCallback(() => {
    dockingRef.current?.closeActiveTab();
  }, []);

  // Add a new memory tab
  const handleAddNewMemoryTab = React.useCallback(() => {
    dockingRef.current?.addTypedTab('memory', (tabId) => (
      <ContextHexView memoryViewId={tabId} />
    ));
  }, []);

  // A pending expression can outlive the tab it was sent to, not its process.
  const addressNavigation = useMemo(() => ({
    disassembly: new NavigationChannel<DisassemblyNavRequest>(),
    memory: new NavigationChannel<MemoryNavRequest>(),
  }), [sessionId, processGeneration]);

  // An open palette sub-input keeps the callback from when it opened. Reject
  // that callback before changing the dock or history if its process retired.
  const activeNavigation = useRef<typeof addressNavigation | null>(null);
  useLayoutEffect(() => {
    activeNavigation.current = addressNavigation;
    return () => { activeNavigation.current = null; };
  }, [addressNavigation]);

  // Navigate to disassembly at a specific address (from symbol click)
  const handleNavigateToDisassembly = React.useCallback((address: string) => {
    if (activeNavigation.current !== addressNavigation) return;
    const departedAddress = appNavHistory.disasmDepartureAddress();
    dockingRef.current?.showTab('disassembly');
    addressNavigation.disassembly.request({ address, departedAddress });
  }, [addressNavigation]);

  // Navigate to memory view at a specific address, reusing an existing tab if open.
  // initialViewMode is used only when creating a new tab (no existing memory tab).
  const navigateToMemoryTab = React.useCallback((address: string, initialViewMode?: ViewMode) => {
    if (activeNavigation.current !== addressNavigation) return;
    const dock = dockingRef.current;
    if (!dock) return;
    const existingMemoryTab = dock.getActiveTabs().find(id => id === 'memory' || id.startsWith('memory-'));
    if (existingMemoryTab) {
      dock.showTab(existingMemoryTab);
    } else {
      dock.addTypedTab('memory', (tabId) => (
        <ContextHexView memoryViewId={tabId} initialViewMode={initialViewMode} />
      ));
    }
    addressNavigation.memory.request({ address, selectLength: 1 });
  }, [addressNavigation]);

  const handleNavigateToMemory = React.useCallback((address: string) => {
    navigateToMemoryTab(address);
  }, [navigateToMemoryTab]);

  const handleNavigateToMemoryPointer = React.useCallback((address: string) => {
    navigateToMemoryTab(address, "pointer");
  }, [navigateToMemoryTab]);

  // Activate the Memory Regions tab and highlight the region containing the address.
  const handleNavigateToMemoryRegion = React.useCallback((address: string) => {
    dockingRef.current?.showTab('memory_regions');
    memoryRegionsNavigation.request(address);
  }, []);

  // Open the PE Viewer tab (singleton) and select a module in it.
  const handleOpenModuleInfo = React.useCallback((moduleBase: string) => {
    dockingRef.current?.showTab('peviewer');
    peviewerModuleNavigation.request(moduleBase);
  }, []);

  // Open the Access Trace panel (singleton) — focus it if already open.
  const handleOpenAccessTrace = React.useCallback(() => {
    dockingRef.current?.showTab('access_trace');
  }, []);

  // Open the Types tab with a named type overlaid on an address (e.g. a thread's TEB).
  const handleNavigateToType = React.useCallback((typeName: string, address: string) => {
    dockingRef.current?.showTab('types');
    typesNavigation.request({ typeName, address });
  }, []);

  // Initial state detection - sync when docking becomes ready
  useEffect(() => {
    if (!sessionId || !isDockingReady || !dockingRef.current) return;
    
    // Sync initial state immediately when docking is ready
    const activeTabIds = dockingRef.current.getActiveTabs();
    syncWindowStates(activeTabIds);
  }, [sessionId, isDockingReady]); // Trigger when docking becomes ready

  // Fallback: Check if docking is ready after layout updates
  useLayoutEffect(() => {
    if (!sessionId || isDockingReady || !dockingRef.current) return;
    
    // If docking ref is available but not marked as ready, sync now
    const activeTabIds = dockingRef.current.getActiveTabs();
    if (activeTabIds.length > 0 || dockingRef.current) {
      setIsDockingReady(true);
      syncWindowStates(activeTabIds);
    }
  }, [sessionId, isDockingReady]); // Check after each layout update

  // App-wide navigation history: dock controller + tab-switch recording.
  // Scoped by session id so another session's addresses are never restored
  // here. Leaving the page keeps the trail (back returns to it); a deleted
  // session is invalidated by the Debugger page.
  const { onTabSwitch } = useNavHistoryDock(dockingRef, { disasmTabId: "disassembly", scope: sessionId });

  // Hotkey handlers — chord-based lookup via keybinding context
  const { reverseLookup } = useKeybindingContext();
  const { registerCommands, setOpen, enterSubInput } = useCommandPaletteContext();

  const canPassException = canStep && isPausedSession(session?.status) && session?.current_event?.can_pass_exception === true;

  const isPaused = isPausedSession(displayStatus);
  // A "just launch" (run-only) sandbox session has no host-queryable process —
  // there is no in-guest server, so OOB memory/enumeration ops don't apply. Its
  // surface is the Sandbox Events tab + the sandbox viewer.
  const isRunOnlySandbox = !!session?.sandbox && !session.sandbox.debug;
  // Memory/enumeration ops work over OOB whenever a process is available: paused,
  // running (invasive), or a non-invasive Open session. They never need a pause.
  // The first snapshot on route re-entry may already be Paused while its
  // debounced display status still says Stopped. The actual process owns
  // scoped views and their pending navigation, not the status badge.
  const canUseMemoryOps = isProcessAvailable(session?.status) && !isRunOnlySandbox;
  const processId = session?.current_event?.process_id;
  // processGeneration is local to this hook instance. A route remount must
  // not recreate an old address scope if the saved session restarted off-page.
  const dockInstance = React.useId();
  const graphScope = session && session.id === sessionId && canUseMemoryOps
    ? `session:${session.id}:${dockInstance}:${processGeneration}` : null;
  // Explicit reveal and passive listing clicks use the same process scope.
  const handleNavigateToSource = React.useCallback((address: string) => {
    if (!graphScope) return;
    dockingRef.current?.showTab('source');
    sourceNavigation.request({ scope: graphScope, address });
  }, [graphScope]);
  const [guestDump, setGuestDump] = useState<{ scope: string; full: boolean } | null>(null);
  const handleCreateDump = React.useCallback((full: boolean) => {
    if (!canDump) return;
    if (platform.managed) {
      if (graphScope) setGuestDump({ scope: graphScope, full });
    } else void createDump(full);
  }, [canDump, createDump, graphScope, platform.managed]);
  const pauseLocation = graphScope && isPausedSession(session?.status) ? lastPause : null;
  // A partial graph decodes forward. Start at the stopping instruction so a
  // program-owned INT3 includes the trap as well as its resume successor.
  const pauseAnchor = lastPause?.stop ?? lastPause?.pc ?? null;
  const graphTarget = useMemo(() => new DisassemblyGraphTarget(pauseAnchor), [graphScope, pauseAnchor]);
  const helpTarget = useMemo(() => new InstructionHelpTarget(() => dockingRef.current?.showTab("disassembly-help")), [graphScope]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const chord = keyboardEventToChord(event);
      if (!chord) return;

      const action = reverseLookup.get(chord);
      if (!action) return;

      // Panel chords mean "go there", never "close" — same as the palette. Ctrl+W
      // (panel.closeTab) is the affordance for dismissing the tab you're on.
      const tabDef = SESSION_TAB_BY_ACTION.get(action);
      if (tabDef && allowsTab(tabDef.id)) {
        event.preventDefault();
        event.stopPropagation();
        goToTab(tabDef.id);
        return;
      }

      switch (action) {
        // Debug stepping. The go key toggles execution: continue when paused,
        // break in while running, start when the session is stopped.
        case "debug.go":
          event.preventDefault();
          event.stopPropagation();
          if (canStep) handleGo();
          else if (canPause) handlePause();
          else if (canStart) handleStart();
          break;
        case "debug.goPassException":
          event.preventDefault();
          event.stopPropagation();
          if (canPassException) handleGoPassException();
          break;
        case "debug.stepIn":
          event.preventDefault();
          event.stopPropagation();
          handleStepIn();
          break;
        case "debug.stepOver":
          event.preventDefault();
          event.stopPropagation();
          handleStepOver();
          break;
        case "debug.stepOut":
          event.preventDefault();
          event.stopPropagation();
          handleStepOut();
          break;
        // Session lifecycle (the Stop split-button dropdown items)
        case "debug.stop":
          event.preventDefault();
          event.stopPropagation();
          if (canStop) handleStop();
          break;
        case "debug.restart":
          event.preventDefault();
          event.stopPropagation();
          if (canStop) handleRestart();
          break;
        case "debug.detach":
          event.preventDefault();
          event.stopPropagation();
          if (canDetach) handleDetach();
          break;
        case "debug.dumpFull":
          event.preventDefault();
          event.stopPropagation();
          if (canDump) handleCreateDump(true);
          break;
        case "debug.dumpMini":
          event.preventDefault();
          event.stopPropagation();
          if (canDump) handleCreateDump(false);
          break;
        case "panel.addMemory":
          event.preventDefault();
          event.stopPropagation();
          handleAddNewMemoryTab();
          break;
        case "panel.closeTab":
          event.preventDefault();
          event.stopPropagation();
          handleCloseActiveTab();
          break;
        // Navigate actions
        case "navigate.goToDisassembly":
          event.preventDefault();
          event.stopPropagation();
          if (!canUseMemoryOps) break;
          enterSubInput({
            label: "Go to Address (Disassembly)",
            placeholder: "Enter address or symbol (e.g. 0x00007FF...)",
            onSubmit: handleNavigateToDisassembly,
          });
          setOpen(true);
          break;
        case "navigate.goToMemory":
          event.preventDefault();
          event.stopPropagation();
          if (!canUseMemoryOps) break;
          enterSubInput({
            label: "Go to Address (Memory)",
            placeholder: "Enter address or symbol (e.g. 0x00007FF...)",
            onSubmit: handleNavigateToMemory,
          });
          setOpen(true);
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleGo, handleGoPassException, handlePause, handleStart, handleStop, handleRestart, handleDetach, handleCreateDump, canStep, canPassException, canPause, canStart, canStop, canDetach, canDump, handleStepIn, handleStepOver, handleStepOut, goToTab, handleAddNewMemoryTab, handleCloseActiveTab, reverseLookup, setOpen, enterSubInput, handleNavigateToDisassembly, handleNavigateToMemory, canUseMemoryOps, allowsTab]);


  // ── Command palette registration ──────────────────────────────────────────
  useEffect(() => {
    const commands: PaletteCommand[] = [
      // Session lifecycle
      {
        id: "session.start",
        label: "Start Session",
        group: "Session",
        icon: <Play className="size-4" />,
        onSelect: handleStart,
        enabled: canStart,
        keywords: ["run", "launch", "start"],
      },
      {
        id: "session.stop",
        label: "Stop Session",
        group: "Session",
        icon: <Square className="size-4" />,
        onSelect: handleStop,
        enabled: canStop,
        keywords: ["stop", "terminate", "kill"],
        keybindingAction: "debug.stop",
      },
      {
        id: "session.restart",
        label: "Restart Session",
        group: "Session",
        icon: <RotateCcw className="size-4" />,
        onSelect: handleRestart,
        enabled: canStop,
        keywords: ["restart", "rerun", "relaunch"],
        keybindingAction: "debug.restart",
      },
      {
        id: "session.pause",
        label: "Pause Session",
        group: "Session",
        icon: <Pause className="size-4" />,
        onSelect: handlePause,
        enabled: canPause,
        keywords: ["pause", "break", "interrupt"],
      },
      {
        id: "session.dumpFull",
        label: dumpMenuLabels(platform.os).full,
        group: "Session",
        icon: <HardDriveDownload className="size-4" />,
        onSelect: () => handleCreateDump(true),
        enabled: canDump,
        keywords: ["dump", "minidump", "dmp", "core", "crash", "save", "full", "memory"],
        keybindingAction: "debug.dumpFull",
      },
      {
        id: "session.dumpMini",
        label: dumpMenuLabels(platform.os).mini,
        group: "Session",
        icon: <FileDown className="size-4" />,
        onSelect: () => handleCreateDump(false),
        enabled: canDump,
        keywords: ["dump", "minidump", "dmp", "core", "crash", "save", "mini"],
        keybindingAction: "debug.dumpMini",
      },
      // Debug stepping
      {
        id: "debug.go",
        label: "Go / Continue",
        group: "Debug",
        icon: <SkipForward className="size-4" />,
        keybindingAction: "debug.go",
        onSelect: handleGo,
        enabled: canStep,
        keywords: ["continue", "resume", "run"],
      },
      {
        id: "debug.goPassException",
        label: "Go (Pass Exception)",
        group: "Debug",
        icon: <SkipForward className="size-4" />,
        keybindingAction: "debug.goPassException",
        onSelect: handleGoPassException,
        enabled: canPassException,
        keywords: ["continue", "pass", "exception", "forward"],
      },
      {
        id: "debug.stepIn",
        label: "Step Into",
        group: "Debug",
        icon: <ArrowDownToLine className="size-4" />,
        keybindingAction: "debug.stepIn",
        onSelect: handleStepIn,
        enabled: canStep,
        keywords: ["step", "into", "trace"],
      },
      {
        id: "debug.stepOver",
        label: "Step Over",
        group: "Debug",
        icon: <CornerDownRight className="size-4" />,
        keybindingAction: "debug.stepOver",
        onSelect: handleStepOver,
        enabled: canStep,
        keywords: ["step", "over", "next"],
      },
      {
        id: "debug.stepOut",
        label: "Step Out",
        group: "Debug",
        icon: <ArrowUpFromLine className="size-4" />,
        keybindingAction: "debug.stepOut",
        onSelect: handleStepOut,
        enabled: canStep,
        keywords: ["step", "out", "return"],
      },
      // Window navigation — one "Go to X" per registered tab, emitted in
      // category order so the palette's first-seen-order grouping yields the
      // right section order. Never closes a tab; the Windows menu does that.
      ...SESSION_TAB_CATEGORIES.flatMap((category) =>
        visibleTabs.filter((d) => d.category === category).map((d): PaletteCommand => ({
          id: `panel.${d.id}`,
          label: `Go to ${tabTitle(d, platform.os)}`,
          group: `Windows · ${d.category}`,
          icon: d.icon,
          keybindingAction: d.action,
          onSelect: () => goToTab(d.id),
          keywords: d.keywords ? [...d.keywords] : undefined,
        })),
      ),
      {
        id: "panel.addMemory",
        label: "Add Memory Window",
        group: "Windows · Memory",
        icon: <Plus className="size-4" />,
        keybindingAction: "panel.addMemory",
        onSelect: handleAddNewMemoryTab,
        keywords: ["memory", "hex", "add", "new"],
      },
      {
        id: "panel.resetLayout",
        label: "Reset Layout",
        group: "Windows",
        icon: <RotateCcw className="size-4" />,
        onSelect: handleResetLayout,
        keywords: ["reset", "layout", "default"],
      },
      // Navigate commands (sub-input mode)
      {
        id: "navigate.disassembly",
        label: "Go to Address (Disassembly)",
        group: "Navigate",
        icon: <Navigation className="size-4" />,
        keybindingAction: "navigate.goToDisassembly",
        onSelect: () => {},
        subInput: {
          placeholder: "Enter address or symbol (e.g. 0x00007FF...)",
          onSubmit: handleNavigateToDisassembly,
        },
        enabled: canUseMemoryOps,
        keywords: ["goto", "address", "disassembly", "navigate"],
      },
      {
        id: "navigate.memory",
        label: "Go to Address (Memory)",
        group: "Navigate",
        icon: <Navigation className="size-4" />,
        keybindingAction: "navigate.goToMemory",
        onSelect: () => {},
        subInput: {
          placeholder: "Enter address or symbol (e.g. 0x00007FF...)",
          onSubmit: handleNavigateToMemory,
        },
        enabled: canUseMemoryOps,
        keywords: ["goto", "address", "memory", "navigate", "hex"],
      },
    ];

    return registerCommands(commands);
  }, [
    canStart, canStop, canPause, canStep, canPassException, canDump, canUseMemoryOps, platform.os, visibleTabs,
    handleStart, handleStop, handleRestart, handlePause, handleCreateDump,
    handleGo, handleGoPassException, handleStepIn, handleStepOver, handleStepOut,
    handleNavigateToDisassembly, handleNavigateToMemory,
    goToTab, handleAddNewMemoryTab, handleResetLayout,
    registerCommands,
  ]);

  const breakpointState = useBreakpoints(session?.id, session?.run_id, canUseMemoryOps, session?.breakpoints);
  const mutationSession = platform.managed ? undefined : session?.id;
  const patchState = usePatches(mutationSession, canUseMemoryOps, session?.patches);
  const bookmarkState = useBookmarks(mutationSession ? session : null, canUseMemoryOps, isTargetLive(displayStatus));
  const watchpointState = useWatchpointTrace(mutationSession, breakpointState.breakpoints, isTargetLive(displayStatus));

  // "Find what reads/writes this address": arm a watchpoint access trace and open
  // the Access Trace panel to watch accessors accumulate.
  const handleFindAccesses = React.useCallback((address: string, mode: "Write" | "ReadWrite", size: number) => {
    watchpointState.startTrace(address, mode, size);
    handleOpenAccessTrace();
  }, [watchpointState.startTrace, handleOpenAccessTrace]);

  const contextValue = useMemo(() => ({
    session,
    displayStatus,
    isPaused,
    canUseMemoryOps,
    processId,
    graphScope,
    graphTarget,
    helpTarget,
    addressNavigation,
    pauseLocation,
    modules,
    threads,
    symbolStatuses,
    symbolStates,
    symbolsRefreshKey,
    lineTablesReadyKey,
    // Passed through unwrapped: views depend on these in effects, and the
    // useDebugSession callbacks are stable per session (an inline wrapper here
    // would change identity on every session-updated event and re-fire them).
    loadModules,
    loadThreads,
    loadModulePdb,
    retryModuleSymbols,
    unloadModuleSymbols,
    searchSymbols: async (pattern: string, limit?: number) => { return await searchSymbols(pattern, limit); },
    breakpointState,
    patchState,
    bookmarkState,
    watchpointState,
    onNavigateToDisassembly: handleNavigateToDisassembly,
    onNavigateToMemory: handleNavigateToMemory,
    onNavigateToMemoryRegion: handleNavigateToMemoryRegion,
    onNavigateToSource: handleNavigateToSource,
    onNavigateToType: handleNavigateToType,
    onFindAccesses: session?.linux_guest ? undefined : handleFindAccesses,
  }), [session, displayStatus, isPaused, canUseMemoryOps, processId, graphScope, graphTarget, helpTarget, addressNavigation, pauseLocation, modules, threads, symbolStatuses, symbolStates, symbolsRefreshKey, lineTablesReadyKey, loadModules, loadThreads, loadModulePdb, retryModuleSymbols, unloadModuleSymbols, searchSymbols, breakpointState, patchState, bookmarkState, watchpointState, handleNavigateToDisassembly, handleNavigateToMemory, handleNavigateToMemoryRegion, handleNavigateToSource, handleNavigateToType, handleFindAccesses]);
  
  // Static tab content - components will update via context.
  // Typed against the registry, so adding a tab to SESSION_TAB_DEFS without
  // wiring its content here is a compile error rather than a blank panel.
  const dynamicTabContent: Record<SessionTabId, React.ReactElement> = useMemo(() => ({
    disassembly: <ContextAssemblyView />,
    "disassembly-help": <ContextDisassemblyHelpView />,
    graph: <ContextDisassemblyGraphView />,
    source: <ContextSourceView />,
    pseudocode: <ContextPseudocodeView />,
    registers: <ContextRegisterView />,
    modules: <ContextModulesView onOpenModuleInfo={handleOpenModuleInfo} />,
    threads: <ContextThreadsView onNavigateToDisassembly={handleNavigateToDisassembly} onNavigateToMemoryPointer={handleNavigateToMemoryPointer} />,
    handles: <ContextProcessHandlesView />,
    callstack: <ContextCallStackView onNavigateToDisassembly={handleNavigateToDisassembly} onNavigateToMemoryPointer={handleNavigateToMemoryPointer} />,
    symbols: <ContextSymbolsView />,
    types: <ContextTypesView />,
    memory: <ContextHexView memoryViewId="memory" />,
    memory_regions: <ContextMemoryRegionsView onNavigateToAddress={handleNavigateToMemory} />,
    breakpoints: <ContextBreakpointsView />,
    patches: <ContextPatchesView />,
    image_patches: <ContextImagePatchesView />,
    bookmarks: <ContextBookmarksView />,
    memory_search: <ContextMemorySearchView />,
    memory_scanner: <ContextMemoryScannerView />,
    pointer_scan: <ContextPointerScanView />,
    strings: <ContextStringsView />,
    code_explorer: <ContextCodeExplorerView />,
    peviewer: <ContextModuleInfoView />,
    access_trace: <ContextWatchpointAccessView />,
    etw_events: <ContextEtwEventsView />,
  }), [handleNavigateToMemory, handleNavigateToDisassembly, handleNavigateToMemoryPointer, handleOpenModuleInfo]);

  // Factory for creating dynamic tab content (e.g., memory tabs restored from storage)
  const tabContentFactory = React.useCallback((tabId: string): React.ReactElement | null => {
    // Handle memory tabs: "memory", "memory-1", "memory-2", etc.
    if (tabId === 'memory' || tabId.startsWith('memory-')) {
      return <ContextHexView memoryViewId={tabId} />;
    }
    return null;
  }, []);

  // Create docking configuration with dynamic content  
  const dockingConfig = useMemo(() => {
    const sessionTabContents: { [key: string]: TabData } = Object.fromEntries(
      visibleTabs.map((d) => [
        d.id,
        { id: d.id, title: tabTitle(d, platform.os), content: dynamicTabContent[d.id as SessionTabId], closable: true },
      ]),
    );

    return {
      storagePrefix: platform.managed ? "session-linux-guest-dock" : "session-debugger-dock",
      allowsTab,
      initialLayout: DebuggerDockingConfig.initialLayout,
      initialTabContents: sessionTabContents,
      tabContentMap: { ...DebuggerDockingConfig.tabContentMap, ...dynamicTabContent },
      tabContentFactory,
      placement,
    };
  }, [platform, visibleTabs, allowsTab, dynamicTabContent, tabContentFactory, placement]);

  const getStatusBadge = (status: SessionStatus) => (
    <SessionStatusBadge status={status} openLabel="Open (non-invasive)" pauseDetails={session?.current_event?.details} />
  );

  if (isLoading || (session && session.id !== sessionId)) {
    return (
      <div className="h-screen flex items-center justify-center">
        <div className="flex items-center gap-2">
          <div className="animate-spin h-6 w-6 border-2 border-current border-t-transparent rounded-full" />
          <span>Loading session...</span>
        </div>
      </div>
    );
  }

  if (!sessionId || !session) {
    return (
      <div className="h-screen flex items-center justify-center">
        <div className="text-center">
          <AlertCircle className="h-12 w-12 mx-auto mb-4 text-syn-invalid" />
          <h1 className="text-2xl font-bold mb-2">Session Not Found</h1>
          <p className="text-muted-foreground mb-4">
            The requested debug session could not be found or has been removed.
          </p>
          <Button onClick={() => navigate("/debugger")}>
            <ArrowLeft className="h-4 w-4 mr-2" />
            Back to Debugger
          </Button>
        </div>
      </div>
    );
  }

  return (
    <SessionTargetContext.Provider value={platform}><SessionContext.Provider value={contextValue}>
      {/* A normal flex child of App's <main>, so the session view is no longer
          coupled to the app header's height (this used to be absolutely
          positioned at top: 80 to clear a 64px header). */}
      <div className="h-full flex flex-col p-2.5">
        <SessionHeader
          session={session}
          busyAction={busyAction}
          handleGo={handleGo}
          handleGoPassException={handleGoPassException}
          handleStepIn={handleStepIn}
          handleStepOver={handleStepOver}
          handleStepOut={handleStepOut}
          handleStop={handleStop}
          handleRestart={handleRestart}
          handleAttach={handleAttach}
          handleStart={handleStart}
          handlePause={handlePause}
          handleDetach={handleDetach}
          handleCreateDump={handleCreateDump}
          canStep={canStep}
          canPassException={canPassException}
          canStop={canStop}
          canStart={canStart}
          canPause={canPause}
          canDetach={canDetach}
          canDump={canDump}
          dockingRef={dockingRef}
          getStatusBadge={getStatusBadge}
          toggleTab={toggleTabWithBackendUpdate}
          resetLayout={handleResetLayout}
          addNewMemoryTab={handleAddNewMemoryTab}
          symbolActivity={symbolActivity}
        />
        {typeof session.status !== "string" && (
          <p role="alert" className="mb-2 shrink-0 whitespace-pre-wrap break-words text-sm text-destructive">
            {session.status.Error}
          </p>
        )}
        {session.status === "Paused" && session.current_event?.event_type === "ProcessExited" && (
          <p role="status" className="mb-2 shrink-0 whitespace-pre-wrap break-words text-sm text-muted-foreground">
            {session.current_event.details}
          </p>
        )}

        {guestDump && guestDump.scope === graphScope && canDump && <GuestPathDialog
          title="Write a guest core dump" action="Write core dump"
          description="Choose a new file inside the guest. The core dump is not saved on the desktop."
          onClose={() => setGuestDump(null)}
          onSubmit={path => { setGuestDump(null); void createDump(guestDump.full, path); }}
        />}

        {/* Docking Layout */}
        <div className="relative flex-1">
          <DockingLayout
            key={dockingConfig.storagePrefix}
            ref={dockingRef}
            {...dockingConfig}
            className="absolute inset-0"
            onTabsChanged={handleTabsChanged}
            onTabSwitch={onTabSwitch}
          />
        </div>
      </div>
    </SessionContext.Provider></SessionTargetContext.Provider>
  );
} 
