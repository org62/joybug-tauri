import { useState, useCallback } from "react";
import { Button } from "./ui/button";
import { InlineEditInput } from "./ui/inline-edit-input";
import { ResizableHeaderCell } from "./ui/resizable-header-cell";
import { Checkbox } from "./ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { X, Bookmark as BookmarkIcon, Lock, Unlock, Fingerprint, ChevronRight, ChevronDown } from "lucide-react";
import { BookmarkDialog, type BookmarkAction } from "./BookmarkDialogs";
import { EmptyState, STATE_ICON_CLASS } from "./ui/empty-state";
import { TypedValueTree } from "./TypedValueTree";
import type { ExpressionWatches } from "@/hooks/useExpressionWatches";
import { isExpandable } from "@/lib/typeSystem";
import { formatAddress } from "@/lib/hexUtils";
import { cn, CHANGED_VALUE_CLASS, LINK_VALUE_CLASS } from "@/lib/utils";
import type { ResolvedBookmark } from "@/hooks/useBookmarks";
import { useContextMenu } from "@/hooks/useContextMenu";
import { useColumnWidths } from "@/hooks/useColumnWidths";
import { GroupedItemList } from "./GroupedItemList";
import { DockPanel, PanelToolbar } from "./ui/panel";
import { ContextMenu, ContextMenuItem, ContextMenuSeparator } from "./ui/context-menu";

const VALUE_TYPES = ["U8", "U16", "U32", "U64", "F32", "F64"];

type BookmarkRow = ResolvedBookmark & { enabled: boolean | null };

type ColKey = "name" | "address" | "type" | "value";
const DEFAULT_WIDTHS: Record<ColKey, number> = { name: 120, address: 150, type: 72, value: 170 };
const COLUMN_WIDTHS_KEY = "bookmarks.columnWidths";
/** Fixed row chrome: checkbox (24) + lock (32) + delete (32) + row px-2 (16) + min flex-1 details (160). */
const FIXED_COLS_PX = 24 + 32 + 32 + 16 + 160;

interface BookmarksViewProps {
  sessionId?: string;
  watches: ExpressionWatches;
  panelRef: React.Ref<HTMLDivElement>;
  pointerSize?: number;
  bookmarks: ResolvedBookmark[];
  changedValueIds?: Set<string>;
  onRemoveBookmark?: (id: string) => void;
  onRemoveBookmarks?: (ids: string[]) => void;
  onUpdateBookmark?: (id: string, fields: { name?: string | null; comment?: string | null; group?: string | null; valueType?: string | null }) => void;
  onSetValue?: (id: string, value: string) => void;
  onToggleLock?: (id: string, locked: boolean) => void;
  onNavigateToDisassembly?: (address: string) => void;
  onNavigateToMemory?: (address: string) => void;
  onFindAccesses?: (address: string, mode: "Write" | "ReadWrite", size: number) => void;
  /** False when the session has no process (Stopped): value writes, locking
   * (freezing) and access tracing need a live cell and are disabled; remove /
   * rename / comment / regroup / unlock stay available. Values shown are the
   * last read and are rendered as stale. */
  canUseMemoryOps?: boolean;
}

/** Watchpoint size (bytes) implied by a bookmark's value type. */
function valueTypeSize(vt: string | null): number {
  switch (vt) {
    case "U8": return 1;
    case "U16": return 2;
    case "U64": case "F64": return 8;
    default: return 4; // U32, F32, or unknown
  }
}

/** Strip the " (0x..)" suffix the backend adds to integer displays, for editing. */
function plainValue(display: string | null): string {
  if (!display) return "";
  const idx = display.indexOf(" (0x");
  return idx >= 0 ? display.slice(0, idx) : display;
}

function formatChain(b: ResolvedBookmark): string {
  const base = b.base_symbol ?? (b.module_name ? `${b.module_name}+${b.module_offset}` : b.raw_address);
  const offs = (b.pointer_offsets ?? []).map((o) => `+${o}`).join(" → ");
  return offs ? `${base} → ${offs} ⇒ ${b.resolved_address}` : `${base} ⇒ ${b.resolved_address}`;
}

