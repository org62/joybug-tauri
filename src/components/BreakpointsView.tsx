import { useState, useCallback } from "react";
import { Button } from "./ui/button";
import { InlineEditInput } from "./ui/inline-edit-input";
import { ResizableHeaderCell } from "./ui/resizable-header-cell";
import { Badge } from "./ui/badge";
import { Trash2, Plus, ListPlus, PackagePlus } from "lucide-react";
import { cn, LINK_VALUE_CLASS } from "@/lib/utils";
import { Breakpoint } from "@/hooks/useBreakpoints";
import type { ModuleBreakpointTarget } from "@/contexts/SessionContext";
import { useContextMenu } from "@/hooks/useContextMenu";
import { useColumnWidths } from "@/hooks/useColumnWidths";
import { RegisterContext, SymbolResolver } from "@/lib/hexUtils";
import { AddressExpressionInput } from "@/components/AddressExpressionInput";
import { BreakpointListDialog } from "@/components/BreakpointListDialog";
import { ModuleBreakpointDialog } from "@/components/ModuleBreakpointDialog";
import { GroupedItemList } from "./GroupedItemList";
import { DockPanel, PanelToolbar } from "./ui/panel";
import { ContextMenu, ContextMenuItem, ContextMenuSeparator } from "./ui/context-menu";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from "./ui/dialog";
import { TruncatedSymbol } from "./ui/truncated-symbol";

type ColKey = "name" | "address";
const DEFAULT_WIDTHS: Record<ColKey, number> = { name: 120, address: 150 };
const COLUMN_WIDTHS_KEY = "breakpoints.columnWidths";
/** Fixed row chrome: dot (24) + delete (32) + row px-2 (16) + min flex-1 symbol (152). */
const FIXED_COLS_PX = 24 + 32 + 16 + 152;

interface BreakpointsViewProps {
  breakpoints: Breakpoint[];
  onToggleBreakpoint?: (address: string) => void;
  /** Batch set from a pasted list; omit to hide the list affordance. */
  onAddBreakpoints?: (addresses: string[], group?: string, singleShot?: boolean) => Promise<boolean>;
  onAddModuleBreakpoint?: (moduleName: string, target: ModuleBreakpointTarget) => Promise<void>;
  onRetryModuleBreakpoint?: (id: string) => void;
  canEditBindings: boolean;
  onRemoveBreakpoint: (id: string) => void;
  onRemoveBreakpoints: (ids: string[]) => void;
  onEnableBreakpoint: (id: string, enabled: boolean) => void;
  onEnableBreakpointGroup: (group: string, enabled: boolean) => void;
  onUpdateBreakpoint: (id: string, name?: string, group?: string) => void;
  onNavigateToDisassembly?: (address: string) => void;
  registers?: RegisterContext;
  resolveSymbol?: SymbolResolver;
  /** False when the session has no process (Stopped): adding by address needs
   * module resolution, so the add input is disabled and a hint is shown. The
   * persisted rows stay editable (remove / rename / group / enable flag). */
  canUseMemoryOps?: boolean;
}

/** Breakpoint dot color depends on bp_kind: red software, amber hardware, violet watchpoint (access trace) */
function BreakpointDot({ enabled, isActive, kind, disabled, onClick }: { enabled: boolean; isActive: boolean; kind: string; disabled: boolean; onClick: () => void }) {
  const activeColor = kind === "watchpoint" ? "bg-syn-patched" : kind === "hardware" ? "bg-syn-state" : "bg-destructive";
  const pendingColor = kind === "watchpoint" ? "border-syn-patched" : kind === "hardware" ? "border-syn-state" : "border-destructive";
  const prefix = kind === "watchpoint" ? "Watch: " : kind === "hardware" ? "HW: " : "";

  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className="w-4 h-4 p-0 shrink-0 hover:bg-transparent"
      disabled={disabled}
      onClick={(e) => { e.stopPropagation(); onClick(); }}
      title={
        prefix +
        (enabled ? (isActive ? "Enabled (active)" : "Enabled (pending)") : "Disabled")
      }
    >
      <span
        className={cn(
          "block rounded-full transition-colors h-2.5 w-2.5",
          enabled && isActive && activeColor,
          enabled && !isActive && `border-[1.5px] ${pendingColor}`,
          !enabled && "bg-muted-foreground/30",
        )}
      />
    </Button>
  );
}

