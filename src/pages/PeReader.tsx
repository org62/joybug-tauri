import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useSearchParams } from "react-router-dom";
import { invoke } from "@tauri-apps/api/core";
import { perfInvoke } from "@/lib/perf";
import { FileUp, Save, FileSearch } from "lucide-react";

import { Page } from "@/components/ui/page";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { DockWindowsMenu, DockWindowsMenuTab } from "@/components/DockWindowsMenu";
import { DockPanel, PanelBody } from "@/components/ui/panel";
import { LayoutData, TabData } from "rc-dock";
import DockingLayout, { DockingLayoutRef } from "@/components/DockingLayout";
import { DockingConfig } from "@/hooks/useDocking";
import { HexView } from "@/components/HexView";
import { AssemblyView } from "@/components/AssemblyView";
import DisassemblyGraphView from "@/components/DisassemblyGraphView";
import type { FunctionGraphResult } from "@/lib/functionGraph";
import { PseudocodeView } from "@/components/PseudocodeView";
import { InstructionHelpTarget } from "@/lib/instructionHelpTarget";
import { DisassemblyHelpView } from "@/components/DisassemblyHelpView";
import { PeStructureTree, PE_TREE_MIN_WIDTH } from "@/components/pe/PeStructureTree";
import { AddrModeSelect } from "@/components/pe/AddrModeSelect";
import { PeSymbolsView, PeSymbol } from "@/components/pe/PeSymbolsView";
import { SymbolPreview } from "@/components/SymbolSearchView";
import { PeStringsView } from "@/components/pe/PeStringsView";
import { PeXrefsView, PeXref, PeXrefsFetchFn } from "@/components/pe/PeXrefsView";
import { OpenPeDialog } from "@/components/pe/OpenPeDialog";
import { ImageSymbolsMenu } from "@/components/pe/ImageFileMenus";
import { SaveChangesDialog } from "@/components/SaveChangesDialog";
import { useQuickEmulation, QuickEmulationResult, QuickEmulationState, EmulationRunner } from "@/hooks/useQuickEmulation";
import { HexDataSource } from "@/hooks/useHexEditor";
import { AsmDisassembleFn, Instruction } from "@/hooks/useAssemblyView";
import type { DecompileFn, DecompileOutcome } from "@/hooks/usePseudocode";
import { ModuleExtraInfo } from "@/hooks/useModuleInfo";
import { PeScanFn, PeStringScanResult } from "@/hooks/usePeStringScan";
import type { ExpressionContext, SymbolResolver } from "@/lib/addressExpression";
import { PeMapping, AddrMode, AddrTriple, buildMapping, fileOffsetForImageVa, formatOffset, formatVa, rvaToVa, tripleFromInput, tripleFromVa } from "@/lib/peAddress";
import { appNavHistory } from "@/lib/navHistory";
import { imageBufferOffset, imageWorkspace, type ImageDocument, type PeFileSummary } from "@/lib/peWorkspace";
import { useNavHistoryDock } from "@/hooks/useNavHistoryDock";
import { formatTauriError, moduleBasename } from "@/lib/sessionHelpers";
import { toastError } from "@/lib/logger";
import { pickDroppedFile, PE_FILE_REJECT_MESSAGE } from "@/hooks/useFileDrop";
import { usePlatform, imageDropPattern } from "@/hooks/usePlatform";
import { useFileDropTarget } from "@/contexts/FileDropContext";

// VA to start disassembling at: the entry point, else the first executable
// section, else the image base. Disassembly is VA-addressed (base + RVA).
function initialDisasmVa(info: ModuleExtraInfo, mapping: PeMapping): bigint {
  const entryRva = info.nt_headers.OptionalHeader.AddressOfEntryPoint;
  if (entryRva) return rvaToVa(mapping, entryRva);
  const exec = mapping.sections.find((s) => s.exec);
  return rvaToVa(mapping, exec ? exec.virtAddr : 0);
}

