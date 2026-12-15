import { useMemo, useCallback, useLayoutEffect, useState, memo } from "react";
import { useResizablePaneHeight } from "@/hooks/useResizablePaneHeight";
import { Copy, Loader2, Save } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import { copyToClipboard } from "@/lib/clipboard";
import { toastSuccess, toastError } from "@/lib/logger";
import { formatTauriError } from "@/lib/sessionHelpers";
import { ScrollArea } from "./ui/scroll-area";
import { VirtualizedList } from "./ui/virtualized-list";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { EmptyState } from "./ui/empty-state";
import { HistoryInput } from "./ui/history-input";
import { pushInputHistory } from "@/lib/inputHistory";
import { cn, DATA_ROW_HEIGHT } from "@/lib/utils";
import { QuickEmulationState, QuickEmulationResult, EmulationToggle, TraceMode } from "@/hooks/useQuickEmulation";
import { buildTraceSteps, buildCallSteps, formatStepValues, stepLabel, type TraceStep } from "@/lib/emulationTrace";
import { TraceLink, TraceAssembly, TraceValues, TraceStepDetails, type TraceNavigation, type InteractiveTrace } from "./EmulationTraceStep";
import { useHoverPopup } from "@/hooks/useHoverPopup";
import { HoverPopupPanel } from "@/components/ui/hover-popup";
import { useColumnWidths } from "@/hooks/useColumnWidths";
import { useHeaderScrollSync } from "@/hooks/useHeaderScrollSync";
import { ResizableHeaderCell } from "./ui/resizable-header-cell";
import { Badge } from "./ui/badge";

interface EmulationQuickViewProps extends TraceNavigation {
  emulation: QuickEmulationState;
}

function formatTimingUs(us: number): string {
  return `${(us / 1000).toFixed(1)}ms`;
}

/** Parse label from a quick emulation result (no instruction distance —
 *  distance is only meaningful from the trace, not from reachability modes) */
function parseSummaryRow(result: QuickEmulationResult | null, kind: "syscall" | "module"): {
  label: string;
  muted: boolean;
  finalPc: string | null;
} {
  if (!result) return { label: "...", muted: true, finalPc: null };

  if (result.stop_reason === "InstructionLimit") {
    return { label: "Not reached", muted: true, finalPc: null };
  }

  const reason = result.stop_reason;
  const finalPc = result.final_pc ?? null;

  if (kind === "syscall") {
    // stop_reason like "Syscall(ntdll!NtWriteFile+0x14)" or "Syscall(0x7FFC...)"
    const match = reason.match(/^Syscall\((.+)\)$/);
    return { label: match ? match[1] : reason, muted: false, finalPc };
  }

  // Module transition: "ModuleTransition(ntdll->kernelbase@SomeFunc+0x10)"
  const moduleMatch = reason.match(/^ModuleTransition\(.+@(.+)\)$/);
  if (moduleMatch) {
    return { label: moduleMatch[1], muted: false, finalPc };
  }

  // Process-less (PE file) emulation: leaving the image means calling an
  // import — "ImportCall(kernel32!WriteFile@0x4a554f)" — or returning past
  // the routine's entry frame.
  const importMatch = reason.match(/^ImportCall\((.+?)(?:@(0x[0-9A-Fa-f]+))?\)$/);
  if (importMatch) {
    const from = importMatch[2];
    return { label: importMatch[1], muted: false, finalPc: from && BigInt(from) !== 0n ? from : null };
  }
  if (reason === "ReturnedToCaller") {
    return { label: "Returned to caller", muted: true, finalPc: null };
  }

  return { label: reason, muted: false, finalPc };
}

const TRACE_ROW_HEIGHT = DATA_ROW_HEIGHT;

// Resizable table columns of the trace listing; the "Emu values" column takes
// the rest. Persisted like the assembly listing's columns.
type TraceColumnWidths = { index: number; address: number; asm: number };
const TRACE_COLUMNS_KEY = "assembly-quick-emulation-columns";
const DEFAULT_TRACE_COLUMNS: TraceColumnWidths = { index: 44, address: 220, asm: 200 };
const TRACE_VALUES_MIN = 240;

