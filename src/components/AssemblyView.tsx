import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo, memo } from "react";
import { VirtualizedList } from "./ui/virtualized-list";
import { DockPanel, PanelToolbar, PanelBody } from "@/components/ui/panel";
import { ContextMenu, ContextMenuItem } from "@/components/ui/context-menu";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { TruncatedSymbol } from "@/components/ui/truncated-symbol";
import { Button } from "./ui/button";
import { HistoryInput } from "./ui/history-input";
import { pushInputHistory } from "@/lib/inputHistory";
import { Switch } from "./ui/switch";
import { Label } from "./ui/label";
import { Cpu, ArrowLeft, ArrowRight, RefreshCw, ChevronRight, Circle, CircleDot, Wrench, Copy, Bookmark, FileCode, HardDrive, LocateFixed, Zap, Undo2, Ellipsis, Crosshair, Play } from "lucide-react";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuCheckboxItem } from "@/components/ui/dropdown-menu";
import { pseudocodeNavigation, sourceNavigation, type NavigationChannel } from "@/lib/navigationStore";
import { cn, DATA_ROW_HEIGHT, LINK_VALUE_CLASS, PC_ROW_HIGHLIGHT_CLASS } from "@/lib/utils";
import { useAssemblyView, buildAsmRows, Instruction, AsmDisassembleFn, type AsmRow, type AsmModuleRange, type AsmSymbolStatus } from "@/hooks/useAssemblyView";
import { buildJumpLayout, routesAtRow, type JumpLayout, type JumpRoute } from "@/lib/jumpLayout";
import { NavHistoryStore } from "@/lib/navHistory";
import { RegisterContext, SymbolResolver } from "@/lib/hexUtils";
import { AddressExpressionInput } from "@/components/AddressExpressionInput";
import { isBenignSessionError } from "@/lib/sessionHelpers";
import { EmptyState, LoadingState, ProcessUnavailableState, STATE_ICON_CLASS } from "@/components/ui/empty-state";
import { LOADING_STATE_DELAY_MS, useDelayedFlag } from "@/hooks/useDelayedFlag";
import { copyToClipboard } from "@/lib/clipboard";
import { useContextMenu } from "@/hooks/useContextMenu";
import { useRecenterOnReveal, applyOverFrames } from "@/hooks/useRecenterOnReveal";
import { useColumnWidths } from "@/hooks/useColumnWidths";
import { useHeaderScrollSync } from "@/hooks/useHeaderScrollSync";
import { EmulationQuickView } from "./EmulationQuickView";
import { QuickEmulationState } from "@/hooks/useQuickEmulation";
import { Badge } from "./ui/badge";
import { formatStepValues, type RowTrace } from "@/lib/emulationTrace";
import { TraceStepDetails } from "./EmulationTraceStep";
import { useHoverPopup } from "@/hooks/useHoverPopup";
import { HoverPopupPanel } from "@/components/ui/hover-popup";
import { Virtualizer } from "@tanstack/react-virtual";
import { useKeybindingContext } from "@/contexts/KeybindingContext";
import { keyboardEventToChord } from "@/lib/keybindings";
import { perfAsmCommitted, perfStepPending, usePerfRender } from "@/lib/perf";

const COLUMN_WIDTHS_KEY = "assembly-column-widths";
const NOP_PAD_KEY = "assembly-nop-pad";

type ColumnWidths = { symbol: number; bytes: number; mnemonic: number };

const DEFAULT_COLUMN_WIDTHS: ColumnWidths = { symbol: 320, bytes: 144, mnemonic: 64 };
const ASSEMBLY_ROW_HEIGHT = DATA_ROW_HEIGHT;
const JUMP_GUTTER_WIDTH = 40;
const COLUMN_GRIP_WIDTH = 6; // w-1 handle + mx-px margins
// Passes listed in the lightning-trace popup for a repeatedly executed row.
const TRACE_POPUP_MAX_PASSES = 20;

// Multi-row selection: `addrs` are selected instruction addresses (uppercase —
// stable across scroll prepends/appends, unlike row indexes); `anchor` is the
// last-clicked row, the range origin for shift-click and the target for
// keyboard actions. Shared empty value so a redundant clear is a no-op render.
interface Selection { addrs: Set<string>; anchor: string | null }
const EMPTY_SELECTION: Selection = { addrs: new Set(), anchor: null };
interface ScrollTarget { address: bigint; alignToTop?: boolean }

function instructionRowIndex(rows: AsmRow[], key: string) {
  return rows.findIndex((row) => row.kind === "insn" && row.insn.address.toUpperCase() === key);
}

interface AssemblyViewProps {
  sessionId?: string;
  /** Identity of the session or opened image receiving passive pseudocode sync. */
  pseudocodeScope: string;
  isPaused?: boolean;
  /** False when no target can serve disassembly requests (session stopped). */
  canLoad?: boolean;
  address?: number;
  registers?: RegisterContext;
  resolveSymbol?: SymbolResolver;
  breakpointAddresses?: Set<string>;
  /** Quick-emulation state (session hosts only) — enables the footer and
   * executed-row highlighting. The PE viewer passes nothing. */
  emulation?: QuickEmulationState;
  onToggleBreakpoint?: (address: string) => void;
  onToggleSingleShotBreakpoint?: (address: string) => void;
  onSetHardwareBreakpoint?: (address: string, hwType: string, hwSize: number) => void;
  onAssemblePatch?: (address: string, assemblyText: string, nopPad?: boolean) => Promise<string | null>;
  /** Restore the original bytes at a patched address. The backend undoes a
   * tracked UI patch when one covers the address, else raw-restores from the
   * on-disk image. */
  onRestoreImageBytes?: (address: string) => void;
  onAddBookmark?: (address: string, asmText: string) => void;
  symbolsRefreshKey?: string;
  /** Session mode: the per-module symbol states behind `symbolsRefreshKey`. */
  symbolStatuses?: AsmSymbolStatus[];
  /** The process's modules, so a symbol load refreshes the listing only when
   *  its module matters to it. */
  modules?: AsmModuleRange[];
  /** Activate the Source tab and reveal an address's source line (context-menu action). */
  onNavigateToSource?: (address: string) => void;
  /** Open the Memory view at an address. Enables clickable memory operands
   * (e.g. `mov rdx, [module!fptr]` — the bracketed reference is the link). */
  onNavigateToMemory?: (address: string) => void;
  /** Highlight the memory region containing an address (context-menu action). */
  onShowInMemoryRegions?: (address: string) => void;
  /** List cross-references to an address (context-menu action; PE viewer). Also
   * offered for the row's branch target / memory operand when it has one. */
  onShowXrefs?: (address: string) => void;
  /** Start process-less emulation at an address (context-menu action; PE viewer). */
  onEmulateFrom?: (address: string) => void;
  /** Non-session disassembly source (PE file on disk). Addresses are VAs. */
  disassemble?: AsmDisassembleFn;
  /** VA to disassemble first when using a file source. */
  initialAddress?: bigint;
  /** Reformat an unsymbolized instruction address (VA) — PE viewer address mode. */
  addressFormatter?: (va: bigint) => string;
  /** Reinterpret a goto-box address before navigating (PE viewer: map an
   * RVA/file-offset typed per the address mode to the VA this view needs). */
  translateGotoInput?: (address: bigint) => bigint;
  /** Unified back/forward history for this view's dock scope. */
  navHistory: NavHistoryStore;
  navigation?: NavigationChannel<string>;
  historyRestore?: NavigationChannel<bigint>;
  /** VA of the top visible instruction; owned by the document. */
  scrollAnchor?: React.MutableRefObject<bigint | null>;
}