interface PeReaderContextValue {
  document: ImageDocument | null;
  summary: PeFileSummary | null;
  mapping: PeMapping | null;
  mode: AddrMode;
  hexDataSource: HexDataSource | null;
  disassemble: AsmDisassembleFn | null;
  initialAddress: bigint;
  symbolsRefreshKey: string;
  pseudocodeScope: string;
  helpTarget: InstructionHelpTarget;
  setField: (field: string, value: number) => void;
  searchSymbols: (pattern: string, limit: number) => Promise<PeSymbol[]>;
  /** Bytes/disasm preview for visible symbol-search rows. */
  fetchSymbolPreviews: (items: PeSymbol[]) => Promise<(SymbolPreview | null)[]>;
  /** The opened image supplies only its own symbols, never live memory or types. */
  expressionContext: ExpressionContext;
  stringScan: PeScanFn;
  onGoToHex: (offset: number) => void;
  onGoToDisasm: (va: bigint) => void;
  /** Select the raw bytes of the given header fields in the hex view. */
  onSelectField: (...fields: string[]) => void;
  /** Address the Xrefs tab lists references to (null until one is picked). */
  xrefTarget: bigint | null;
  fetchXrefs: PeXrefsFetchFn;
  /** Pick an xref target and reveal the Xrefs tab. */
  showXrefs: (va: bigint) => void;
}

const PeReaderContext = createContext<PeReaderContextValue | null>(null);
const usePeReader = () => {
  const ctx = useContext(PeReaderContext);
  if (!ctx) throw new Error("usePeReader must be used within PeReaderContext");
  return ctx;
};

/** rc-dock stays mounted; its cached pane contents never outlive the view of a document. */
function ImagePane({ children }: React.PropsWithChildren) {
  const { document } = usePeReader();
  return <React.Fragment key={document?.scope}>{children}</React.Fragment>;
}

// Placeholder shown in a tab before any file is opened.
const NoFilePlaceholder: React.FC = () => (
  <EmptyState
    icon={<FileSearch className="h-12 w-12 mx-auto mb-4 opacity-50" />}
    title="No file open"
    subtitle="Use “Open…” to load an executable or DLL"
  />
);

const PeStructuresTab: React.FC = () => {
  const { summary, mapping, mode, setField, onGoToHex, onGoToDisasm, onSelectField, showXrefs } = usePeReader();
  // The tree's big groups (imports/exports/exception) virtualize inline against
  // this panel viewport, so the panel has a single scroll region.
  const viewportRef = useRef<HTMLDivElement>(null);
  // Stable adapters: the tree speaks address triples, this host's tabs are
  // coordinate-typed (hex by file offset, disassembly by VA). Inline arrows
  // here would rebuild the tree's navigation context on every render.
  const goToHex = useCallback((t: AddrTriple) => onGoToHex(t.file), [onGoToHex]);
  const goToDisasm = useCallback((t: AddrTriple) => onGoToDisasm(t.va), [onGoToDisasm]);
  const xrefsFor = useCallback((t: AddrTriple) => showXrefs(t.va), [showXrefs]);
  if (!summary || !mapping) return <NoFilePlaceholder />;
  return (
    <DockPanel>
      <PanelBody viewportRef={viewportRef} minContentWidth={PE_TREE_MIN_WIDTH}>
        <PeStructureTree
          info={summary.info}
          mapping={mapping}
          mode={mode}
          scrollRef={viewportRef}
          onSetField={setField}
          onGoToHex={goToHex}
          onGoToDisasm={goToDisasm}
          onSelectField={onSelectField}
          onShowXrefs={xrefsFor}
        />
      </PanelBody>
    </DockPanel>
  );
};

const PeHexTab: React.FC = () => {
  const { document, hexDataSource, mapping, mode, expressionContext } = usePeReader();
  if (!document || !hexDataSource || !mapping) return <NoFilePlaceholder />;
  return (
    <HexView
      key={document.scope}
      navigation={document.hexNavigation}
      scrollAnchor={document.hexAnchor}
      flushEdit={document.flushEdit}
      memoryViewId="pe-hex"
      dataSource={hexDataSource}
      expressionContext={expressionContext}
      addressFormatter={(abs) => formatOffset(mapping, abs, mode)}
      translateGotoInput={(addr) => BigInt(tripleFromInput(mapping, addr, mode).file)}
    />
  );
};