export function BreakpointsView({
  breakpoints,
  onToggleBreakpoint,
  onAddBreakpoints,
  onAddModuleBreakpoint,
  onRetryModuleBreakpoint,
  canEditBindings,
  onRemoveBreakpoint,
  onRemoveBreakpoints,
  onEnableBreakpoint,
  onEnableBreakpointGroup,
  onUpdateBreakpoint,
  onNavigateToDisassembly,
  registers,
  resolveSymbol,
  canUseMemoryOps = true,
}: BreakpointsViewProps) {
  const [addressInput, setAddressInput] = useState("");
  const { columnWidths, handleColumnResizeStart } = useColumnWidths<ColKey>(COLUMN_WIDTHS_KEY, DEFAULT_WIDTHS);

  // Breakpoint-level context menu
  const { contextMenu, openContextMenu, closeContextMenu } = useContextMenu<{
    breakpointId: string;
  }>();

  // Inline edit state for the name column
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [listOpen, setListOpen] = useState(false);
  const [moduleOpen, setModuleOpen] = useState(false);
  const [removeAllOpen, setRemoveAllOpen] = useState(false);

  const handleAddBreakpoint = useCallback((address: bigint) => {
    onToggleBreakpoint?.(`0x${address.toString(16)}`);
    setAddressInput("");
  }, [onToggleBreakpoint]);

  const startRename = useCallback(
    (breakpointId: string, currentName: string | null) => {
      setEditingId(breakpointId);
      setEditValue(currentName ?? "");
      closeContextMenu();
    },
    [closeContextMenu]
  );

  const commitRename = useCallback(() => {
    if (!editingId) return;

    const bp = breakpoints.find((b) => b.id === editingId);
    if (bp) {
      onUpdateBreakpoint(editingId, editValue.trim() || undefined, bp.group ?? undefined);
    }
    setEditingId(null);
  }, [editingId, editValue, breakpoints, onUpdateBreakpoint]);

  // A group name no existing group has: `base`, then "base 2", "base 3", ...
  const uniqueGroupName = useCallback((base: string) => {
    let name = base;
    let counter = 2;
    const existingGroups = new Set(breakpoints.map((b) => b.group).filter(Boolean));
    while (existingGroups.has(name)) {
      name = `${base} ${counter}`;
      counter++;
    }
    return name;
  }, [breakpoints]);

  // HW type label for display (hardware breakpoints and watchpoints)
  const hwLabel = (bp: Breakpoint) => {
    if (bp.bp_kind === "watchpoint") {
      const t = bp.hw_type === "ReadWrite" ? "R/W" : bp.hw_type === "Write" ? "W" : (bp.hw_type ?? "");
      const size = bp.hw_size && bp.hw_size > 1 ? ` ${bp.hw_size}B` : "";
      return `Watch ${t}${size}`;
    }
    if (bp.bp_kind !== "hardware") return null;
    const parts = [bp.hw_type ?? "Execute"];
    if (bp.hw_size && bp.hw_size > 1) parts.push(`${bp.hw_size}B`);
    return parts.join(" ");
  };

  const renderBreakpointRow = (bp: Breakpoint, isDragOverlay?: boolean) => {
    const isEditingName = editingId === bp.id;
    const isHardware = bp.bp_kind === "hardware";
    const isWatchpoint = bp.bp_kind === "watchpoint";
    const hwInfo = hwLabel(bp);
    const target = bp.module_target;
    const symbolText = target?.kind === "symbol" ? `${bp.module_name}!${target.name}`
      : target?.kind === "rva" ? `${bp.module_name}+${target.hex}`
      : bp.symbol || `${bp.module_name}+${bp.module_offset}`;
    const unresolved = bp.address === "0x0";
    const canNavigate = !unresolved && !!onNavigateToDisassembly;
    const sourceLabel = bp.source_file
      ? `${bp.source_file.split(/[\\/]/).pop()}:${bp.source_line ?? "?"}`
      : null;

    return (
      <div
        className={cn(
          "flex items-center px-2 py-1 text-xs font-mono hover:bg-muted/50 group",
          !bp.enabled && "opacity-50",
        )}
        onContextMenu={(e) => { if (!isDragOverlay) openContextMenu(e, { breakpointId: bp.id }); }}
        data-testid={isDragOverlay ? undefined : "breakpoint-row"}
      >
        {/* Dot indicator */}
        <span className="w-6 shrink-0 flex items-center justify-center">
          <BreakpointDot
            enabled={bp.enabled}
            isActive={bp.is_active}
            kind={bp.bp_kind}
            disabled={!canEditBindings}
            onClick={() => onEnableBreakpoint(bp.id, !bp.enabled)}
          />
        </span>

        {/* Name (editable) */}
        <span className="shrink-0 truncate pr-1" style={{ width: columnWidths.name }}>
          {isEditingName ? (
            <InlineEditInput
              value={editValue}
              onChange={setEditValue}
              onCommit={commitRename}
              onCancel={() => setEditingId(null)}
              placeholder="breakpoint name"
            />
          ) : (
            <span
              className="cursor-text hover:underline"
              title="Click to rename"
              onClick={() => { if (!isDragOverlay) startRename(bp.id, bp.name); }}
            >
              {bp.name || <span className="text-muted-foreground/60">unnamed</span>}
            </span>
          )}
        </span>

        {/* Address (navigate) */}
        <span className="shrink-0 pr-1" style={{ width: columnWidths.address }}>
          <span
            className={cn(
              "block truncate",
              canNavigate ? LINK_VALUE_CLASS : "text-muted-foreground",
            )}
            title={unresolved ? undefined : bp.address}
            onClick={canNavigate ? () => onNavigateToDisassembly?.(bp.address) : undefined}
          >
            {unresolved ? "Unresolved" : bp.address}
          </span>
        </span>

        {/* Symbol + HW/watchpoint type badge */}
        <span className="flex-1 min-w-0 flex items-center gap-1.5 text-muted-foreground">
          {(isHardware || isWatchpoint) && hwInfo && (
            <Badge size="xs" className={cn(
              "text-[10px] shrink-0",
              isWatchpoint
                ? "bg-syn-patched/15 text-syn-patched"
                : "bg-syn-state/15 text-syn-state",
            )}>
              {hwInfo}
            </Badge>
          )}
          {isWatchpoint && (
            <Badge size="xs" className={cn(
              "text-[10px] shrink-0",
              bp.tracing
                ? "bg-syn-patched/15 text-syn-patched animate-pulse"
                : "bg-muted text-muted-foreground",
            )}>
              {bp.tracing ? "tracing…" : "stopped"}
            </Badge>
          )}
          {bp.single_shot && (
            <Badge size="xs" className="bg-destructive/15 text-destructive text-[10px] shrink-0" title="One-shot breakpoint — auto-removed after the first hit">
              1-shot
            </Badge>
          )}
          {sourceLabel && (
            <Badge size="xs" className="bg-syn-link/15 text-syn-link text-[10px] shrink-0" title={`${bp.source_file}:${bp.source_line ?? "?"}`}>
              {sourceLabel}
            </Badge>
          )}
          {bp.enabled && !bp.is_active && (
            <Badge size="xs" variant="outline" className="shrink-0">Pending</Badge>
          )}
          <span className="flex-1 min-w-0">
            {target ? (
              <span className="block break-all">{symbolText}</span>
            ) : (
              <TruncatedSymbol
                text={symbolText}
                className={cn(!bp.symbol && "text-muted-foreground/50 italic")}
              />
            )}
            {bp.binding_error && (
              <span className="block whitespace-normal break-words">{bp.binding_error}</span>
            )}
          </span>
        </span>

        {/* Delete button (visible on hover) */}
        {!isDragOverlay && (
          <span className="w-8 shrink-0 flex items-center justify-center">
            <Button
              variant="ghost"
              size="icon-xs"
              className="opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-destructive transition-opacity"
              disabled={!canEditBindings}
              onClick={() => onRemoveBreakpoint(bp.id)}
              title="Remove breakpoint"
            >
              <Trash2 />
            </Button>
          </span>
        )}
      </div>
    );
  };

  return (
    <DockPanel>
      <GroupedItemList
        items={breakpoints}
        minContentWidth={columnWidths.name + columnWidths.address + FIXED_COLS_PX}
        onUpdateItemGroup={(id, group) => {
          const bp = breakpoints.find((b) => b.id === id);
          if (bp) onUpdateBreakpoint(id, bp.name ?? undefined, group);
        }}
        onEnableGroup={onEnableBreakpointGroup}
        onDeleteGroup={onRemoveBreakpoints}
        canEnableGroup={canEditBindings}
        canDeleteGroup={canEditBindings}
        renderItem={renderBreakpointRow}
        groupDotColor="red"
        renderToolbar={() => (
          <PanelToolbar>
            {onToggleBreakpoint && <AddressExpressionInput
              value={addressInput}
              onChange={setAddressInput}
              onResolve={handleAddBreakpoint}
              registers={registers}
              resolveSymbol={resolveSymbol}
              className="flex-1"
              inputClassName="flex-1"
              buttonLabel={<Plus />}
              buttonTitle="Add breakpoint"
              historyKey="bp-address"
              disabled={!canUseMemoryOps}
            />}
            {onAddBreakpoints && (
              <Button
                variant="outline"
                size="icon-xs"
                className="shrink-0"
                title="Add breakpoints from a list"
                disabled={!canUseMemoryOps}
                onClick={() => setListOpen(true)}
                data-testid="breakpoints-add-list"
              >
                <ListPlus />
              </Button>
            )}
            {onAddModuleBreakpoint && (
              <Button
                variant="outline"
                size="icon-xs"
                className="shrink-0"
                title="Add module breakpoint"
                aria-label="Add module breakpoint"
                data-testid="breakpoints-add-module"
                onClick={() => setModuleOpen(true)}
              >
                <PackagePlus />
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-xs"
              className="shrink-0 text-muted-foreground hover:text-destructive"
              title="Remove all breakpoints"
              disabled={!canEditBindings || breakpoints.length === 0}
              onClick={() => setRemoveAllOpen(true)}
              data-testid="breakpoints-remove-all"
            >
              <Trash2 />
            </Button>
            {!canUseMemoryOps && (
              <Badge
                size="xs"
                variant="outline"
                className="shrink-0 text-muted-foreground"
                title="No process — breakpoints are re-armed when their module loads on the next run"
                data-testid="breakpoints-offline-hint"
              >
                applied on next run
              </Badge>
            )}
          </PanelToolbar>
        )}
        renderHeader={() => (
          <>
            <span className="w-6 shrink-0" />
            <ResizableHeaderCell width={columnWidths.name} onResizeStart={(e) => handleColumnResizeStart("name", e)}>
              Name
            </ResizableHeaderCell>
            <ResizableHeaderCell width={columnWidths.address} onResizeStart={(e) => handleColumnResizeStart("address", e)}>
              Address
            </ResizableHeaderCell>
            <span className="flex-1 min-w-0">Symbol</span>
            <span className="w-8 shrink-0" />
          </>
        )}
        renderEmptyState={() => (
          <div className="text-center">
            <span className="block h-12 w-12 rounded-full border-4 border-muted-foreground/40 mx-auto mb-4 opacity-50" />
            <p className="text-base font-medium">No breakpoints set</p>
            <p className="text-sm mt-1">{onToggleBreakpoint ? "Right-click in disassembly to toggle" : "Add a module breakpoint by symbol name"}</p>
          </div>
        )}
      />

      {/* Breakpoint-level context menu */}
      {contextMenu && (() => {
        const bp = breakpoints.find((b) => b.id === contextMenu.data.breakpointId);
        return (
          <ContextMenu x={contextMenu.x} y={contextMenu.y} onClose={closeContextMenu}>
            <ContextMenuItem
              disabled={!canEditBindings}
              onClick={() => {
                if (bp) onEnableBreakpoint(bp.id, !bp.enabled);
              }}
            >
              {bp?.enabled ? "Disable" : "Enable"}
            </ContextMenuItem>
            {onRetryModuleBreakpoint && bp?.module_target && bp.enabled && !bp.is_active && (
              <ContextMenuItem disabled={!canEditBindings} onClick={() => onRetryModuleBreakpoint(bp.id)}>
                Retry binding
              </ContextMenuItem>
            )}
            <ContextMenuItem
              onClick={() => {
                if (bp) startRename(bp.id, bp.name);
              }}
            >
              Rename
            </ContextMenuItem>
            <ContextMenuItem
              onClick={() => {
                if (!bp) return;
                const name = uniqueGroupName("New Group");
                onUpdateBreakpoint(bp.id, bp.name ?? undefined, name);
              }}
            >
              Set Group
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
              destructive
              disabled={!canEditBindings}
              onClick={() => onRemoveBreakpoint(contextMenu.data.breakpointId)}
            >
              Remove
            </ContextMenuItem>
          </ContextMenu>
        );
      })()}

      {onAddBreakpoints && (
        <BreakpointListDialog
          open={listOpen}
          onClose={() => setListOpen(false)}
          onApply={onAddBreakpoints}
          defaultGroup={uniqueGroupName("Pasted list")}
          registers={registers}
          resolveSymbol={resolveSymbol}
        />
      )}

      {moduleOpen && onAddModuleBreakpoint && (
        <ModuleBreakpointDialog onClose={() => setModuleOpen(false)} onAdd={onAddModuleBreakpoint} />
      )}

      <Dialog open={removeAllOpen} onOpenChange={setRemoveAllOpen}>
        <DialogContent className="sm:max-w-md" data-testid="breakpoints-remove-all-dialog">
          <DialogHeader>
            <DialogTitle>Remove all breakpoints?</DialogTitle>
            <DialogDescription>
              {breakpoints.length === 1
                ? "The breakpoint"
                : `All ${breakpoints.length.toLocaleString()} breakpoints`}{" "}
              in this session will be removed, in every group. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRemoveAllOpen(false)}>Cancel</Button>
            <Button
              variant="destructive"
              disabled={!canEditBindings}
              onClick={() => {
                onRemoveBreakpoints(breakpoints.map((b) => b.id));
                setRemoveAllOpen(false);
              }}
              data-testid="breakpoints-remove-all-confirm"
            >
              Remove all
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </DockPanel>
  );
}