// Quick picks for the trace limit, offered in the input's recall dropdown.
const LIMIT_PRESETS = [1_000, 10_000, 100_000].map((n) => n.toLocaleString());
// Instructions that enter the kernel: x64 `syscall`; the 32-bit stubs use
// `sysenter` / `int 2e` (and, under WOW64, a far jump the emulator reports as
// the syscall stop itself).
const SYSCALL_MNEMONICS = new Set(["syscall", "sysenter", "int"]);

const TRACE_MODE_LABEL: Record<TraceMode, string> = {
  InstructionTrace: "Per instruction",
  BasicBlock: "Basic blocks",
  Calls: "Calls",
};

function stepAssembly(step: TraceStep) {
  return step.opStr ? `${step.mnemonic} ${step.opStr}` : step.mnemonic;
}

function matchesTraceStep(step: TraceStep, query: string) {
  return String(step.index).includes(query)
    || step.address.toLowerCase().includes(query)
    || step.symbol?.toLowerCase().includes(query)
    || stepAssembly(step).toLowerCase().includes(query)
    || (step.kind && `${step.kind} →`.includes(query))
    || formatStepValues(step).toLowerCase().includes(query);
}

function VirtualizedTraceLines({
  height,
  traceLines,
  total,
  navigation,
  hasAnyData,
  isLoading,
  idleHint,
  onRowEnter,
  onRowMove,
  onRowLeave,
}: {
  height: number;
  traceLines: TraceStep[];
  total: number;
  navigation: InteractiveTrace;
  hasAnyData: boolean;
  isLoading: boolean;
  /** Shown while nothing has run yet (a file host has no "pause" to wait for). */
  idleHint?: string;
  onRowEnter: (e: React.MouseEvent, step: TraceStep) => void;
  onRowMove: (e: React.MouseEvent) => void;
  onRowLeave: () => void;
}) {
  const { columnWidths, handleColumnResizeStart } = useColumnWidths<keyof TraceColumnWidths>(TRACE_COLUMNS_KEY, DEFAULT_TRACE_COLUMNS);
  const rowMinWidth = `${16 /* px-2 */ + columnWidths.index + columnWidths.address + columnWidths.asm + TRACE_VALUES_MIN}px`;
  const { headerInnerRef, handleViewportScroll, handleHeaderScroll } = useHeaderScrollSync(rowMinWidth);

  let body: React.ReactNode;
  if (traceLines.length === 0 && !hasAnyData && !isLoading) {
    body = (
      <ScrollArea className="flex-1 min-h-0">
        <div className="px-3 py-2 text-muted-foreground text-center">
          {idleHint ?? "Pause the debugger to see quick emulation results"}
        </div>
      </ScrollArea>
    );
  } else if (traceLines.length === 0) {
    body = (
      <ScrollArea className="flex-1 min-h-0">
        {total > 0 && !isLoading && <EmptyState icon={null} title="No matching trace steps" />}
      </ScrollArea>
    );
  } else {
    body = (
      <VirtualizedList
        items={traceLines}
        rowHeight={TRACE_ROW_HEIGHT}
        className="flex-1 min-h-0"
        minContentWidth={rowMinWidth}
        onViewportScroll={handleViewportScroll}
        renderItem={(line) => (
          <div
            data-testid="emulation-trace-row"
            className="flex items-center px-2 whitespace-nowrap hover:bg-muted/50 h-full"
            onMouseEnter={(e) => onRowEnter(e, line)}
            onMouseMove={onRowMove}
            onMouseLeave={onRowLeave}
          >
            <span className="text-muted-foreground shrink-0 truncate pr-1 text-right" style={{ width: columnWidths.index }}>
              {line.index}
            </span>
            <span className="text-muted-foreground shrink-0 truncate pr-1" style={{ width: columnWidths.address }} title={stepLabel(line)}>
              <TraceLink navigation={navigation} va={line.address}>{stepLabel(line)}</TraceLink>
            </span>
            <span className="shrink-0 truncate pr-1" style={{ width: columnWidths.asm }}>
              <TraceAssembly step={line} navigation={navigation} />
            </span>
            <span className="flex-1 truncate flex items-center gap-1" style={{ minWidth: TRACE_VALUES_MIN }}>
              {line.kind && (
                <Badge variant="secondary" size="xs" className="shrink-0 px-1 py-0 leading-none font-mono">
                  {line.kind} →
                </Badge>
              )}
              <span className="truncate"><TraceValues step={line} navigation={navigation} /></span>
            </span>
          </div>
        )}
      />
    );
  }

  return (
    <div className="flex flex-col" style={{ height }}>
      {/* Column header — fixed vertically, follows horizontal scroll */}
      <div className="shrink-0 overflow-hidden border-b border-border/50" onScroll={handleHeaderScroll}>
        <div
          ref={headerInnerRef}
          style={{ minWidth: rowMinWidth }}
          className="flex items-center px-2 py-0.5 text-xs text-foreground/60 select-none"
        >
          <ResizableHeaderCell width={columnWidths.index} className="text-right" onResizeStart={(e) => handleColumnResizeStart("index", e)}>
            <span data-testid="emu-col-index">#</span>
          </ResizableHeaderCell>
          <ResizableHeaderCell width={columnWidths.address} onResizeStart={(e) => handleColumnResizeStart("address", e)}>
            <span data-testid="emu-col-address">Symbol / address</span>
          </ResizableHeaderCell>
          <ResizableHeaderCell width={columnWidths.asm} onResizeStart={(e) => handleColumnResizeStart("asm", e)}>
            <span data-testid="emu-col-asm">Asm</span>
          </ResizableHeaderCell>
          <span className="flex-1" data-testid="emu-col-values">Emu values</span>
        </div>
      </div>
      {body}
    </div>
  );
}