const PeDisasmTab: React.FC = () => {
  const { document, disassemble, initialAddress, mapping, mode, symbolsRefreshKey, pseudocodeScope, helpTarget, expressionContext, onGoToHex, showXrefs } = usePeReader();
  const [emuOrigin, setEmuOrigin] = useState(() => document?.emuOrigin ?? null);
  const path = document?.path;
  const runner = useMemo<EmulationRunner | undefined>(() => {
    if (!path || emuOrigin === null) return undefined;
    const va = `0x${emuOrigin.toString(16)}`;
    return (mode, maxInstructions, requestId) =>
      invoke<QuickEmulationResult>("pe_emulate", { path, va, maxInstructions, mode, requestId });
  }, [path, emuOrigin]);
  const emulation: QuickEmulationState = useQuickEmulation(
    document?.scope, emuOrigin !== null, emuOrigin ?? undefined,
    true, { runner, idleHint: "Right-click an instruction and choose “Emulate from Here”" },
  );
  if (!document || !disassemble || !mapping) return <NoFilePlaceholder />;
  const { info, size } = document.summary;
  const fileOffset = (va: string) => fileOffsetForImageVa(info, mapping.base, size, BigInt(va));
  const emulating = emuOrigin !== null;
  return (
    <AssemblyView
      disassemble={disassemble}
      pseudocodeScope={pseudocodeScope}
      graphTarget={document.graphTarget}
      helpTarget={helpTarget}
      fileArch={document.summary.arch}
      initialAddress={initialAddress}
      symbolsRefreshKey={symbolsRefreshKey}
      expressionContext={expressionContext}
      addressFormatter={(va) => formatVa(mapping, va, mode)}
      translateGotoInput={(addr) => tripleFromInput(mapping, addr, mode).va}
      canNavigateToTraceAddress={(va) => fileOffset(va) !== null}
      onNavigateToMemory={(va) => {
        const offset = fileOffset(va);
        if (offset !== null) onGoToHex(offset);
      }}
      navHistory={appNavHistory}
      navigation={document.disasmNavigation}
      scrollAnchor={document.disasmAnchor}
      historyRestore={document.historyRestore}
      onShowXrefs={(addr) => showXrefs(BigInt(addr))}
      onEmulateFrom={(addr) => {
        if (imageWorkspace.active !== document) return;
        document.emuOrigin = BigInt(addr);
        setEmuOrigin(document.emuOrigin);
      }}
      // Process-less emulation: the chosen origin plays the role of the PC —
      // the footer, lightning row highlighting and ghost-PC all key off it.
      pcAddress={emuOrigin}
      emulation={emulating ? emulation : undefined}
    />
  );
};

function PeDisassemblyHelpTab() {
  const { helpTarget, summary } = usePeReader();
  return <DisassemblyHelpView target={helpTarget} defaultArch={summary?.arch} />;
}

const PeGraphTab: React.FC = () => {
  const { document, initialAddress, mapping, mode, symbolsRefreshKey } = usePeReader();
  if (!document || !mapping) return <NoFilePlaceholder />;
  return <ImageGraph document={document} initialAddress={initialAddress} mapping={mapping} mode={mode} symbolsRefreshKey={symbolsRefreshKey} />;
};

function ImageGraph({ document, initialAddress, mapping, mode, symbolsRefreshKey }: {
  document: ImageDocument; initialAddress: bigint; mapping: PeMapping; mode: AddrMode; symbolsRefreshKey: string;
}) {
  const { graphTarget, draft, path } = document;
  const { address, sequence, origin } = useSyncExternalStore(graphTarget.subscribe, graphTarget.getSnapshot);
  const revision = useSyncExternalStore(draft.subscribe, draft.getWriteRevision);
  const load = useCallback((va: string) => invoke<FunctionGraphResult>("pe_function_graph", { path, va }), [path]);
  const formatAddress = useCallback((va: string) => formatVa(mapping, BigInt(va), mode), [mapping, mode]);
  return <DisassemblyGraphView scope={document.scope} target={`0x${(address ?? initialAddress).toString(16)}`} targetSequence={sequence} targetSelected={origin !== "follow"} pc={null}
    revision={revision} annotationRevision={symbolsRefreshKey} onSelectInstruction={graphTarget.selectFromGraph} load={load} formatAddress={formatAddress} />;
}