export function BookmarksView({
  sessionId,
  watches,
  panelRef,
  pointerSize = 8,
  bookmarks,
  changedValueIds,
  onRemoveBookmark,
  onRemoveBookmarks,
  onUpdateBookmark,
  onSetValue,
  onToggleLock,
  onNavigateToDisassembly,
  onNavigateToMemory,
  onFindAccesses,
  canUseMemoryOps = true,
}: BookmarksViewProps) {
  const [action, setAction] = useState<BookmarkAction | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<{ id: string; field: "name" | "value"; draft: string } | null>(null);
  const { columnWidths, handleColumnResizeStart } = useColumnWidths<ColKey>(COLUMN_WIDTHS_KEY, DEFAULT_WIDTHS);

  const { contextMenu, openContextMenu, closeContextMenu } = useContextMenu<{ id: string }>();

  const rows: BookmarkRow[] = bookmarks.map((b) => ({
    ...b, enabled: b.kind === "pointer" || b.kind === "value" ? b.locked : null,
  }));

  // Merge partial changes with the bookmark's current fields so an update never
  // wipes name/comment/group (the backend overwrites name/comment unconditionally).
  const update = useCallback((id: string, changes: { name?: string | null; comment?: string | null; group?: string | null; valueType?: string | null }) => {
    const bm = bookmarks.find((b) => b.id === id);
    if (!bm) return;
    onUpdateBookmark?.(id, {
      name: changes.name !== undefined ? changes.name : bm.name,
      comment: changes.comment !== undefined ? changes.comment : bm.comment,
      group: changes.group !== undefined ? changes.group : bm.group,
      valueType: changes.valueType, // undefined => backend leaves value_type unchanged
    });
  }, [bookmarks, onUpdateBookmark]);

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const toggleSelectAll = useCallback(() => {
    setSelectedIds((prev) => (prev.size === bookmarks.length ? new Set() : new Set(bookmarks.map((b) => b.id))));
  }, [bookmarks]);

  const handleRemoveSelected = useCallback(() => {
    if (selectedIds.size === 0 || !onRemoveBookmarks) return;
    onRemoveBookmarks(Array.from(selectedIds));
    setSelectedIds(new Set());
  }, [selectedIds, onRemoveBookmarks]);

  const generateNewGroupName = useCallback(() => {
    let name = "New Group";
    let counter = 2;
    const existing = new Set(bookmarks.map((b) => b.group).filter(Boolean));
    while (existing.has(name)) { name = `New Group ${counter}`; counter++; }
    return name;
  }, [bookmarks]);

  const commitEdit = useCallback(() => {
    if (!editing) return;
    const bm = bookmarks.find((b) => b.id === editing.id);
    if (bm) {
      if (editing.field === "name") {
        update(bm.id, { name: editing.draft.trim() || null });
      } else {
        if (editing.draft.trim()) onSetValue?.(bm.id, editing.draft.trim());
      }
    }
    setEditing(null);
  }, [editing, bookmarks, update, onSetValue]);

  const navigate = useCallback((b: ResolvedBookmark) => {
    if (!b.is_resolved) return;
    if (b.kind === "code") onNavigateToDisassembly?.(b.resolved_address);
    else onNavigateToMemory?.(b.resolved_address);
  }, [onNavigateToDisassembly, onNavigateToMemory]);

  const allSelected = bookmarks.length > 0 && selectedIds.size === bookmarks.length;

  const renderRow = (b: BookmarkRow, isDragOverlay?: boolean) => {
    const source = b.kind === "expression" ? b.expression ?? "" : undefined;
    const key = `${b.id}:${source}`;
    const expanded = watches.branches.get(key);
    const result = source !== undefined && canUseMemoryOps ? watches.rows?.get(b.id) : undefined;
    const watch = result?.source === source ? result : undefined;
    const value = watch?.value;
    const type = value?.kind === "pointer" ? `${value.layout.name}*` : value?.kind === "location" ? value.ref.name : "integer";
    const expandable = value?.kind === "pointer" ? !!value.address : value?.kind === "location"
      && isExpandable(value.ref) && (value.ref.class.kind !== "pointer" || !!value.numeric);
    const location = value && value.kind !== "integer" ? formatAddress(value.address, pointerSize * 2) : "";
    const address = source === undefined ? b.resolved_address : location;

    return (
    <div data-bookmark-id={isDragOverlay ? undefined : b.id} data-expression={isDragOverlay ? undefined : source}
      onContextMenu={(e) => { if (!isDragOverlay) openContextMenu(e, { id: b.id }); }}>
    <div
      className={cn(
        "flex items-center px-2 py-1 text-xs font-mono hover:bg-muted/50 group",
        selectedIds.has(b.id) && "bg-accent/30",
        source === undefined && !b.is_resolved && "opacity-50",
      )}
    >
      <span className="w-6 shrink-0 flex items-center justify-center">
        <Checkbox
          checked={selectedIds.has(b.id)}
          onCheckedChange={() => toggleSelect(b.id)}
        />
      </span>

      {/* Name (editable) */}
      <span className="flex items-center shrink-0 truncate pr-1" style={{ width: columnWidths.name }}>
        {expandable && (
          <Button variant="ghost" size="icon-xs" aria-expanded={!!expanded}
            aria-label={`${expanded ? "Collapse" : "Expand"} ${source}`} onClick={() => watches.toggle(key)}>
            {expanded ? <ChevronDown /> : <ChevronRight />}
          </Button>
        )}
        {editing?.id === b.id && editing.field === "name" ? (
          <InlineEditInput
            value={editing.draft}
            onChange={(draft) => setEditing({ ...editing, draft })}
            onCommit={commitEdit}
            onCancel={() => setEditing(null)}
            placeholder="bookmark name"
          />
        ) : (
          <span
            className="truncate cursor-text hover:underline"
            title="Click to rename"
            onClick={() => setEditing({ id: b.id, field: "name", draft: b.name ?? "" })}
          >
            {b.name || <span className="text-muted-foreground/60">{source === undefined ? "unnamed" : "expression"}</span>}
          </span>
        )}
      </span>

      {/* Address (navigate) */}
      <span
        className={cn("shrink-0 truncate pr-1", address && LINK_VALUE_CLASS)}
        style={{ width: columnWidths.address }}
        data-field="location"
        title={location ? `${value?.kind === "pointer" ? "Object" : "Storage"} address: ${location}` : address}
        onClick={() => location ? onNavigateToMemory?.(location) : navigate(b)}
      >
        {address || "—"}
      </span>

      {/* Type */}
      <span className="shrink-0 pr-1 truncate" style={{ width: columnWidths.type }}>
        {source !== undefined ? (
          <span data-field="type" title={value ? type : undefined}>{value ? type : "—"}</span>
        ) : b.kind === "code" ? (
          <span className="text-muted-foreground">code</span>
        ) : (
          <Select value={b.value_type ?? "U32"} onValueChange={(v) => update(b.id, { valueType: v })}>
            <SelectTrigger size="xs" className="w-full gap-1 px-2">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {VALUE_TYPES.map((t) => <SelectItem key={t} value={t}>{t}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
      </span>

      {/* Value (editable for value/pointer) */}
      <span className="shrink-0 truncate" style={{ width: columnWidths.value }}>
        {source !== undefined ? (
          <span data-field="value" data-changed={watch?.changed || undefined}
            className={cn(watch?.changed && CHANGED_VALUE_CLASS)} title={value?.text}>
            {value?.text ?? "—"}
          </span>
        ) : b.kind === "code" ? (
          <span className="text-muted-foreground/60">—</span>
        ) : editing?.id === b.id && editing.field === "value" ? (
          <InlineEditInput
            value={editing.draft}
            onChange={(draft) => setEditing({ ...editing, draft })}
            onCommit={commitEdit}
            onCancel={() => setEditing(null)}
          />
        ) : canUseMemoryOps ? (
          <span
            data-changed={changedValueIds?.has(b.id) || undefined}
            className={cn("cursor-text hover:underline", changedValueIds?.has(b.id) && CHANGED_VALUE_CLASS)}
            title="Click to edit value"
            onClick={() => setEditing({ id: b.id, field: "value", draft: plainValue(b.current_value) })}
          >
            {b.current_value ?? "??"}
          </span>
        ) : (
          <span className="text-muted-foreground/60" title="No process — last value read before it exited">
            {b.current_value ?? "??"}
          </span>
        )}
      </span>

      {/* Lock */}
      <span className="w-8 shrink-0 flex items-center justify-center">
        {b.enabled !== null && (
          <Button
            variant="ghost"
            size="icon-xs"
            className={cn(b.locked ? "text-syn-state" : "text-muted-foreground")}
            onClick={() => onToggleLock?.(b.id, !b.locked)}
            disabled={!b.locked && !canUseMemoryOps}
            title={b.locked ? "Unlock value" : canUseMemoryOps ? "Lock (freeze) value" : "Lock (freeze) value — needs a running process"}
          >
            {b.locked ? <Lock /> : <Unlock />}
          </Button>
        )}
      </span>

      {/* Detail: pointer chain or asm + comment */}
      <span className="flex-1 min-w-0 truncate text-muted-foreground" title={source ?? (b.kind === "code" ? `${b.asm_text ?? ""}${b.comment ? `  ; ${b.comment}` : ""}` : formatChain(b))}>
        {source !== undefined && <span className="text-foreground">{source}</span>}
        {b.kind === "pointer" && formatChain(b)}
        {b.kind === "code" && (
          <>
            <span>{b.asm_text}</span>
            {b.comment && <span className="text-muted-foreground ml-2">; {b.comment}</span>}
          </>
        )}
        {b.kind !== "code" && b.comment && <span className="text-muted-foreground">; {b.comment}</span>}
      </span>

      {!isDragOverlay && (
        <span className="w-8 shrink-0 flex items-center justify-center">
          <Button
            variant="ghost"
            size="icon-xs"
            className="opacity-0 group-hover:opacity-100 transition-opacity"
            onClick={() => onRemoveBookmark?.(b.id)}
            title="Remove bookmark"
          >
            <X />
          </Button>
        </span>
      )}
    </div>
    {!isDragOverlay && watch?.error && (
      <div data-field="error" className="pl-8 py-1 text-xs text-destructive break-all">Error: {watch.error}</div>
    )}
    {!isDragOverlay && expanded && watch?.tree && (
      <div className="ml-8 border-l pl-1">
        <TypedValueTree key={key} tree={watch.tree} expanded={expanded} onToggle={path => watches.toggle(key, path)}
          onNavigateToMemory={onNavigateToMemory} />
      </div>
    )}
    </div>
    );
  };

  return (
    <DockPanel ref={panelRef}>
      {sessionId && action && <BookmarkDialog sessionId={sessionId} action={action} onClose={() => setAction(null)} />}
      <GroupedItemList
        items={rows}
        minContentWidth={columnWidths.name + columnWidths.address + columnWidths.type + columnWidths.value + FIXED_COLS_PX}
        onUpdateItemGroup={(id, group) => update(id, { group: group ?? null })}
        // Locking needs a live cell; unlocking is a flag clear that works offline.
        canEnableGroup={(enabled) => !enabled || canUseMemoryOps}
        onEnableGroup={(group, enabled) => {
          rows.filter(b => b.group === group && b.enabled !== null && b.enabled !== enabled)
            .forEach(b => onToggleLock?.(b.id, enabled));
        }}
        onDeleteGroup={(ids) => onRemoveBookmarks?.(ids)}
        renderItem={renderRow}
        groupDotColor="blue"
        renderToolbar={() => (
          <PanelToolbar overflow="wrap">
            <Button variant="outline" size="xs" disabled={!sessionId} onClick={() => setAction({ kind: "expression" })}>
              Add Expression
            </Button>
            <Button variant="outline" size="xs" disabled={!sessionId} onClick={() => setAction({ kind: "Import" })}>Import…</Button>
            <Button variant="outline" size="xs" disabled={!sessionId} onClick={() => setAction({ kind: "Export" })}>Export…</Button>
            <Button
              variant="outline"
              size="xs"
              disabled={selectedIds.size === 0}
              onClick={handleRemoveSelected}
            >
              Remove Selected ({selectedIds.size})
            </Button>
            <div className="flex-1" />
            <span className="text-xs text-muted-foreground">{bookmarks.length} bookmark{bookmarks.length !== 1 ? "s" : ""}</span>
          </PanelToolbar>
        )}
        renderHeader={() => (
          <>
            <span className="w-6 shrink-0 flex items-center justify-center">
              <Checkbox checked={allSelected} onCheckedChange={toggleSelectAll} />
            </span>
            <ResizableHeaderCell width={columnWidths.name} onResizeStart={(e) => handleColumnResizeStart("name", e)}>
              Name
            </ResizableHeaderCell>
            <ResizableHeaderCell width={columnWidths.address} onResizeStart={(e) => handleColumnResizeStart("address", e)}>
              Address
            </ResizableHeaderCell>
            <ResizableHeaderCell width={columnWidths.type} onResizeStart={(e) => handleColumnResizeStart("type", e)}>
              Type
            </ResizableHeaderCell>
            <ResizableHeaderCell width={columnWidths.value} onResizeStart={(e) => handleColumnResizeStart("value", e)}>
              Value
            </ResizableHeaderCell>
            <span className="w-8 shrink-0 text-center">Lock</span>
            <span className="flex-1 min-w-0">Details</span>
            <span className="w-8 shrink-0" />
          </>
        )}
        renderEmptyState={() => (
          <EmptyState icon={<BookmarkIcon className={STATE_ICON_CLASS} />} title="No bookmarks"
            subtitle="Add an expression, import bookmarks, or right-click an address and choose Add to Bookmarks." />
        )}
      />

      {contextMenu && (() => {
        const b = bookmarks.find((x) => x.id === contextMenu.data.id);
        if (!b) return null;
        return (
          <ContextMenu x={contextMenu.x} y={contextMenu.y} onClose={closeContextMenu}>
            {b.kind === "expression" && (
              <ContextMenuItem onClick={() => setAction({ kind: "expression", id: b.id, source: b.expression ?? "" })}>
                Edit Expression
              </ContextMenuItem>
            )}
            {(b.kind === "value" || b.kind === "pointer") && (
              <ContextMenuItem disabled={!b.locked && !canUseMemoryOps} onClick={() => onToggleLock?.(b.id, !b.locked)}>
                {b.locked ? "Unlock value" : "Lock (freeze) value"}
              </ContextMenuItem>
            )}
            <ContextMenuItem onClick={() => setEditing({ id: b.id, field: "name", draft: b.name ?? "" })}>
              Rename
            </ContextMenuItem>
            <ContextMenuItem onClick={() => update(b.id, { group: generateNewGroupName() })}>
              Set Group
            </ContextMenuItem>
            {onFindAccesses && canUseMemoryOps && (b.kind === "value" || b.kind === "pointer") && b.is_resolved && b.resolved_address.startsWith("0x") && (
              <>
                <ContextMenuSeparator />
                <ContextMenuItem icon={<Fingerprint />} onClick={() => onFindAccesses(b.resolved_address, "Write", valueTypeSize(b.value_type))}>
                  Find what writes to this address
                </ContextMenuItem>
                <ContextMenuItem icon={<Fingerprint />} onClick={() => onFindAccesses(b.resolved_address, "ReadWrite", valueTypeSize(b.value_type))}>
                  Find what accesses (read/write)
                </ContextMenuItem>
              </>
            )}
            <ContextMenuSeparator />
            <ContextMenuItem destructive onClick={() => onRemoveBookmark?.(contextMenu.data.id)}>
              Remove Bookmark
            </ContextMenuItem>
          </ContextMenu>
        );
      })()}
    </DockPanel>
  );
}