export const EmulationQuickView = memo(function EmulationQuickView({ emulation, ...host }: EmulationQuickViewProps) {
  // Reserve 80px of the parent for the toolbar + status bar above the strip.
  const { height, handleResizeStart, ref: rootRef } = useResizablePaneHeight({
    storageKey: "assembly-quick-emulation-height",
    defaultHeight: 180,
    minHeight: 60,
    reserve: 80,
  });

  const {
    syscallResult,
    moduleResult,
    traceResult,
    traceMode,
    isLoading,
    toggleTraceMode,
    maxInstructions,
    setMaxInstructions,
    toggles,
    setToggle,
  } = emulation;

  // Two delayed hover popups over the footer: the per-row trace tooltip and
  // the stats popover behind each timing value. Both share the trigger/grace
  // contract with the disassembly listing's lightning popup.
  const tooltip = useHoverPopup<TraceStep>();
  const navigation = { ...host, dismiss: tooltip.dismiss };
  const [filter, setFilter] = useState("");
  const stats = useHoverPopup<string>(500);

  const syscall = parseSummaryRow(syscallResult, "syscall");
  const module = parseSummaryRow(moduleResult, "module");

  // Trace steps, from the shared builder (the same one the lightning
  // annotations use). Parsing is keyed on the payload alone so cycling to
  // Calls — a client-side view over the same trace — never re-parses it.
  const traceSteps = useMemo(
    () => (toggles.instructions ? buildTraceSteps(traceResult) : []),
    [traceResult, toggles.instructions],
  );
  const modeRows = useMemo(
    () => (traceMode === "Calls" ? buildCallSteps(traceSteps) : traceSteps),
    [traceSteps, traceMode],
  );
  const query = filter.trim().toLowerCase();
  const traceLines = useMemo(
    () => query ? modeRows.filter((step) => matchesTraceStep(step, query)) : modeRows,
    [modeRows, query],
  );
  useLayoutEffect(tooltip.dismiss, [tooltip.dismiss, traceLines, filter]);

  // Derive accurate distances from trace data when available
  // (the separate Syscall/ModuleTransition emulations may count differently)
  const traceDistances = useMemo(() => {
    const result: { syscall?: number } = {};
    for (const line of modeRows) {
      if (result.syscall === undefined && SYSCALL_MNEMONICS.has(line.mnemonic)) {
        result.syscall = line.index;
        break;
      }
    }
    return result;
  }, [modeRows]);

  const hasAnyData = syscallResult || moduleResult || traceResult;
  const anyToggle = toggles.module || toggles.syscall || toggles.instructions;
  const dimmed = isLoading && hasAnyData;

  // Render the visible emulation output (summary + trace lines) as plain text,
  // with the trace columns aligned like the on-screen layout.
  const buildLogText = useCallback(() => {
    const lines: string[] = [];
    if (toggles.syscall) {
      lines.push(
        `Next Syscall: ${syscall.label}` +
          (traceDistances.syscall !== undefined
            ? ` (${traceDistances.syscall.toLocaleString()} instr away)`
            : ""),
      );
    }
    if (toggles.module) lines.push(`Next Module: ${module.label}`);
    const timings = [
      syscallResult && `syscall ${formatTimingUs(syscallResult.emulation_time_us)}`,
      moduleResult && `module ${formatTimingUs(moduleResult.emulation_time_us)}`,
      traceResult && `trace ${formatTimingUs(traceResult.emulation_time_us)}`,
    ]
      .filter(Boolean)
      .join(", ");
    if (timings) lines.push(`Emulation: ${timings}`);

    if (traceLines.length > 0) {
      lines.push("");
      const addrTexts = traceLines.map(stepLabel);
      const asmTexts = traceLines.map(stepAssembly);
      // A loop, not Math.max(...): spreading a long trace (hundreds of
      // thousands of steps) as arguments overflows the call stack.
      let addrWidth = 0;
      let asmWidth = 0;
      for (let i = 0; i < traceLines.length; i++) {
        addrWidth = Math.max(addrWidth, addrTexts[i].length);
        asmWidth = Math.max(asmWidth, asmTexts[i].length);
      }
      const idxWidth = String(traceLines[traceLines.length - 1].index).length;
      traceLines.forEach((l, i) => {
        const extras = [l.kind && `${l.kind} →`, formatStepValues(l)].filter(Boolean).join(", ");
        lines.push(
          `${String(l.index).padStart(idxWidth)}  ${addrTexts[i].padEnd(addrWidth)}  ${asmTexts[i].padEnd(asmWidth)}${extras ? `  ${extras}` : ""}`.trimEnd(),
        );
      });
    }

    return lines.join("\n");
  }, [toggles.syscall, toggles.module, syscall.label, module.label, traceDistances.syscall, syscallResult, moduleResult, traceResult, traceLines]);

  const handleCopyLog = useCallback(() => {
    copyToClipboard(buildLogText(), "emulation log");
  }, [buildLogText]);

  // Same text as the copy, written to a file the user picks.
  const handleSaveLog = useCallback(async () => {
    let path: string | null;
    try {
      path = await saveFileDialog({
        defaultPath: "emulation-log.txt",
        filters: [{ name: "Text", extensions: ["txt"] }, { name: "All Files", extensions: ["*"] }],
      });
    } catch (error) {
      toastError(`Failed to open save dialog: ${formatTauriError(error)}`);
      return;
    }
    if (!path) return;
    try {
      await invoke("save_text_file", { path, contents: buildLogText() });
      toastSuccess(`Saved emulation log to ${path}`);
    } catch (error) {
      toastError(`Failed to save emulation log: ${formatTauriError(error)}`);
    }
  }, [buildLogText]);

  const toggleButton = (name: EmulationToggle, label: string) => (
    <Button
      variant={toggles[name] ? "default" : "outline"}
      size="xs"
      aria-pressed={toggles[name]}
      data-testid={`emu-toggle-${name}`}
      onClick={() => setToggle(name, !toggles[name])}
    >
      {label}
    </Button>
  );

  return (
    <div ref={rootRef} className="shrink-0 border-t border-border bg-muted/20">
      {/* Resize handle — only meaningful while the trace listing is shown */}
      {toggles.instructions && (
        <div
          className="h-1 cursor-row-resize hover:bg-ring/40 active:bg-ring/60 transition-colors"
          onMouseDown={handleResizeStart}
        />
      )}
      {/* Header: title + the three independent probe toggles */}
      <div className="flex items-center justify-between px-2 py-1 select-none">
        <div className="flex items-center gap-1 text-xs text-muted-foreground">
          <span className="font-medium">Quick Emulation</span>
          {isLoading && anyToggle && <Loader2 className="h-3 w-3 animate-spin ml-1" />}
        </div>
        <div className="flex items-center gap-1">
          {toggleButton("module", "Module")}
          {toggleButton("syscall", "Syscall")}
          {toggleButton("instructions", "Instructions")}
          {toggles.instructions && (
            <Button
              variant="outline"
              size="xs"
              title="Trace granularity"
              onClick={toggleTraceMode}
            >
              {TRACE_MODE_LABEL[traceMode]}
            </Button>
          )}
          <Button
            variant="outline"
            size="icon-xs"
            title="Copy emulation log"
            data-testid="emu-copy-log"
            disabled={!hasAnyData}
            onClick={handleCopyLog}
          >
            <Copy />
          </Button>
          <Button
            variant="outline"
            size="icon-xs"
            title="Save emulation log to file"
            data-testid="emu-save-log"
            disabled={!hasAnyData}
            onClick={handleSaveLog}
          >
            <Save />
          </Button>
        </div>
      </div>

      {/* Body: only the enabled probes */}
      {anyToggle && (
        <div className={`text-data font-mono ${dimmed ? "opacity-50" : ""}`}>
          {/* Summary rows - fixed above scroll */}
          <div className={cn("px-3 py-1 space-y-0.5", toggles.instructions && "border-b border-border/50")}>
            {toggles.syscall && (
              <div className="flex items-center gap-2" data-testid="emu-row-syscall">
                <span className="text-muted-foreground w-24 shrink-0">Next Syscall:</span>
                <span className={syscall.muted ? "text-muted-foreground" : undefined}>
                  <TraceLink navigation={navigation} va={syscall.finalPc}>{syscall.label}</TraceLink>
                </span>
                {traceDistances.syscall !== undefined && (
                  <span className="text-muted-foreground ml-auto">
                    {traceDistances.syscall.toLocaleString()} instr away
                  </span>
                )}
              </div>
            )}
            {toggles.module && (
              <div className="flex items-center gap-2" data-testid="emu-row-module">
                <span className="text-muted-foreground w-24 shrink-0">Next Module:</span>
                <span className={module.muted ? "text-muted-foreground" : undefined}>
                  <TraceLink navigation={navigation} va={module.finalPc}>{module.label}</TraceLink>
                </span>
              </div>
            )}
            <div className="flex items-center gap-2 text-muted-foreground">
              <span className="w-24 shrink-0">Emulation:</span>
              {hasAnyData && (
                <span>
                  {[
                    syscallResult && (
                      <span
                        key="s"
                        className="cursor-default hover:text-foreground"
                        onMouseEnter={(e) => stats.show(e, syscallResult.stats_text)}
                        onMouseMove={stats.move}
                        onMouseLeave={stats.leave}
                      >
                        syscall {formatTimingUs(syscallResult.emulation_time_us)}
                      </span>
                    ),
                    moduleResult && (
                      <span
                        key="m"
                        className="cursor-default hover:text-foreground"
                        onMouseEnter={(e) => stats.show(e, moduleResult.stats_text)}
                        onMouseMove={stats.move}
                        onMouseLeave={stats.leave}
                      >
                        module {formatTimingUs(moduleResult.emulation_time_us)}
                      </span>
                    ),
                    traceResult && (
                      <span
                        key="t"
                        className="cursor-default hover:text-foreground"
                        onMouseEnter={(e) => stats.show(e, traceResult.stats_text)}
                        onMouseMove={stats.move}
                        onMouseLeave={stats.leave}
                      >
                        trace {formatTimingUs(traceResult.emulation_time_us)}
                        {traceResult.stop_reason === "TraceStalled" && " (partial: no instruction progress)"}
                      </span>
                    ),
                  ].filter(Boolean).reduce<React.ReactNode[]>((acc, el, i) => {
                    if (i > 0) acc.push(", ");
                    acc.push(el);
                    return acc;
                  }, [])}
                </span>
              )}
              <span className="ml-auto flex items-center gap-1">
                {toggles.instructions && (
                  <>
                    {query && <span className="whitespace-nowrap">{traceLines.length} / {modeRows.length}</span>}
                    <Input
                      inputSize="xs"
                      className="w-36 text-foreground"
                      aria-label="Filter trace"
                      placeholder="Filter trace"
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                    />
                  </>
                )}
                limit
                <HistoryInput
                  historyKey="emu-instr-limit"
                  presets={LIMIT_PRESETS}
                  key={maxInstructions}
                  type="text"
                  inputSize="xs"
                  className="w-24 text-right font-mono"
                  defaultValue={maxInstructions.toLocaleString()}
                  onClick={(e) => e.stopPropagation()}
                  onFocus={(e) => e.target.select()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      const val = parseInt((e.target as HTMLInputElement).value.replace(/,/g, ""), 10);
                      if (!isNaN(val) && val > 0) {
                        pushInputHistory("emu-instr-limit", val.toLocaleString());
                        setMaxInstructions(val);
                      }
                      (e.target as HTMLInputElement).blur();
                    }
                  }}
                  onBlur={(e) => {
                    const val = parseInt(e.target.value.replace(/,/g, ""), 10);
                    if (!isNaN(val) && val > 0) {
                      setMaxInstructions(val);
                      e.target.value = val.toLocaleString();
                    } else {
                      e.target.value = maxInstructions.toLocaleString();
                    }
                  }}
                />
              </span>
            </div>
          </div>

          {/* Trace lines - scrollable + virtualized */}
          {toggles.instructions && (
            <VirtualizedTraceLines
              height={height}
              traceLines={traceLines}
              total={modeRows.length}
              navigation={navigation}
              hasAnyData={!!traceResult}
              isLoading={isLoading}
              idleHint={emulation.idleHint}
              onRowEnter={tooltip.show}
              onRowMove={tooltip.move}
              onRowLeave={tooltip.leave}
            />
          )}
        </div>
      )}

      {/* Stats popover (appears on hover over timing values) */}
      {stats.target && (
        <HoverPopupPanel
          x={stats.pos.x}
          y={stats.pos.y}
          height={200}
          {...stats.popupProps}
        >
          <table className="border-separate" style={{ borderSpacing: "8px 1px" }}>
            <tbody>
              {stats.target.split(" | ").map((part, i) => {
                const [label, ...rest] = part.split(": ");
                const value = rest.join(": ");
                return (
                  <tr key={i}>
                    <td className="text-muted-foreground text-right">{label}:</td>
                    <td>{value}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </HoverPopupPanel>
      )}

      {/* Hover tooltip (appears after 1s delay, interactive so user can copy) */}
      {tooltip.target && (
        <HoverPopupPanel
          data-testid="emulation-trace-popup"
          x={tooltip.pos.x}
          y={tooltip.pos.y}
          className="max-w-md"
          {...tooltip.popupProps}
        >
          <TraceStepDetails step={tooltip.target} navigation={navigation} />
        </HoverPopupPanel>
      )}
    </div>
  );
});