const PePseudocodeTab: React.FC = () => {
  const { summary, initialAddress, symbolsRefreshKey, pseudocodeScope, onGoToDisasm } = usePeReader();
  const path = summary?.path;
  const decompile = useMemo<DecompileFn | null>(() => {
    if (!path) return null;
    return (va, client) => perfInvoke<DecompileOutcome>("decompile", "pe_decompile", { path, va, client });
  }, [path]);
  const inputsKeyFor = useCallback(() => symbolsRefreshKey, [symbolsRefreshKey]);
  const goToDisasm = useCallback((address: string) => onGoToDisasm(BigInt(address)), [onGoToDisasm]);
  if (!summary) return <NoFilePlaceholder />;
  return (
    <PseudocodeView
      pseudocodeScope={pseudocodeScope}
      decompile={decompile}
      initialAddress={initialAddress}
      inputsKeyFor={inputsKeyFor}
      onNavigateToDisassembly={goToDisasm}
    />
  );
};

const PeXrefsTab: React.FC = () => {
  const { summary, mapping, mode, xrefTarget, fetchXrefs, onGoToDisasm, onGoToHex } = usePeReader();
  const goToHex = useCallback((va: bigint) => { if (mapping) onGoToHex(tripleFromVa(mapping, va).file); }, [mapping, onGoToHex]);
  if (!summary || !mapping) return <NoFilePlaceholder />;
  return (
    <PeXrefsView
      target={xrefTarget}
      fetchXrefs={fetchXrefs}
      mapping={mapping}
      mode={mode}
      onGoToDisasm={onGoToDisasm}
      onGoToHex={goToHex}
    />
  );
};

const PeSymbolsTab: React.FC = () => {
  const { summary, mapping, mode, symbolsRefreshKey, searchSymbols, fetchSymbolPreviews, onGoToHex, onGoToDisasm } = usePeReader();
  if (!summary || !mapping) return <NoFilePlaceholder />;
  return (
    <PeSymbolsView
      searchSymbols={searchSymbols}
      fetchPreviews={fetchSymbolPreviews}
      symbolsLoaded={summary.symbols_loaded}
      refreshKey={symbolsRefreshKey}
      symbolCount={summary.symbol_count}
      mapping={mapping}
      mode={mode}
      onGoToHex={onGoToHex}
      onGoToDisasm={onGoToDisasm}
    />
  );
};

const PeStringsTab: React.FC = () => {
  const { summary, mapping, mode, stringScan, onGoToHex, onGoToDisasm } = usePeReader();
  if (!summary || !mapping) return <NoFilePlaceholder />;
  return (
    <PeStringsView
      scan={stringScan}
      fileName={moduleBasename(summary.path)}
      mapping={mapping}
      mode={mode}
      onGoToHex={onGoToHex}
      onGoToDisasm={onGoToDisasm}
    />
  );
};

// The one source of truth for the dock tabs — the dock config, the content
// map, and the Windows menu all derive from it.
const PE_TAB_DEFS = [
  { id: "pe-structures", title: "Structures", view: PeStructuresTab },
  { id: "pe-symbols", title: "Symbols", view: PeSymbolsTab },
  { id: "pe-strings", title: "Strings", view: PeStringsTab },
  { id: "pe-xrefs", title: "Xrefs", view: PeXrefsTab },
  { id: "pe-disassembly", title: "Disassembly", view: PeDisasmTab },
  { id: "pe-disassembly-help", title: "Disassembly Help", view: PeDisassemblyHelpTab },
  { id: "pe-graph", title: "Disassembly Graph", view: PeGraphTab },
  { id: "pe-pseudocode", title: "Pseudocode", view: PePseudocodeTab },
  { id: "pe-hex", title: "Hex", view: PeHexTab },
].map(({ id, title, view: View }) => ({ id, title, content: <ImagePane><View /></ImagePane> }));