export function AssemblyView({ sessionId, pseudocodeScope, isPaused, canLoad, address, registers, resolveSymbol, breakpointAddresses, emulation, onToggleBreakpoint, onToggleSingleShotBreakpoint, onSetHardwareBreakpoint, onAssemblePatch, onRestoreImageBytes, onAddBookmark, symbolsRefreshKey, symbolStatuses, modules, onNavigateToSource, onNavigateToMemory, onShowInMemoryRegions, onShowXrefs, onEmulateFrom, disassemble, initialAddress, addressFormatter, translateGotoInput, navHistory, navigation, historyRestore, scrollAnchor }: AssemblyViewProps) {
  const [addressInput, setAddressInput] = useState("");
  // Inline assembly input state
  const [assembleTarget, setAssembleTarget] = useState<{ address: string; defaultText: string } | null>(null);
  const [assembleError, setAssembleError] = useState<string | null>(null);
  const [nopPad, setNopPad] = useState(() => {
    try { return localStorage.getItem(NOP_PAD_KEY) !== "false"; } catch { return true; }
  });
  const assembleInputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const columnHeadingRef = useRef<HTMLDivElement>(null);
  const virtualizerRef = useRef<Virtualizer<HTMLDivElement, Element>>(null);
  // Multi-row selection (see the Selection type above). Gestures: click =
  // single row, drag / shift-click = contiguous range, ctrl-click = toggle a
  // row in/out (non-contiguous picks).
  const [selection, setSelection] = useState<Selection>(EMPTY_SELECTION);
  const [hoveredJump, setHoveredJump] = useState<{ source: string; target: string } | null>(null);
  // Resizable column widths
  const { columnWidths, handleColumnResizeStart } = useColumnWidths<keyof ColumnWidths>(COLUMN_WIDTHS_KEY, DEFAULT_COLUMN_WIDTHS);
  // Context menu for right-click
  const { contextMenu, openContextMenu, closeContextMenu } = useContextMenu<{ address: string; mnemonic: string; op_str: string; is_patched: boolean }>();
  // What the always-on lightning emulation did from the current PC (session
  // hosts only): per-address deltas and where it stopped. Coverage is simply
  // "this address has a trace", so there is no separate executed set.
  const lightning = emulation?.lightning ?? null;

  const {
    instructions,
    pcAddress,
    isLoading,
    error,
    showBytes,
    compareImage,
    canGoBack,
    canGoForward,
    jumpTarget,
    loadGeneration,
    listingRequest,
    prependSignal,
    appendSeq,
    annotationSeq,
    followSeq,
    goToAddressDirect,
    followJump,
    refresh,
    toggleBytesColumn,
    toggleImageCompare,
    goToPC,
    loadMoreAbove,
    loadMoreBelow,
  } = useAssemblyView({
    sessionId,
    isPaused,
    canLoad,
    pcAddress: address,
    registers,
    resolveSymbol,
    symbolsRefreshKey,
    symbolStatuses,
    modules,
    disassemble,
    initialAddress,
    navHistory,
    navigation,
    historyRestore,
    scrollAnchor,
  });

  // Display rows: instructions plus a label row above each exact-symbol hit.
  const rows = useMemo(() => buildAsmRows(instructions), [instructions]);
  const hasRows = rows.length > 0;
  // An annotation refresh can replace the hovered operand with a label at the
  // same virtual index without a scroll event or a mouseleave.
  useLayoutEffect(() => { setHoveredJump(null); }, [loadGeneration, annotationSeq, hasRows]);
  const jumpLayout = useMemo(() => buildJumpLayout(rows), [rows]);
  const activeRoute = hoveredJump && jumpLayout.bySourceVA.get(hoveredJump.source);

  // Uppercased instruction addresses, computed once per listing change. The
  // selection set is keyed on these, and range expansion slices from this array
  // instead of re-uppercasing every address on every drag mouse-enter.
  const upperAddrs = useMemo(
    () => instructions.map((inst) => inst.address.toUpperCase()),
    [instructions]
  );

  // Address → position in the listing, for expanding selection endpoints into
  // the contiguous rows between them.
  const addrIndex = useMemo(() => {
    const m = new Map<string, number>();
    upperAddrs.forEach((a, i) => m.set(a, i));
    return m;
  }, [upperAddrs]);

  // Telemetry: this view's render cost, and the moment a step's result — the
  // new PC row — is committed here.
  usePerfRender("asm");
  useLayoutEffect(() => {
    if (!perfStepPending()) return;
    perfAsmCommitted(sessionId, () => pcAddress !== null && addrIndex.has(`0x${pcAddress.toString(16)}`.toUpperCase()));
  }, [sessionId, pcAddress, addrIndex]);

  // All instruction addresses between two endpoints, inclusive. Falls back to
  // just the destination when an endpoint left the loaded range (full replace).
  const rangeSet = useCallback((a: string, b: string): Set<string> => {
    const ia = addrIndex.get(a);
    const ib = addrIndex.get(b);
    if (ia === undefined || ib === undefined) return new Set([b]);
    const [lo, hi] = ia <= ib ? [ia, ib] : [ib, ia];
    const s = new Set<string>();
    for (let i = lo; i <= hi; i++) s.add(upperAddrs[i]);
    return s;
  }, [addrIndex, upperAddrs]);

  // Drag-selection anchor while the left button is held on a row; null when
  // not dragging. Ended by window mouseup, or by entering a row with the
  // button no longer down (mouseup happened outside the window).
  const dragAnchorRef = useRef<string | null>(null);
  const handleRowMouseDown = useCallback((e: React.MouseEvent, addr: string) => {
    if (e.button !== 0) return;
    // Rows own their selection — stop the browser starting a native text
    // selection underneath the row-drag (click still fires for links).
    e.preventDefault();
    const a = addr.toUpperCase();
    if (e.ctrlKey || e.metaKey) {
      setSelection((prev) => {
        const addrs = new Set(prev.addrs);
        if (addrs.has(a)) addrs.delete(a); else addrs.add(a);
        return { addrs, anchor: a };
      });
    } else if (e.shiftKey) {
      setSelection((prev) =>
        prev.anchor
          ? { addrs: rangeSet(prev.anchor, a), anchor: prev.anchor }
          : { addrs: new Set([a]), anchor: a }
      );
    } else {
      dragAnchorRef.current = a;
      setSelection({ addrs: new Set([a]), anchor: a });
    }
  }, [rangeSet]);

  const handleRowMouseEnter = useCallback((e: React.MouseEvent, addr: string, route?: JumpRoute) => {
    if (route) setHoveredJump({ source: route.sourceVA, target: route.targetVA });
    const anchor = dragAnchorRef.current;
    if (anchor === null) return;
    if (e.buttons !== 1) {
      dragAnchorRef.current = null;
      return;
    }
    setSelection({ addrs: rangeSet(anchor, addr.toUpperCase()), anchor });
  }, [rangeSet]);

  useEffect(() => {
    const endDrag = () => { dragAnchorRef.current = null; };
    window.addEventListener("mouseup", endDrag);
    return () => window.removeEventListener("mouseup", endDrag);
  }, []);

  // Session hosts: drop the selection when the session resumes/ends so a stale
  // range doesn't resurface at the next pause. File mode (PE viewer) has no
  // pause lifecycle. Bail out when already empty so single-stepping doesn't
  // force a render per resume.
  useEffect(() => {
    if (!disassemble && !isPaused) {
      setSelection((prev) => (prev.addrs.size || prev.anchor ? EMPTY_SELECTION : prev));
    }
  }, [disassemble, isPaused]);

  const handleJumpTargetClick = useCallback((jumpTarget: string, sourceAddress: string) => {
    try {
      followJump(BigInt(jumpTarget), BigInt(sourceAddress));
    } catch {
      console.error("Invalid jump target:", jumpTarget);
    }
  }, [followJump]);

  const handleNavigateToEmulationAddress = useCallback((addr: string) => {
    goToAddressDirect(BigInt(addr));
  }, [goToAddressDirect]);

  // Stable row handlers so the memoized InstructionRow can bail out of
  // unrelated parent re-renders (emulation results, hover state, scrolling).
  // Selection itself is handled on mousedown; click only does the passive
  // sync of the code views (a mounted Source / Pseudocode tab scrolls to the
  // matching line; neither steals the active tab).
  const handleRowClick = useCallback((addr: string) => {
    if (!disassemble) sourceNavigation.request(addr);
    pseudocodeNavigation.request({ scope: pseudocodeScope, address: addr });
  }, [pseudocodeScope, disassemble]);

  // Right-click keeps an existing multi-selection (so the menu can act on it)
  // but collapses to the clicked row when it lands outside the selection —
  // the standard list-view contract. The functional update reads the current
  // selection without a mirror ref, and returning `prev` when the row is
  // already selected keeps the callback a no-op re-render.
  const handleRowContextMenu = useCallback((e: React.MouseEvent, addr: string, mnemonic: string, opStr: string, isPatched: boolean) => {
    const a = addr.toUpperCase();
    setSelection((prev) => (prev.addrs.has(a) ? prev : { addrs: new Set([a]), anchor: a }));
    openContextMenu(e, { address: addr, mnemonic, op_str: opStr, is_patched: isPatched });
  }, [openContextMenu]);

  // Memory-operand click → open the Memory view at the referenced address.
  // Kept stable (ref indirection) so the memoized InstructionRow doesn't
  // re-render when the host re-creates its navigation callback.
  const onNavigateToMemoryRef = useRef(onNavigateToMemory);
  useEffect(() => { onNavigateToMemoryRef.current = onNavigateToMemory; }, [onNavigateToMemory]);
  const handleMemRefClick = useCallback((addr: string) => {
    onNavigateToMemoryRef.current?.(addr);
  }, []);

  // Lightning-trace hover popup: one fixed-position panel beside the cursor.
  // Only rows that carry a trace attach the handlers, so untouched rows stay
  // cheap (and the handler identities are stable, so memoized rows stay memoized).
  const tracePopup = useHoverPopup<string>();
  const tracePopupRow = tracePopup.target ? lightning?.byAddress.get(tracePopup.target) ?? null : null;

  const handleJumpTargetHover = useCallback((source: Instruction | null) => {
    if (!source?.jump_target?.trim()) {
      setHoveredJump(null);
      return;
    }
    try {
      setHoveredJump({
        source: source.address,
        target: `0X${BigInt(source.jump_target).toString(16).toUpperCase()}`,
      });
    } catch {
      setHoveredJump(null);
    }
  }, []);

  // Latest rows for the auto-scroll effects, WITHOUT them depending on
  // `rows` — a scroll extension (prepend/append) grows that array but
  // must NOT re-fire PC-follow/jump scrolling; those effects gate on
  // `loadGeneration` (bumped only on a full replace) instead. Synced in a layout
  // effect so every passive effect sees the fresh rows regardless of
  // declaration order.
  const rowsForScrollRef = useRef(rows);
  useLayoutEffect(() => { rowsForScrollRef.current = rows; }, [rows]);

  // Last requested centering target — re-applied when a hidden dock tab
  // becomes visible again (see the ResizeObserver effect below).
  const centerTargetRef = useRef<ScrollTarget | null>(null);
  const waitingToReveal = useRef(false);
  const loadingForScroll = useRef(isLoading);
  useLayoutEffect(() => { loadingForScroll.current = isLoading; }, [isLoading]);
  const centerSequence = useRef(0);
  const gestureRequest = useRef<number | null>(null);
  const anchor = jumpTarget?.address ?? pcAddress ?? initialAddress ?? null;
  const alignToTop = jumpTarget?.alignToTop;

  const recordVisibleAnchor = useCallback((el: HTMLElement) => {
    if (!scrollAnchor || el.clientHeight === 0 || waitingToReveal.current) return;
    const rows = rowsForScrollRef.current;
    let index = Math.floor(el.scrollTop / ASSEMBLY_ROW_HEIGHT);
    while (index < rows.length && rows[index].kind === 'label') index++;
    const row = rows[index];
    if (row?.kind !== 'insn') return;
    const address = BigInt(row.insn.address);
    scrollAnchor.current = address;
    // Keep the actual visible instruction if a mounted dock tab is hidden.
    centerTargetRef.current = { address, alignToTop: true };
  }, [scrollAnchor]);

  const markScrollGesture = useCallback(() => {
    gestureRequest.current = listingRequest.current;
    centerTargetRef.current = null;
    waitingToReveal.current = false;
    centerSequence.current++;
  }, [listingRequest]);

  const scrollToInstruction = useCallback((target: ScrollTarget) => {
    centerTargetRef.current = target;
    waitingToReveal.current = !!scrollAnchor;
    const sequence = ++centerSequence.current;
    const request = listingRequest.current;
    const apply = () => {
      if (sequence !== centerSequence.current || request !== listingRequest.current) return;
      if (scrollAnchor && loadingForScroll.current) return;
      // rc-dock keeps inactive tabs mounted at zero size; scrolling a 0-height
      // viewport computes a clamped offset of 0 and "succeeds". Bail instead —
      // the visibility observer re-centers when the tab is shown.
      const el = virtualizerRef.current?.scrollElement;
      if (!el || el.clientHeight === 0) return;
      const key = `0X${target.address.toString(16).toUpperCase()}`;
      // Target the instruction row, not its label — centering the instruction
      // keeps the label visible one row above.
      const index = instructionRowIndex(rowsForScrollRef.current, key);
      if (index >= 0) {
        // Center against the live viewport height, not the virtualizer's cached
        // rect: that rect is measured once at mount and then only refreshed by
        // its ResizeObserver, so a centering that runs before the observer has
        // caught up with the pane's real size (a remount into a dock layout, a
        // slow frame under load) would "center" against a zero or stale height
        // and land the row at the top instead. Rows are fixed-height, so the
        // row's offset is its index times the row height.
        const offset = index * ASSEMBLY_ROW_HEIGHT - (target.alignToTop ? 0 : (el.clientHeight - ASSEMBLY_ROW_HEIGHT) / 2);
        if (scrollAnchor) {
          el.scrollTop = Math.max(0, offset);
          waitingToReveal.current = false;
          recordVisibleAnchor(el);
        } else {
          virtualizerRef.current?.scrollToOffset(Math.max(0, offset), { align: 'start' });
        }
      }
    };
    applyOverFrames(apply);
  }, [listingRequest, scrollAnchor, recordVisibleAnchor]);

  // Go-to-PC button: hand control back to PC-follow, then re-center the PC row
  // if it's already loaded (a reload re-centers via the PC scroll effect).
  const handleGoToPC = useCallback(() => {
    goToPC();
    gestureRequest.current = null;
    if (pcAddress !== null) scrollToInstruction({ address: pcAddress });
  }, [goToPC, pcAddress, scrollToInstruction]);

  // A new navigation outranks old scrolling, even if it stays in the listing.
  useLayoutEffect(() => {
    gestureRequest.current = null;
    if (anchor !== null) scrollToInstruction({ address: anchor, alignToTop });
    else {
      centerTargetRef.current = null;
      waitingToReveal.current = false;
      centerSequence.current++;
    }
  }, [anchor, alignToTop, jumpTarget, followSeq, scrollToInstruction]);

  // A replacement can arrive after the user has wheeled on the old rows.
  const handledLoad = useRef(loadGeneration);
  // Center the new listing only if that request still owns the viewport.
  useLayoutEffect(() => {
    if (handledLoad.current === loadGeneration) return;
    handledLoad.current = loadGeneration;
    if (anchor !== null && gestureRequest.current !== listingRequest.current) {
      scrollToInstruction({ address: anchor, alignToTop });
    } else if (virtualizerRef.current?.scrollElement) {
      recordVisibleAnchor(virtualizerRef.current.scrollElement);
    }
  }, [anchor, alignToTop, loadGeneration, listingRequest, scrollToInstruction, recordVisibleAnchor]);

  // A PC move (or goto) that lands while the Disassembly tab is hidden scrolls
  // a 0-height viewport into nowhere — re-center once the panel is shown.
  useRecenterOnReveal(virtualizerRef, hasRows, centerTargetRef, scrollToInstruction);

  // Selection marks the exact navigation target, not the file's entry or PC.
  // Re-assert it when the replacement that fulfills the navigation arrives.
  useEffect(() => {
    if (jumpTarget !== null && !jumpTarget.alignToTop) {
      const key = `0X${jumpTarget.address.toString(16).toUpperCase()}`;
      setSelection({ addrs: new Set([key]), anchor: key });
    }
  }, [jumpTarget, loadGeneration]);

  // After a prepend, content grew by `count` rows above the viewport. Bump the
  // scroll element's offset by the same amount, synchronously (pre-paint), so the
  // rows the user was looking at stay put — no visible jump. Direct scrollTop
  // adjustment sidesteps the virtualizer's pending-scroll logic.
  // Either initial context edge can free a clamped anchor. Re-center only
  // while navigation still owns the viewport, never against a wheel gesture.
  const handledPrependRef = useRef(prependSignal);
  const handledAppend = useRef(appendSeq);
  useLayoutEffect(() => {
    const prepended = prependSignal !== handledPrependRef.current;
    if (!prepended && appendSeq === handledAppend.current) return;
    handledPrependRef.current = prependSignal;
    handledAppend.current = appendSeq;
    if (prepended) {
      const el = virtualizerRef.current?.scrollElement;
      if (el) el.scrollTop += prependSignal.count * ASSEMBLY_ROW_HEIGHT;
    }
    if (anchor !== null && gestureRequest.current !== listingRequest.current) {
      scrollToInstruction({ address: anchor, alignToTop });
    } else if (virtualizerRef.current?.scrollElement) {
      recordVisibleAnchor(virtualizerRef.current.scrollElement);
    }
  }, [prependSignal, appendSeq, anchor, alignToTop, listingRequest, scrollToInstruction, recordVisibleAnchor]);

  // An in-place annotation refresh (symbols landed) can add or remove label
  // rows above the viewport. Keep the instruction at the top of the viewport
  // where it was, synchronously (pre-paint), so the listing does not jump.
  const rowsBeforeRef = useRef(rows);
  const handledAnnotationRef = useRef(annotationSeq);
  useLayoutEffect(() => {
    const before = rowsBeforeRef.current;
    rowsBeforeRef.current = rows;
    if (annotationSeq === handledAnnotationRef.current) return;
    handledAnnotationRef.current = annotationSeq;
    const el = virtualizerRef.current?.scrollElement;
    if (!el || before === rows) return;
    let top = Math.floor(el.scrollTop / ASSEMBLY_ROW_HEIGHT);
    while (top < before.length && before[top].kind !== 'insn') top++;
    const anchor = before[top];
    if (!anchor || anchor.kind !== 'insn') return;
    const address = anchor.insn.address;
    const now = rows.findIndex((r) => r.kind === 'insn' && r.insn.address === address);
    if (now >= 0 && now !== top) el.scrollTop += (now - top) * ASSEMBLY_ROW_HEIGHT;
  }, [rows, annotationSeq]);

  // Leave a viewport of runway so an extension can land before the user
  // reaches the hard edge. Only wheel input and actual scrollbar drags call
  // this; centering, clamping, and prepend compensation do not chain reads.
  const maybeExtendAtEdges = useCallback((el: HTMLElement, offset: number, only?: 'above' | 'below') => {
    const threshold = Math.max(ASSEMBLY_ROW_HEIGHT * 8, el.clientHeight);
    if (only !== 'below' && offset <= threshold) loadMoreAbove();
    if (only !== 'above' && el.scrollHeight - (offset + el.clientHeight) <= threshold) loadMoreBelow();
  }, [loadMoreAbove, loadMoreBelow]);

  // Label rows span the address and visible byte columns, including their grips.
  const preGutterWidth = columnWidths.symbol + COLUMN_GRIP_WIDTH +
    (showBytes ? columnWidths.bytes + COLUMN_GRIP_WIDTH : 0);
  const rowMinWidth = `${16 /* padding */ + 32 /* PC + breakpoint */ + preGutterWidth +
    JUMP_GUTTER_WIDTH + columnWidths.mnemonic + COLUMN_GRIP_WIDTH + 160 /* operands */}px`;

  const { headerInnerRef, syncScrollLeft } = useHeaderScrollSync(
    rowMinWidth,
    () => virtualizerRef.current?.scrollElement,
  );

  const scrollbarPointer = useRef<number | null>(null);
  const handleViewportScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setHoveredJump(null);
    const el = e.currentTarget;
    syncScrollLeft(el.scrollLeft);
    recordVisibleAnchor(el);
    if (scrollbarPointer.current !== null) maybeExtendAtEdges(el, el.scrollTop);
  }, [syncScrollLeft, maybeExtendAtEdges, recordVisibleAnchor]);

  useEffect(() => {
    const panel = containerRef.current;
    const toolbar = panel?.querySelector<HTMLElement>(':scope > [data-slot="panel-toolbar"]');
    const heading = columnHeadingRef.current;
    if (!panel) return;
    const ownsVerticalScrollbar = (target: Node, viewport: HTMLElement) =>
      target instanceof Element &&
      target.closest('[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]')?.parentElement === viewport.parentElement;

    const wheel = (e: WheelEvent, fromChrome: boolean) => {
      if (e.defaultPrevented || e.shiftKey || e.ctrlKey || e.deltaY === 0 ||
          Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      const el = virtualizerRef.current?.scrollElement;
      if (!el || el.clientHeight === 0 || !(e.target instanceof Node)) return;
      // Radix also scrolls natively over the viewport's sibling scrollbar.
      if (fromChrome ? !e.cancelable : !el.contains(e.target) && !ownsVerticalScrollbar(e.target, el)) return;
      const mode = e.deltaMode;
      const delta = e.deltaY * (mode === WheelEvent.DOM_DELTA_LINE ? ASSEMBLY_ROW_HEIGHT
        : mode === WheelEvent.DOM_DELTA_PAGE ? el.clientHeight : 1);
      markScrollGesture();
      if (fromChrome) {
        e.preventDefault();
        el.scrollTop += delta;
      }
      // A wheel at the hard edge may not fire scroll at all. For native
      // scrolling, look ahead by the delta without writing the offset.
      maybeExtendAtEdges(el, el.scrollTop + (fromChrome ? 0 : delta), delta < 0 ? 'above' : 'below');
    };
    const nativeWheel = (e: WheelEvent) => wheel(e, false);
    const chromeWheel = (e: WheelEvent) => wheel(e, true);
    const startDrag = (e: PointerEvent) => {
      const el = virtualizerRef.current?.scrollElement;
      if (e.button !== 0 || !el || !(e.target instanceof Node) || !ownsVerticalScrollbar(e.target, el)) return;
      scrollbarPointer.current = e.pointerId;
      markScrollGesture();
    };
    const endDrag = (e: PointerEvent) => {
      if (scrollbarPointer.current === e.pointerId) scrollbarPointer.current = null;
    };
    panel.addEventListener('wheel', nativeWheel, { passive: true });
    toolbar?.addEventListener('wheel', chromeWheel, { passive: false });
    heading?.addEventListener('wheel', chromeWheel, { passive: false });
    panel.addEventListener('pointerdown', startDrag, true);
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    return () => {
      panel.removeEventListener('wheel', nativeWheel);
      toolbar?.removeEventListener('wheel', chromeWheel);
      heading?.removeEventListener('wheel', chromeWheel);
      panel.removeEventListener('pointerdown', startDrag, true);
      window.removeEventListener('pointerup', endDrag);
      window.removeEventListener('pointercancel', endDrag);
      scrollbarPointer.current = null;
    };
  }, [hasRows, markScrollGesture, maybeExtendAtEdges]);

  // Keyboard shortcuts — chord-based lookup via keybinding context
  const { reverseLookup, getKeybinding } = useKeybindingContext();

  // Keyboard actions target the last-clicked row.
  const selectedAddress = selection.anchor;

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const chord = keyboardEventToChord(e);
      if (!chord) return;

      const action = reverseLookup.get(chord);
      // Back/forward chords are app-wide (handled in App), not here.
      if (action === "assembly.toggleBreakpoint") {
        e.preventDefault();
        const addr = selectedAddress ?? (pcAddress !== null ? `0X${pcAddress.toString(16).toUpperCase()}` : null);
        if (addr && onToggleBreakpoint) onToggleBreakpoint(addr);
      } else if (chord === " " && selectedAddress && onAssemblePatch && !assembleTarget) {
        e.preventDefault();
        const inst = instructions.find(i => i.address.toUpperCase() === selectedAddress);
        const defaultText = inst ? `${inst.mnemonic} ${inst.op_str}`.trim() : "";
        setAssembleTarget({ address: selectedAddress, defaultText });
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [reverseLookup, selectedAddress, pcAddress, onToggleBreakpoint, onAssemblePatch, assembleTarget, instructions]);

  // Determine content to show. A "no active process" / "must be paused" condition
  // isn't a real error — treat it as the neutral empty state ("No disassembly
  // available") rather than a red error box (e.g. in non-invasive Open sessions
  // before an address is chosen).
  const benignUnavailable = error !== null && isBenignSessionError(error);
  const showInstructions = hasRows;
  const showErrorState = error !== null && !benignUnavailable;
  // The loading state replaces the empty state only for a load slow enough to
  // be worth announcing. A view with nothing to show re-asks on every pause
  // (unreadable code, a target that keeps running); each of those is over in
  // milliseconds, and swapping the two states that fast is a flicker. The very
  // first load has no empty state to hold on to and shows "loading" at once.
  const slowLoad = useDelayedFlag(isLoading, LOADING_STATE_DELAY_MS);
  const idleEmpty = !showInstructions && !isLoading && !showErrorState;
  const wasEmptyRef = useRef(false);
  useEffect(() => {
    if (!isLoading) wasEmptyRef.current = idleEmpty;
  }, [isLoading, idleEmpty]);
  const showLoadingState = isLoading && !showInstructions && !error && (slowLoad || !wasEmptyRef.current);
  // Catch-all so the panel is NEVER blank: whenever there are no instructions to
  // render and we're not mid-load or showing an error, fall back to the neutral
  // empty state. Covers "no address entered yet" AND "disassembled an address
  // whose memory was unreadable/undecodable, so nothing came back" — the latter
  // previously left every state false and rendered an empty panel.
  const showEmptyState = !showInstructions && !showLoadingState && !showErrorState;
  // Session mode with no process: the panel can't load anything, so its controls
  // are dead and the empty state is the shared no-process one. (`disassemble`
  // mode is the PE-file host, which has no session and always can load.)
  const noProcess = !disassemble && canLoad === false;
  // The right-clicked row's branch target or static memory operand, when it
  // has one (the "Xrefs to Target" entry).
  const contextMenuTarget = (() => {
    if (!contextMenu || !onShowXrefs) return null;
    const row = instructions.find((i) => i.address.toUpperCase() === contextMenu.data.address.toUpperCase());
    return row?.jump_target ?? row?.mem_ref ?? null;
  })();

  return (
    <DockPanel ref={containerRef} data-testid="assembly-panel">
      {/* Toolbar */}
      <PanelToolbar>
        {/* Go-to address input */}
        <AddressExpressionInput
          value={addressInput}
          onChange={setAddressInput}
          onResolve={(addr) => goToAddressDirect(translateGotoInput ? translateGotoInput(addr) : addr)}
          registers={registers}
          resolveSymbol={resolveSymbol}
          sessionId={sessionId}
          className="flex-1 max-w-md"
          inputClassName="flex-1"
          historyKey="disasm-goto"
          disabled={noProcess}
        />

        {/* Navigation back/forward */}
        <div className="flex items-center gap-1">
          <Button
            variant="outline"
            size="icon-xs"
            onClick={() => navHistory.goBack()}
            disabled={!canGoBack}
            title={`Go back (${getKeybinding("assembly.goBack")})`}
          >
            <ArrowLeft />
          </Button>
          <Button
            variant="outline"
            size="icon-xs"
            onClick={() => navHistory.goForward()}
            disabled={!canGoForward}
            title={`Go forward (${getKeybinding("assembly.goForward")})`}
          >
            <ArrowRight />
          </Button>
        </div>

        {/* Go to current PC (session mode only — file mode has no PC) */}
        {!disassemble && (
          <Button
            variant="outline"
            size="icon-xs"
            onClick={handleGoToPC}
            disabled={pcAddress === null}
            title="Go to PC (RIP)"
          >
            <LocateFixed />
          </Button>
        )}

        {/* Refresh */}
        <Button
          variant="outline"
          size="icon-xs"
          onClick={refresh}
          disabled={isLoading || noProcess}
          title="Refresh"
        >
          <RefreshCw className={cn(isLoading && "animate-spin")} />
        </Button>

        {/* Spacer */}
        <div className="flex-1" />

        {/* View settings live behind "…" so the toolbar stays short */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-xs" title="View settings" data-testid="asm-more-menu">
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {/* Bytes column */}
            <DropdownMenuCheckboxItem
              checked={showBytes}
              onCheckedChange={() => toggleBytesColumn()}
              data-testid="asm-bytes-toggle"
            >
              Bytes column
            </DropdownMenuCheckboxItem>
            {/* Patch comparison (session mode only — file mode has no live image to diff) */}
            {!disassemble && (
              <DropdownMenuCheckboxItem
                checked={compareImage}
                onCheckedChange={() => toggleImageCompare()}
                data-testid="asm-image-patches-toggle"
                title="Highlight code that differs from the on-disk image (patches/hooks)"
              >
                Image Patches
              </DropdownMenuCheckboxItem>
            )}
            {emulation && (
              <DropdownMenuCheckboxItem
                checked={emulation.lightningEnabled}
                onCheckedChange={(on) => emulation.setLightningEnabled(on === true)}
                data-testid="asm-lightning-toggle"
              >
                Lightning emulation
              </DropdownMenuCheckboxItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </PanelToolbar>

      {/* Inline assembly input */}
      {assembleTarget && (
        <div className="shrink-0 border-b border-border bg-muted/40">
          <div className="flex items-center gap-2 px-2 py-1.5">
            <span className="text-xs font-mono text-muted-foreground shrink-0">
              Assemble @ {assembleTarget.address}:
            </span>
            <HistoryInput
              historyKey="assemble-instr"
              ref={assembleInputRef}
              defaultValue={assembleTarget.defaultText}
              placeholder="e.g. nop, mov eax, 1"
              inputSize="xs"
              className={cn("flex-1 font-mono", assembleError && "border-syn-invalid focus-visible:ring-syn-invalid")}
              onChange={() => { if (assembleError) setAssembleError(null); }}
              onKeyDown={async (e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  const text = (e.target as HTMLInputElement).value.trim();
                  if (text && onAssemblePatch) {
                    const err = await onAssemblePatch(assembleTarget.address, text, nopPad);
                    if (err) {
                      setAssembleError(err);
                      return;
                    }
                    pushInputHistory("assemble-instr", text);
                  }
                  setAssembleError(null);
                  setAssembleTarget(null);
                } else if (e.key === "Escape") {
                  setAssembleError(null);
                  setAssembleTarget(null);
                }
              }}
              autoFocus
            />
            <div className="flex items-center gap-1.5 shrink-0">
              <Label htmlFor="nop-pad" className="text-xs whitespace-nowrap">NOPs</Label>
              <Switch
                id="nop-pad"
                size="xs"
                checked={nopPad}
                onCheckedChange={(checked) => {
                  setNopPad(checked);
                  try { localStorage.setItem(NOP_PAD_KEY, String(checked)); } catch {}
                }}
              />
            </div>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => { setAssembleError(null); setAssembleTarget(null); }}
            >
              Cancel
            </Button>
          </div>
          {assembleError && (
            <div className="px-2 pb-1.5 text-xs text-syn-invalid font-mono truncate" title={assembleError}>
              {assembleError}
            </div>
          )}
        </div>
      )}

      {/* Column header - fixed vertically, follows horizontal scroll */}
      {showInstructions && (
        <div ref={columnHeadingRef} className="shrink-0 overflow-hidden border-b border-border">
          <div
            ref={headerInnerRef}
            style={{ minWidth: rowMinWidth }}
            className="flex items-center px-2 py-0.5 font-mono text-xs text-foreground/60 select-none"
          >
            <span className="w-4 shrink-0" />
            <span className="w-4 shrink-0" />
            <span className="shrink-0 truncate" style={{ width: columnWidths.symbol }}>Address</span>
            <div className={COLUMN_GRIP_CLASS} onMouseDown={(e) => handleColumnResizeStart("symbol", e)} />
            {showBytes && (
              <>
                <span className="shrink-0 truncate" style={{ width: columnWidths.bytes }}>Bytes</span>
                <div className={COLUMN_GRIP_CLASS} onMouseDown={(e) => handleColumnResizeStart("bytes", e)} />
              </>
            )}
            <JumpSpacer />
            <span className="shrink-0 truncate" style={{ width: columnWidths.mnemonic }}>Mnemonic</span>
            <div className={COLUMN_GRIP_CLASS} onMouseDown={(e) => handleColumnResizeStart("mnemonic", e)} />
            <span className="flex-1">Operands</span>
          </div>
        </div>
      )}

      {/* Main content area */}
      {showInstructions ? (
        <VirtualizedList
          items={rows}
          rowHeight={ASSEMBLY_ROW_HEIGHT}
          overscan={30}
          className="flex-1 min-h-0"
          minContentWidth={rowMinWidth}
          virtualizerRef={virtualizerRef}
          onViewportScroll={handleViewportScroll}
          renderItem={(row, index) => {
            const activeSource = activeRoute && activeRoute.first <= index && index <= activeRoute.last
              ? activeRoute.sourceVA : undefined;
            if (row.kind === 'label') {
              return <LabelRow symbol={row.symbol} address={row.address} width={preGutterWidth}
                layout={jumpLayout} index={index} activeSource={activeSource} />;
            }
            const inst = row.insn;
            const instAddrUpper = inst.address.toUpperCase();
            // pcAddress is already nulled while running/stopped (stale event
            // address) by useAssemblyView, so a plain null check suffices.
            const isPC = pcAddress !== null && instAddrUpper === `0X${pcAddress.toString(16).toUpperCase()}`;
            const isHoverTarget = instAddrUpper === hoveredJump?.target;
            const hasBreakpoint = breakpointAddresses?.has(instAddrUpper) ?? false;
            const isGhostPC = lightning !== null && lightning.finalPc === instAddrUpper;
            const rowTrace = lightning?.byAddress.get(instAddrUpper) ?? null;

            return (
              <InstructionRow
                instruction={inst}
                isPC={isPC}
                isGhostPC={isGhostPC}
                rowTrace={rowTrace}
                isSelected={selection.addrs.has(instAddrUpper)}
                isHoverTarget={isHoverTarget}
                layout={jumpLayout}
                index={index}
                activeSource={activeSource}
                hasBreakpoint={hasBreakpoint}
                isPatched={inst.is_patched ?? false}
                showBytes={showBytes}
                columnWidths={columnWidths}
                addressFormatter={addressFormatter}
                onClick={handleRowClick}
                onMouseDown={handleRowMouseDown}
                onMouseEnter={handleRowMouseEnter}
                onJumpTargetClick={handleJumpTargetClick}
                onJumpTargetHover={handleJumpTargetHover}
                onMemRefClick={onNavigateToMemory ? handleMemRefClick : undefined}
                onContextMenu={handleRowContextMenu}
                onTraceHover={tracePopup.show}
                onTraceMove={tracePopup.move}
                onTraceLeave={tracePopup.leave}
              />
            );
          }}
        />
      ) : (
        <PanelBody>
          {showEmptyState && (noProcess && sessionId ? (
            <ProcessUnavailableState icon={Cpu} what="Disassembly" />
          ) : (
            <EmptyState
              icon={<Cpu className={STATE_ICON_CLASS} />}
              title="No disassembly available"
              subtitle="Enter an address or symbol above to disassemble"
            />
          ))}
          {showErrorState && (
            <div className="flex items-center justify-center h-full text-syn-invalid p-4">
              <div className="text-center">
                <p>Error loading disassembly:</p>
                <p className="text-sm mt-1 font-mono">{error}</p>
              </div>
            </div>
          )}
          {/* Same icon, same box as the empty state above: only the title changes. */}
          {showLoadingState && <LoadingState icon={Cpu} title="Loading disassembly..." />}
        </PanelBody>
      )}

      {/* Quick Emulation footer — session hosts pass `emulation`; the PE viewer doesn't */}
      {emulation && <EmulationQuickView emulation={emulation} onNavigateToAddress={handleNavigateToEmulationAddress} />}

      {/* Lightning-trace hover popup (beside the cursor, interactive) */}
      {tracePopupRow && (
        <HoverPopupPanel
          data-testid="asm-trace-popup"
          x={tracePopup.pos.x}
          y={tracePopup.pos.y}
          width={440}
          height={320}
          className="max-w-lg"
          {...tracePopup.popupProps}
        >
          {/* The row itself, untruncated: operands and values are clipped in the listing. */}
          <div className="mb-1 pb-1 border-b border-border/50">
            <div className="text-muted-foreground">
              {tracePopupRow.last.address.toLowerCase()}
              {tracePopupRow.last.symbol && <span className="ml-2">{tracePopupRow.last.symbol}</span>}
            </div>
            <div className="whitespace-pre-wrap">
              {tracePopupRow.last.mnemonic} {tracePopupRow.last.opStr}
            </div>
            {tracePopupRow.last.changes && (
              <div className="text-syn-accent whitespace-pre-wrap">{tracePopupRow.last.changes}</div>
            )}
          </div>
          {tracePopupRow.count > 1 && (
            <div className="mb-1">
              <div className="font-medium mb-0.5">Executed ×{tracePopupRow.count}</div>
              <pre className="text-[10px] text-muted-foreground whitespace-pre-wrap">
                {tracePopupRow.steps.slice(-TRACE_POPUP_MAX_PASSES).map((st) =>
                  `#${st.index}: ${formatStepValues(st, " | ")}`
                ).join("\n")}
                {tracePopupRow.count > TRACE_POPUP_MAX_PASSES ? `\n… and ${tracePopupRow.count - TRACE_POPUP_MAX_PASSES} earlier` : ""}
              </pre>
            </div>
          )}
          <TraceStepDetails step={tracePopupRow.last} />
        </HoverPopupPanel>
      )}

      {/* Context Menu */}
      {contextMenu && (
        <ContextMenu x={contextMenu.x} y={contextMenu.y} onClose={closeContextMenu} className="min-w-[180px]">
          {onToggleBreakpoint && (
            <ContextMenuItem
              icon={<Circle className="text-destructive" />}
              onClick={() => onToggleBreakpoint(contextMenu.data.address)}
            >
              {breakpointAddresses?.has(contextMenu.data.address.toUpperCase()) ? "Remove Breakpoint" : "Toggle Breakpoint"}
            </ContextMenuItem>
          )}
          {onToggleSingleShotBreakpoint && !breakpointAddresses?.has(contextMenu.data.address.toUpperCase()) && (
            <ContextMenuItem
              icon={<Zap className="text-destructive" />}
              onClick={() => onToggleSingleShotBreakpoint(contextMenu.data.address)}
            >
              Add Single-Shot Breakpoint
            </ContextMenuItem>
          )}
          {onSetHardwareBreakpoint && (
            <ContextMenuItem
              icon={<CircleDot className="text-destructive" />}
              onClick={() => onSetHardwareBreakpoint(contextMenu.data.address, "Execute", 1)}
            >
              Add Hardware Breakpoint
            </ContextMenuItem>
          )}
          {onAssemblePatch && (
            <ContextMenuItem
              icon={<Wrench className="text-syn-patched" />}
              onClick={() => {
                const defaultText = `${contextMenu.data.mnemonic} ${contextMenu.data.op_str}`.trim();
                setAssembleTarget({ address: contextMenu.data.address, defaultText });
              }}
            >
              Assemble...
            </ContextMenuItem>
          )}
          {contextMenu.data.is_patched && onRestoreImageBytes && (
            <ContextMenuItem
              icon={<Undo2 className="text-syn-patched" />}
              onClick={() => onRestoreImageBytes(contextMenu.data.address)}
            >
              Restore Original Bytes
            </ContextMenuItem>
          )}
          {onAddBookmark && (
            <ContextMenuItem
              icon={<Bookmark className="text-syn-link" />}
              onClick={() => {
                const asm = `${contextMenu.data.mnemonic} ${contextMenu.data.op_str}`.trim();
                onAddBookmark(contextMenu.data.address, asm);
              }}
            >
              Add to Bookmarks
            </ContextMenuItem>
          )}
          {onNavigateToSource && (
            <ContextMenuItem
              icon={<FileCode className="text-syn-link" />}
              onClick={() => onNavigateToSource(contextMenu.data.address)}
            >
              Show Source
            </ContextMenuItem>
          )}
          {onShowInMemoryRegions && (
            <ContextMenuItem
              icon={<HardDrive className="text-syn-link" />}
              onClick={() => onShowInMemoryRegions(contextMenu.data.address)}
            >
              Go to Memory Region
            </ContextMenuItem>
          )}
          {onEmulateFrom && (
            <ContextMenuItem
              icon={<Play className="text-syn-accent" />}
              onClick={() => onEmulateFrom(contextMenu.data.address)}
            >
              Emulate from Here
            </ContextMenuItem>
          )}
          {onShowXrefs && (
            <>
              <ContextMenuItem
                icon={<Crosshair className="text-syn-link" />}
                onClick={() => onShowXrefs(contextMenu.data.address)}
              >
                Xrefs to This Address
              </ContextMenuItem>
              {contextMenuTarget && (
                <ContextMenuItem
                  icon={<Crosshair className="text-syn-link" />}
                  onClick={() => onShowXrefs(contextMenuTarget)}
                >
                  Xrefs to Target {addressFormatter ? addressFormatter(BigInt(contextMenuTarget)) : contextMenuTarget}
                </ContextMenuItem>
              )}
            </>
          )}
          <ContextMenuItem
            icon={<Copy className="text-muted-foreground" />}
            onClick={() => copyToClipboard(contextMenu.data.address, "address")}
          >
            Copy Address
          </ContextMenuItem>
          <ContextMenuItem
            icon={<Copy className="text-muted-foreground" />}
            onClick={() => {
              // Listing order, and drops selected addresses that left the
              // loaded range — the selection set itself is unordered.
              const selected = instructions.filter((i) => selection.addrs.has(i.address.toUpperCase()));
              const text = selected.length > 0
                ? formatInstructionsForCopy(selected, addressFormatter)
                : `${contextMenu.data.address}  ${contextMenu.data.mnemonic} ${contextMenu.data.op_str}`.trim();
              copyToClipboard(text, "disassembly");
            }}
          >
            {selection.addrs.size > 1 ? `Copy Disassembly (${selection.addrs.size} lines)` : "Copy Disassembly"}
          </ContextMenuItem>
        </ContextMenu>
      )}
    </DockPanel>
  );
}

// Clipboard text for the selected instructions, mirroring the on-screen
// listing: a `symbol:` label line per symbol starting at an address, then
// "address  bytes  mnemonic op_str" with the address/bytes columns padded so
// multi-line copies align. Rows manage their own row selection (no free text
// selection), so the context menu is the copy path.
function formatInstructionsForCopy(insts: Instruction[], addressFormatter?: (va: bigint) => string): string {
  const rows = insts.map((inst) => ({
    symbols: inst.symbols ?? [],
    address: addressFormatter ? addressFormatter(BigInt(inst.address)) : inst.address,
    bytes: inst.bytes,
    asm: `${inst.mnemonic} ${inst.op_str}`.trim(),
  }));
  const addrWidth = Math.max(...rows.map((r) => r.address.length));
  const bytesWidth = Math.max(...rows.map((r) => r.bytes.length));
  return rows
    .flatMap((r) => [
      ...r.symbols.map((s) => `${s}:`),
      `${r.address.padEnd(addrWidth)}  ${r.bytes.padEnd(bytesWidth)}  ${r.asm}`,
    ])
    .join("\n");
}

interface JumpGutterProps {
  layout: JumpLayout;
  index: number;
  activeSource?: string;
}

function JumpSpacer() {
  return <span aria-hidden className="shrink-0 pointer-events-none" style={{ width: JUMP_GUTTER_WIDTH }} />;
}

const mid = ASSEMBLY_ROW_HEIGHT / 2;
const portY = mid - 3;
const tipX = JUMP_GUTTER_WIDTH - 2;
const arrowhead = `M${tipX - 4} ${mid - 3} l4 3 -4 3`;

function jumpPaths(route: JumpRoute, index: number, stem: number) {
  const source = `M${tipX} ${portY} H${stem}`;
  if (route.targetRow === null) {
    const down = route.direction === "down";
    const tipY = down ? ASSEMBLY_ROW_HEIGHT - 2 : 2;
    const dy = down ? 3 : -3;
    return { line: `${source} V${tipY}`, head: `M${stem - 2.5} ${tipY - dy} l2.5 ${dy} 2.5 ${-dy}` };
  }
  if (route.targetRow === route.sourceRow) return { line: `${source} V${mid} H${tipX}`, head: arrowhead };
  const down = route.direction === "down";
  if (index === route.sourceRow) return { line: `${source} V${down ? ASSEMBLY_ROW_HEIGHT : 0}` };
  if (index === route.targetRow) return { line: `M${stem} ${down ? 0 : ASSEMBLY_ROW_HEIGHT} V${mid} H${tipX}`, head: arrowhead };
  return { line: `M${stem} 0 V${ASSEMBLY_ROW_HEIGHT}` };
}

function JumpGutter({ layout, index, activeSource }: JumpGutterProps) {
  const segments = useMemo(() => {
    const step = Math.min(6, 25 / Math.max(1, layout.lanes.length - 1));
    return routesAtRow(layout, index).map(route => ({
      route, ...jumpPaths(route, index, 28 - step * route.lane),
    }));
  }, [layout, index]);
  if (!segments.length) return <JumpSpacer />;
  let active;
  const groups: React.ReactElement[] = [];
  for (const { route, line, head } of segments) {
    const emphasized = activeSource === route.sourceVA;
    const group = (
      <g key={route.sourceVA} data-jump-source={route.sourceVA}
        style={{ color: `var(--chart-${1 + route.lane % 3})` }}
        stroke="currentColor" opacity={emphasized ? 1 : 0.8} strokeWidth={emphasized ? 2.25 : 1.25}>
        <path d={line} />
        {head && <path d={head} />}
      </g>
    );
    if (emphasized) active = group;
    else groups.push(group);
  }
  if (active) groups.push(active); // Draw over its neighbors without remounting.
  return (
    <svg aria-hidden className="shrink-0 pointer-events-none" width={JUMP_GUTTER_WIDTH}
      height={ASSEMBLY_ROW_HEIGHT} fill="none">
      {groups}
    </svg>
  );
}

// Symbol label row — inserted above an instruction sitting exactly at a symbol
// (offset 0). Purely presentational: no selection, breakpoint gutter, or
// context menu; same fixed height as instruction rows so scroll math stays
// uniform.
const LabelRow = memo(function LabelRow({ symbol, address, width, ...gutter }: JumpGutterProps & { symbol: string; address: string; width: number }) {
  return (
    <div
      data-testid="asm-label-row"
      className="flex items-center font-mono text-data px-2 cursor-default"
      style={{ height: ASSEMBLY_ROW_HEIGHT }}
      title={address}
    >
      <span className="w-4 shrink-0" />
      <span className="w-4 shrink-0" />
      <TruncatedSymbol text={symbol} className="shrink-0 font-semibold text-foreground/90" style={{ width }} />
      <JumpGutter {...gutter} />
    </div>
  );
});

// Instruction row component
interface InstructionRowProps extends JumpGutterProps {
  instruction: Instruction;
  isPC: boolean;
  /** Where the lightning emulation stopped — the instruction that runs next. */
  isGhostPC: boolean;
  /** What the lightning emulation did at this address, if it ran here; also
   *  what makes the row count as "executed". */
  rowTrace: RowTrace | null;
  isSelected: boolean;
  isHoverTarget: boolean;
  hasBreakpoint: boolean;
  isPatched: boolean;
  showBytes: boolean;
  columnWidths: ColumnWidths;
  onClick: (address: string) => void;
  onMouseDown: (e: React.MouseEvent, address: string) => void;
  onMouseEnter: (e: React.MouseEvent, address: string, route?: JumpRoute) => void;
  onJumpTargetClick: (target: string, sourceAddress: string) => void;
  onJumpTargetHover: (source: Instruction | null) => void;
  /** Present only when the host can open a Memory view. */
  onMemRefClick?: (address: string) => void;
  onContextMenu: (e: React.MouseEvent, address: string, mnemonic: string, opStr: string, isPatched: boolean) => void;
  addressFormatter?: (va: bigint) => string;
  /** Lightning-trace hover popup; attached only when `rowTrace` is present. */
  onTraceHover?: (e: React.MouseEvent, address: string) => void;
  onTraceMove?: (e: React.MouseEvent) => void;
  onTraceLeave?: () => void;
}

// Grip between resizable header columns; mirrors ResizableHeaderCell's grip tint.
const COLUMN_GRIP_CLASS = "w-1 shrink-0 self-stretch cursor-col-resize hover:bg-ring/40 active:bg-ring/60 mx-px";

// Row background per highlight state. Precedence is the order of the ladder in
// InstructionRow — a new state slots in as one line there plus one entry here.
type RowHighlight = "selected" | "hover-target" | "pc" | "ghost-pc" | "patched" | "executed";
// Tints are a *light* hue at *low* alpha rather than a dark hue at medium alpha:
// over the near-black dark background, dark-hue fills (yellow-900/40 and friends)
// desaturate into mud, while a light hue at ~10% stays chromatic and clean.
const ROW_HIGHLIGHT_BG: Record<RowHighlight, string> = {
  // Neutral (foreground-tint) rather than --accent: the accent gray is nearly
  // the page background in light mode, so any alpha of it is invisible there.
  // Neutral also keeps selection distinct from the chromatic states below. The
  // hairline inset ring gives the row a crisp edge without adding fill weight.
  selected: "bg-foreground/10 shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--ring)_50%,transparent)]",
  "hover-target": "bg-syn-link/10",
  pc: PC_ROW_HIGHLIGHT_CLASS,
  // Half the PC tint: "execution would be here after the lightning run" —
  // same hue so it reads as a PC, half the weight so it never competes with it.
  "ghost-pc": "bg-syn-state/[0.06] shadow-[inset_2px_0_0_color-mix(in_oklab,var(--syn-state)_50%,transparent)]",
  patched: "bg-syn-patched/10",
  // Weakest of the ladder on purpose: `executed` is a bulk state spanning many
  // consecutive rows, so it must not outshout the single PC row sitting in it.
  executed: "bg-syn-covered/[0.07]",
};

const InstructionRow = memo(function InstructionRow({ instruction, isPC, isGhostPC, rowTrace, isSelected, isHoverTarget, layout, index, activeSource, hasBreakpoint, isPatched, showBytes, columnWidths, onClick, onMouseDown, onMouseEnter, onJumpTargetClick, onJumpTargetHover, onMemRefClick, onContextMenu, addressFormatter, onTraceHover, onTraceMove, onTraceLeave }: InstructionRowProps) {
  const route = layout.bySourceVA.get(instruction.address);
  // The first column always shows the address, reformatted per the PE viewer's
  // address mode (VA/RVA/file). Symbols render as label rows above, not here.
  const addressText =
    addressFormatter ? addressFormatter(BigInt(instruction.address)) : instruction.address;
  const { mnemonic, op_str, is_jump, is_call, is_ret, jump_target, mem_ref, is_invalid } = instruction;

  // Render operands with clickable jump target / memory reference
  const renderOperands = () => {
    if (jump_target && (is_jump || is_call)) {
      return (
        <span
          className={LINK_VALUE_CLASS}
          onClick={() => onJumpTargetClick(jump_target, instruction.address)}
          onMouseEnter={route ? undefined : () => onJumpTargetHover(instruction)}
          onMouseLeave={route ? undefined : () => onJumpTargetHover(null)}
          title={`Jump to ${jump_target}`}
        >
          {op_str}
        </span>
      );
    }
    // Statically-resolvable memory operand: the bracketed reference (raw
    // `[rip + 0xNN]` or symbolized `[module!name]`) links to the Memory view.
    if (mem_ref && onMemRefClick) {
      const m = op_str.match(/\[[^\]]*\]/);
      if (m && m.index !== undefined) {
        return (
          <span>
            {op_str.slice(0, m.index)}
            <span
              className={LINK_VALUE_CLASS}
              onClick={() => onMemRefClick(mem_ref)}
              title={`Open memory at ${mem_ref}`}
            >
              {m[0]}
            </span>
            {op_str.slice(m.index + m[0].length)}
          </span>
        );
      }
    }
    return <span>{op_str}</span>;
  };

  // First match wins; data-highlight exposes the winner so e2e tests assert
  // state instead of Tailwind classes.
  const highlight: RowHighlight | undefined =
    isSelected ? "selected"
    : isHoverTarget ? "hover-target"
    : isPC ? "pc"
    : isGhostPC ? "ghost-pc"
    : isPatched ? "patched"
    : rowTrace ? "executed"
    : undefined;

  const body = (
    <div
      data-testid="asm-row"
      data-address={instruction.address}
      data-highlight={highlight}
      data-patched={isPatched ? "" : undefined}
      data-invalid={is_invalid ? "" : undefined}
      className={cn(
        "relative flex items-center font-mono text-data hover:bg-muted/30 px-2 cursor-default",
        highlight && ROW_HIGHLIGHT_BG[highlight]
      )}
      // lineHeight is pinned to the row height rather than left to the font's own
      // metrics: several columns use `truncate` (overflow-hidden), so a line box
      // shorter than the glyph box would clip descenders. Deriving it from the
      // constant keeps the two in step if the row height ever changes.
      style={{ height: ASSEMBLY_ROW_HEIGHT, lineHeight: `${ASSEMBLY_ROW_HEIGHT}px` }}
      onClick={() => onClick(instruction.address)}
      onMouseDown={(e) => onMouseDown(e, instruction.address)}
      onMouseEnter={(e) => {
        onMouseEnter(e, instruction.address, route);
        if (rowTrace) onTraceHover?.(e, instruction.address.toUpperCase());
      }}
      onMouseMove={rowTrace ? onTraceMove : undefined}
      onMouseLeave={() => {
        if (route) onJumpTargetHover(null);
        if (rowTrace) onTraceLeave?.();
      }}
      onContextMenu={(e) => onContextMenu(e, instruction.address, instruction.mnemonic, instruction.op_str, isPatched)}
    >
      {/* Patch marker. Deliberately NOT part of the highlight ladder: that
          ladder yields one background tint, and `selected`/`pc` outrank
          `patched` — so the row you just patched, or just navigated to, would
          show no trace of it. An absolutely-positioned edge bar composes with
          every row state and costs no layout (no column realignment in the
          header or LabelRow). */}
      {isPatched && (
        <span aria-hidden className="absolute inset-y-0 left-0 w-[2px] bg-syn-patched" />
      )}

      {/* PC indicator */}
      <span className="w-4 shrink-0 text-syn-state">
        {isPC && <ChevronRight className="h-3 w-3" />}
      </span>

      {/* Breakpoint indicator */}
      <span className="w-4 shrink-0 flex items-center justify-center">
        {hasBreakpoint && <Circle className="h-2.5 w-2.5 fill-destructive text-destructive" />}
      </span>

      {/* Address column — mr-1.5 mirrors the header's 6px resize
          handle so columns align and truncated text never touches the next
          column */}
      <span className="shrink-0 mr-1.5 text-muted-foreground flex" style={{ width: columnWidths.symbol }}>
        <TruncatedSymbol text={addressText} className="flex-1" />
      </span>

      {/* Bytes column (conditional) */}
      {showBytes && (
        <span
          className={cn("shrink-0 mr-1.5 truncate", isPatched ? "text-syn-patched" : "text-gray-500")}
          style={{ width: columnWidths.bytes }}
          title={instruction.bytes}
        >
          {instruction.bytes}
        </span>
      )}

      <JumpGutter layout={layout} index={index} activeSource={activeSource} />

      {/* Mnemonic - color coded */}
      {/* Three states, not five. call / jmp / ret used to get a hue each, but they
          all mean the same thing to someone scanning a function — control leaves
          here — and which one it is, the mnemonic text already says. Everything
          else (mov, lea, cmp, test, add — the large majority of any listing) is
          deliberately uncoloured: when 80% of rows are tinted, the tint stops
          carrying information, and the branches are what you're actually hunting. */}
      <span
        className={cn(
          "shrink-0 mr-1.5",
          is_invalid ? "text-syn-invalid font-semibold"
            : (is_call || is_jump || is_ret) ? "text-syn-flow"
            : "text-foreground"
        )}
        style={{ width: columnWidths.mnemonic }}
      >
        {mnemonic}
      </span>

      {/* Operands */}
      <span className={cn("flex-1 truncate", is_invalid && "text-syn-invalid/80")}>
        {renderOperands()}
      </span>

      {/* Lightning trace: what this instruction did in the emulated run-ahead.
          Bounded width and dimmed so it annotates the row without competing
          with the operands; loops show the last pass plus a hit count. */}
      {rowTrace && (
        <span
          data-testid="asm-row-trace"
          className="shrink-0 ml-3 max-w-[45%] truncate text-muted-foreground/70 flex items-center gap-1.5"
        >
          {rowTrace.count > 1 && (
            <Badge variant="secondary" size="xs" className="shrink-0 px-1 py-0 leading-none font-mono">×{rowTrace.count}</Badge>
          )}
          <span className="truncate">{formatStepValues(rowTrace.last, "  |  ")}</span>
        </span>
      )}
    </div>
  );

  // Only patched rows that carry an original decode get a tooltip — the common
  // (unpatched) path renders the bare row so thousands of virtualized rows
  // don't each mount a Radix Tooltip. Provider is global (App.tsx).
  if (isPatched && instruction.original_disasm) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>{body}</TooltipTrigger>
        <TooltipContent side="top" align="start" className="max-w-md">
          <div className="text-xs font-medium mb-0.5">Original (on disk)</div>
          <div className="font-mono text-xs">{instruction.original_disasm}</div>
          {instruction.original_bytes && (
            <div className="font-mono text-[10px] text-muted-foreground mt-0.5">{instruction.original_bytes}</div>
          )}
        </TooltipContent>
      </Tooltip>
    );
  }

  return body;
});