// Stable dock config — tab content reads live data from PeReaderContext.
const PE_DOCK_CONFIG: DockingConfig = {
  storagePrefix: "pe-reader-dock",
  placement: id => id === "pe-disassembly-help" ? { siblingTabIds: ["pe-hex"] } : undefined,
  initialLayout: {
    dockbox: {
      mode: "horizontal",
      children: [
        { size: 360, tabs: [{ id: "pe-structures" }, { id: "pe-symbols" }, { id: "pe-strings" }, { id: "pe-xrefs" }], activeId: "pe-structures" },
        { tabs: [{ id: "pe-disassembly" }, { id: "pe-graph" }, { id: "pe-pseudocode" }], activeId: "pe-disassembly" },
        { tabs: [{ id: "pe-hex" }], activeId: "pe-hex" },
      ],
    },
  } as LayoutData,
  initialTabContents: Object.fromEntries(
    PE_TAB_DEFS.map((t) => [t.id, { ...t, closable: true }]),
  ) as { [key: string]: TabData },
  tabContentMap: Object.fromEntries(PE_TAB_DEFS.map((t) => [t.id, t.content])),
};

// Tab list for the Windows menu (toggle a closed tab back on / reset layout).
const PE_TABS: DockWindowsMenuTab[] = PE_TAB_DEFS.map(({ id, title }) => ({ id, label: title }));

export default function PeReader() {
  useSyncExternalStore(imageWorkspace.subscribe, imageWorkspace.getSnapshot);
  const active = imageWorkspace.active;
  const summary = active?.summary ?? null;
  const path = active?.path;
  const mode = active?.mode ?? "va";
  const pseudocodeScope = active?.scope ?? "";
  const symbolsRefreshKey = String(active?.symbolRevision ?? 0);
  const xrefTarget = active?.xrefTarget ?? null;
  const dockingRef = useRef<DockingLayoutRef>(null);
  const helpTarget = useMemo(() => new InstructionHelpTarget(() => dockingRef.current?.showTab("pe-disassembly-help")), [pseudocodeScope]);
  const initialSelectedTabs = useRef(active?.selectedTabs);
  const openButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const focusFileControls = () => {
    const close = closeButton.current;
    if (close && !close.disabled) close.focus();
    else openButton.current?.focus();
  };
  const [openDialog, setOpenDialog] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const platform = usePlatform();
  const windows = platform.os === "windows";

  const loadPath = useCallback((selected: string, base: string | null = null, pdbPath: string | null = null, recordHistory = true) => {
    void imageWorkspace.open(selected, windows, base, pdbPath, recordHistory);
  }, [windows]);

  // A deep link is an open request, not a persistent route identity. Save the
  // consumed search instance so an effect replay cannot issue it twice.
  // If the link entered this route, the route change already records a departure.
  const initialQuery = useRef(searchParams);
  const consumedQuery = useRef<URLSearchParams | null>(null);
  useEffect(() => {
    const deepLink = searchParams.get("path");
    if (!deepLink || consumedQuery.current === searchParams) return;
    consumedQuery.current = searchParams;
    loadPath(deepLink, searchParams.get("base"), null, searchParams !== initialQuery.current);
    setSearchParams({}, { replace: true });
  }, [searchParams, loadPath, setSearchParams]);

  useFileDropTarget({
    message: "Drop a PE or ELF file to inspect",
    enabled: !openDialog,
    onDrop: (paths) => {
      const dropped = pickDroppedFile(paths, { pattern: imageDropPattern(platform), rejectMessage: PE_FILE_REJECT_MESSAGE });
      if (dropped) loadPath(dropped);
    },
  });

  // Restore the file's selections in the shared dock before registering the
  // history controller, which may request a subsequent tab/address restore.
  useLayoutEffect(() => {
    const dock = dockingRef.current;
    if (!active || !dock) return;
    dock.restoreSelectedTabs(active.selectedTabs);
    // React replays mount effects in development before the layout update
    // commits. That cleanup must not overwrite a saved selection.
    let mounted = false;
    queueMicrotask(() => { mounted = true; });
    return () => {
      if (mounted) active.selectedTabs = dock.getSelectedTabs();
      active.flushEdit.current?.();
    };
  }, [active]);

  const getDisasmAddress = useCallback(() => active?.disasmAnchor.current ?? null, [active]);
  const { onTabSwitch } = useNavHistoryDock(dockingRef, {
    disasmTabId: "pe-disassembly",
    scope: active?.scope,
    onlyOpenTabs: true,
    getDisasmAddress,
    disasmRestore: active?.historyRestore,
  });

  const info = summary?.info;
  const base = summary?.base;
  const mapping = useMemo(() => info && base ? buildMapping(info, BigInt(base)) : null, [info, base]);
  const hexDataSource = useMemo<HexDataSource | null>(() => active && ({
    draft: active.draft,
    byteLength: BigInt(active.summary.size),
    readBytes: async (offset, size) => {
      const bytes = await invoke<ArrayBuffer>("pe_read_bytes", { path: active.path, offset: imageBufferOffset(offset), size });
      return new Uint8Array(bytes);
    },
  }), [active]);

  const disassemble = useMemo<AsmDisassembleFn | null>(() => !path ? null :
    (kind, va, count) => invoke<Instruction[]>("pe_disassemble", { path, kind, va: `0x${va.toString(16)}`, count }),
  [path]);

  const searchSymbols = useCallback((pattern: string, limit: number) => (
    path ? invoke<PeSymbol[]>("pe_search_symbols", { path, pattern, limit }) : Promise.resolve([])
  ), [path]);

  const fetchSymbolPreviews = useCallback((items: PeSymbol[]) => path
    ? invoke<(SymbolPreview | null)[]>("pe_disassemble_preview_batch", { path, addresses: items.map((s) => s.va) })
    : Promise.resolve(items.map(() => null)), [path]);

  // An exact symbol match wins (case insensitive, optional module prefix);
  // otherwise the substring has to identify just one symbol.
  const resolveSymbol = useCallback<SymbolResolver>(async (name) => {
    const bare = name.slice(name.indexOf("!") + 1).trim();
    if (!bare) return null;
    const hits = await searchSymbols(bare, 50);
    const lower = bare.toLowerCase();
    const hit = hits.find((s) => s.name.toLowerCase() === lower) ?? (hits.length === 1 ? hits[0] : undefined);
    return hit ? BigInt(hit.va) : null;
  }, [searchSymbols]);

  const stringScan = useCallback<PeScanFn>((minLength, encodings, contains) => path
    ? invoke<PeStringScanResult>("pe_string_scan", { path, minLength, encodings, contains })
    : Promise.resolve({ hits: [], capped: false }), [path]);

  const onGoToHex = useCallback((offset: number) => {
    if (!active || imageWorkspace.active !== active || !dockingRef.current) return;
    dockingRef.current.showTab("pe-hex");
    active.hexNavigation.request({ address: `0x${offset.toString(16)}`, selectLength: 1 });
  }, [active]);

  const onGoToDisasm = useCallback((va: bigint) => {
    if (!active || imageWorkspace.active !== active || !dockingRef.current) return;
    const departedAddress = appNavHistory.disasmDepartureAddress();
    dockingRef.current.showTab("pe-disassembly");
    active.disasmNavigation.request({ address: `0x${va.toString(16)}`, departedAddress });
  }, [active]);

  const fetchXrefs = useCallback<PeXrefsFetchFn>((va) => path
    ? invoke<PeXref[]>("pe_xrefs_to", { path, va: `0x${va.toString(16)}` }) : Promise.resolve([]), [path]);

  const showXrefs = useCallback((va: bigint) => {
    if (!active || imageWorkspace.active !== active) return;
    active.xrefTarget = va;
    dockingRef.current?.showTab("pe-xrefs");
    imageWorkspace.notify();
  }, [active]);

  const mountedView = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    mountedView.current = Symbol();
    return () => { mountedView.current = null; };
  }, [active]);

  // Merge adjacent header field selections; do not navigate a different view
  // if the lookup returns after a switch, close, rebase, or route change.
  const onSelectField = useCallback(async (...fields: string[]) => {
    const view = mountedView.current;
    if (!active || !view || !fields.length) return;
    try {
      const spans = await Promise.all(fields.map((field) =>
        invoke<[number, number]>("pe_field_span", { path: active.path, field })));
      if (mountedView.current !== view || imageWorkspace.active !== active) return;
      const start = Math.min(...spans.map(([offset]) => offset));
      const end = Math.max(...spans.map(([offset, length]) => offset + length));
      dockingRef.current?.showTab("pe-hex");
      active.hexNavigation.request({ address: `0x${start.toString(16)}`, selectLength: end - start });
    } catch (err) {
      if (mountedView.current === view) toastError(`Failed to locate field: ${formatTauriError(err)}`);
    }
  }, [active]);

  const setField = useCallback((field: string, value: number) => {
    if (imageWorkspace.active === active) void active?.setField(field, value);
  }, [active]);

  const setPaneContainer = useCallback((node: HTMLDivElement | null) => {
    if (node) node.inert = active?.retiring ?? false;
  }, [active?.retiring]);

  const ctxValue = useMemo<PeReaderContextValue>(() => ({
    document: active,
    summary,
    mapping,
    mode,
    hexDataSource,
    disassemble,
    initialAddress: info && mapping ? initialDisasmVa(info, mapping) : 0n,
    symbolsRefreshKey,
    pseudocodeScope,
    helpTarget,
    setField,
    searchSymbols,
    fetchSymbolPreviews,
    expressionContext: { resolveSymbol, scope: active?.scope },
    stringScan,
    onGoToHex,
    onGoToDisasm,
    onSelectField,
    xrefTarget,
    fetchXrefs,
    showXrefs,
  }), [active, summary, mapping, mode, hexDataSource, disassemble, info, symbolsRefreshKey, pseudocodeScope, helpTarget, setField, searchSymbols, fetchSymbolPreviews, resolveSymbol, stringScan, onGoToHex, onGoToDisasm, onSelectField, xrefTarget, fetchXrefs, showXrefs]);

  return (
    <Page scroll={false} container={false}>
      <div className="flex flex-col h-full min-h-0">
        <div role="group" aria-label="Image viewer controls" className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 border-b shrink-0 select-none">
          <Button ref={openButton} size="sm" variant="outline" onClick={() => setOpenDialog(true)}>
            <FileUp /> Open…
          </Button>
          <Button size="sm" variant="outline" disabled={!active?.dirty || active.writing || active.retiring}
            onClick={() => { if (active) void imageWorkspace.save(active, windows); }}>
            <Save /> Save
          </Button>
          <Button size="sm" variant="outline" disabled={!active || active.writing || active.retiring}
            onClick={() => { if (active) void imageWorkspace.save(active, windows, true); }}>
            Save As…
          </Button>
          <Button ref={closeButton} size="sm" variant="outline" disabled={!active?.canRetire}
            onClick={() => { if (active) void imageWorkspace.close(active).then(focusFileControls); }}>
            Close file
          </Button>
          <ImageSymbolsMenu active={active} />
          <AddrModeSelect value={mode} disabled={!active} className="w-28" data-testid="pe-addr-mode"
            onChange={(mode) => {
              if (!active) return;
              active.mode = mode;
              imageWorkspace.notify();
            }} />
          <div className="ml-auto shrink-0">
            <DockWindowsMenu dockingRef={dockingRef} tabs={PE_TABS} />
          </div>
        </div>
        <div className="relative flex-1 min-h-0" ref={setPaneContainer}>
          <PeReaderContext.Provider value={ctxValue}>
            <DockingLayout ref={dockingRef} {...PE_DOCK_CONFIG} initialSelectedTabs={initialSelectedTabs.current}
              selfScrollingPanes onTabSwitch={onTabSwitch} className="absolute inset-0" />
          </PeReaderContext.Provider>
        </div>
      </div>
      <OpenPeDialog open={openDialog} onOpenChange={setOpenDialog} onConfirm={loadPath} />
      <SaveChangesDialog prompt={imageWorkspace.prompts.current} returnFocus={focusFileControls} />
    </Page>
  );
}
