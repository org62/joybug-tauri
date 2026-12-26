import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useTargetPlatform } from "@/contexts/SessionTarget";
import { useTypes, type NtBlockKind, type UseTypes } from "@/hooks/useTypes";
import { typesNavigation } from "@/lib/navigationStore";
import { useLiveRefresh } from "@/hooks/useLiveRefresh";
import { useCoalescedRefresh } from "@/hooks/useCoalescedRefresh";
import { useDelayedFlag } from "@/hooks/useDelayedFlag";
import {
  usePopoverDismiss,
  computeAnchoredDropdownRect,
  type AnchoredDropdownRect,
} from "@/hooks/usePopoverDismiss";
import { usePanelFocus } from "@/hooks/usePanelFocus";
import { useAddressSubmission } from "@/hooks/useAddressSubmission";
import { formatTauriError, reportSessionError } from "@/lib/sessionHelpers";
import { ImportHeaderDialog } from "@/components/ImportHeaderDialog";
import { cn } from "@/lib/utils";
import { createExpressionPass, type ExpressionContext } from "@/lib/addressExpression";
import { EnumRows, TypedValueTree } from "@/components/TypedValueTree";
import { loadTypedTree, type TypedTree } from "@/lib/typedTree";
import { AddressExpressionInput } from "@/components/AddressExpressionInput";
import {
  parseHex,
  type CustomFieldDef,
  type CustomTypeDef,
  type TypeLayout,
  layoutRef,
  type TypeSummary,
} from "@/lib/typeSystem";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { DockPanel, PanelToolbar, PanelBody } from "@/components/ui/panel";
import { ScrollArea } from "@/components/ui/scroll-area";
import { EmptyState, LoadingState, ProcessUnavailableState, STATE_ICON_CLASS } from "@/components/ui/empty-state";
import {
  Plus,
  Trash2,
  Boxes,
} from "lucide-react";

// Fixed x64 address of the shared user data page.
const KUSER_SHARED_DATA_ADDR = "0x7FFE0000";

type Mode = "inspect" | "custom";

export interface TypesViewProps {
  sessionId: string | undefined;
  runId?: number;
  /** Memory ops available (process open/attached/running). */
  isActive: boolean;
  /** Target runs live (Running or non-invasive Open) — drives overlay polling. */
  isLive: boolean;
  expressionContext: ExpressionContext;
  onNavigateToMemory?: (address: string) => void;
  /** Dock tab id — "Go to" that tab focuses the type-name input. */
  focusTabId?: string;
}

export const TypesView = ({
  sessionId,
  runId,
  isActive,
  isLive,
  expressionContext,
  onNavigateToMemory,
  focusTabId,
}: TypesViewProps) => {
  const ts = useTypes(sessionId, runId);

  const [mode, setMode] = useState<Mode>("inspect");
  const [customTypes, setCustomTypes] = useState<CustomTypeDef[]>([]);
  // Cross-tab "open _TEB at this address" navigation (e.g. from the Threads view):
  // flip to inspect mode without consuming — the payload stays pending in the
  // channel until the (possibly just-mounted) InspectMode consumes it.
  const navVersion = useSyncExternalStore(typesNavigation.subscribe, typesNavigation.getSnapshot);
  useEffect(() => {
    setMode("inspect");
  }, [navVersion]);

  const reloadCustom = useCallback(async () => {
    try {
      setCustomTypes(await ts.listCustomTypes());
    } catch (e) {
      console.error("Failed to load custom types:", e);
    }
  }, [ts]);

  useEffect(() => {
    reloadCustom();
  }, [reloadCustom]);

  return (
    <DockPanel>
      <PanelToolbar>
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant={mode === "inspect" ? "default" : "ghost"}
            onClick={() => setMode("inspect")}
          >
            Inspect
          </Button>
          <Button
            size="xs"
            variant={mode === "custom" ? "default" : "ghost"}
            onClick={() => setMode("custom")}
          >
            Custom Types
          </Button>
        </div>
      </PanelToolbar>
      {mode === "inspect" ? (
        <InspectMode
          ts={ts}
          sessionId={sessionId}
          isActive={isActive}
          isLive={isLive}
          expressionContext={expressionContext}
          onNavigateToMemory={onNavigateToMemory}
          focusTabId={focusTabId}
          navVersion={navVersion}
        />
      ) : (
        <CustomMode ts={ts} customTypes={customTypes} onChanged={reloadCustom} />
      )}
    </DockPanel>
  );
};

// -------------------------------------------------------------------------
// Inspect mode: pick a type, overlay it on an address, expand nested members.
// -------------------------------------------------------------------------

interface InspectProps {
  ts: UseTypes;
  sessionId: string | undefined;
  isActive: boolean;
  isLive: boolean;
  expressionContext: ExpressionContext;
  onNavigateToMemory?: (address: string) => void;
  focusTabId?: string;
  navVersion: number;
}

interface TypeSelection {
  layout: TypeLayout | null;
  address?: string;
  query?: string;
  emptyTitle?: string;
}

function InspectMode({
  ts,
  sessionId,
  isActive,
  isLive,
  expressionContext,
  onNavigateToMemory,
  focusTabId,
  navVersion,
}: InspectProps) {
  const focusRef = usePanelFocus<HTMLInputElement>(focusTabId);
  const windows = useTargetPlatform().os === "windows";
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<TypeSummary[]>([]);
  const [showResults, setShowResults] = useState(false);
  const [rootLayout, setRootLayout] = useState<TypeLayout | null>(null);
  // Raw expression text vs the resolved overlay address: the input accepts the
  // shared expression grammar (registers, symbols, rax+0x10 math) and resolves
  // to a concrete address on submit, like the memory/disassembly inputs.
  const [addressInput, setAddressInput] = useState("");
  const [address, setAddress] = useState<bigint | null>(null);
  const [loading, setLoading] = useState(false);
  const [emptyTitle, setEmptyTitle] = useState<string>();
  const showLoading = useDelayedFlag(loading, 150);
  const selectionRef = useRef(0);
  const addressSubmission = useAddressSubmission(expressionContext.scope, isActive);
  const queryEditedRef = useRef(false);
  const debounceRef = useRef<number | undefined>(undefined);
  const cancelSearch = useCallback(() => {
    clearTimeout(debounceRef.current);
    debounceRef.current = undefined;
  }, []);

  // The results dropdown is portaled to <body> with fixed positioning so the
  // DockPanel's overflow-hidden can't clip it; anchored under the search input
  // and height-clamped to the viewport.
  const anchorRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [dropdownRect, setDropdownRect] = useState<AnchoredDropdownRect | null>(null);

  useLayoutEffect(() => {
    if (!showResults || results.length === 0 || !anchorRef.current) {
      setDropdownRect(null);
      return;
    }
    setDropdownRect(computeAnchoredDropdownRect(anchorRef.current));
  }, [showResults, results]);

  const closeResults = useCallback(() => setShowResults(false), []);
  usePopoverDismiss(showResults, closeResults, anchorRef, dropdownRef);

  useLayoutEffect(() => {
    setResults([]);
    setShowResults(false);
    setRootLayout(null);
    setQuery("");
    setAddress(null);
    setAddressInput("");
    setEmptyTitle(undefined);
    setLoading(false);
    return () => {
      ++selectionRef.current;
      cancelSearch();
    };
  }, [ts, isActive, cancelSearch]);

  const runSearch = useCallback(
    (q: string) => {
      cancelSearch();
      const trimmed = q.trim();
      if (!trimmed) {
        setResults([]);
        setShowResults(false);
        return;
      }
      const timer = window.setTimeout(async () => {
        // The backend merges custom types into the list (customs first).
        const matches = isActive ? await ts.searchTypes(trimmed, undefined, 300) : [];
        if (debounceRef.current !== timer) return;
        setResults(matches);
        setShowResults(true);
      }, 250);
      debounceRef.current = timer;
    },
    [ts, isActive, cancelSearch],
  );

  const loadSelection = useCallback(
    async (action: string, request: () => Promise<TypeSelection>, addressCurrent?: () => boolean) => {
      const token = ++selectionRef.current;
      queryEditedRef.current = false;
      cancelSearch();
      setLoading(true);
      setShowResults(false);
      setRootLayout(null);
      setEmptyTitle(undefined);
      try {
        const selection = await request();
        if (token !== selectionRef.current) return;
        setRootLayout(selection.layout);
        setEmptyTitle(selection.emptyTitle);
        if (selection.query !== undefined && !queryEditedRef.current) setQuery(selection.query);
        // A newer Go supersedes the shortcut's address, but not its layout.
        if (selection.address !== undefined && addressCurrent?.()) {
          setAddress(selection.address ? parseHex(selection.address) : null);
          setAddressInput(selection.address);
        }
      } catch (e) {
        if (token === selectionRef.current) reportSessionError(action, e, sessionId);
      } finally {
        if (token === selectionRef.current) setLoading(false);
      }
    },
    [sessionId, cancelSearch],
  );

  const loadType = useCallback(
    (name: string, moduleBase?: string, address?: string) => {
      setQuery(name);
      return loadSelection("load type", async () => ({
        layout: await ts.getType(name, moduleBase),
        address,
      }), address === undefined ? undefined : addressSubmission.begin());
    },
    [ts, loadSelection, addressSubmission],
  );

  const loadNtBlock = useCallback(
    (kind: NtBlockKind) => {
      const label = kind.toUpperCase();
      setQuery("");
      setAddress(null);
      setAddressInput("");
      return loadSelection(`load ${label} overlay`, async () => {
        const { address, layout } = await ts.getNtBlockOverlay(kind);
        return {
          layout,
          address: address ?? "",
          query: layout?.name,
          emptyTitle: !address ? `${label} address unavailable`
            : !layout ? `No matching ${label} layout` : undefined,
        };
      }, addressSubmission.begin());
    },
    [ts, loadSelection, addressSubmission],
  );

  useEffect(() => {
    // StrictMode replays mount effects. Consume only after cleanup has canceled
    // the first pass, or it would invalidate the load and lose the navigation.
    let canceled = false;
    queueMicrotask(() => {
      if (canceled) return;
      const request = typesNavigation.consume();
      if (request && isActive) void loadType(request.typeName, undefined, request.address);
    });
    return () => { canceled = true; };
  }, [navVersion, isActive, loadType]);

  return (
    <>
      <PanelToolbar stack>
        <div ref={anchorRef}>
          <Input
            ref={focusRef}
            inputSize="xs"
            placeholder={isActive ? (windows ? "Type name (e.g. _PEB, _TEB)…" : "Type name…") : "Open, attach, or run a process"}
            value={query}
            disabled={!isActive}
            onChange={(e) => {
              queryEditedRef.current = true;
              setQuery(e.target.value);
              runSearch(e.target.value);
            }}
            onFocus={() => query && runSearch(query)}
          />
          {showResults && results.length > 0 && dropdownRect &&
            createPortal(
              <div
                ref={dropdownRef}
                className="fixed z-50"
                style={{ left: dropdownRect.left, top: dropdownRect.top, width: dropdownRect.width }}
              >
                <ScrollArea
                  className="rounded-md border bg-popover shadow-md"
                  style={{ maxHeight: dropdownRect.maxHeight }}
                >
                  {results.slice(0, 200).map((r, i) => (
                    <Button
                      key={`${r.source}-${r.module_base}-${r.name}-${i}`}
                      size="xs"
                      variant="ghost"
                      className="flex h-auto w-full items-center justify-between gap-2 rounded-none px-2 py-1 text-left font-normal"
                      onClick={() => loadType(r.name, r.source === "custom" ? undefined : r.module_base)}
                    >
                      <span className="font-mono truncate">{r.name}</span>
                      <span className="shrink-0 text-muted-foreground">
                        {r.module_name} · {r.size}B
                      </span>
                    </Button>
                  ))}
                </ScrollArea>
              </div>,
              document.body,
            )}
        </div>
        <AddressExpressionInput
          value={addressInput}
          onChange={setAddressInput}
          onResolve={setAddress}
          expressionContext={expressionContext}
          submission={addressSubmission}
          sessionId={sessionId}
          disabled={!isActive}
          inputClassName="flex-1"
          historyKey="types-address"
        />
        {windows && <div className="flex flex-wrap items-center gap-1">
          <Button
            size="xs"
            variant="outline"
            disabled={!isActive}
            onClick={() => loadType("_KUSER_SHARED_DATA", undefined, KUSER_SHARED_DATA_ADDR)}
          >
            KUSER
          </Button>
          <Button size="xs" variant="outline" disabled={!isActive} onClick={() => loadNtBlock("teb")}>
            TEB
          </Button>
          <Button size="xs" variant="outline" disabled={!isActive} onClick={() => loadNtBlock("peb")}>
            PEB
          </Button>
        </div>}
      </PanelToolbar>
      <PanelBody>
        {sessionId && !isActive ? (
          <ProcessUnavailableState icon={Boxes} what="Types" />
        ) : loading ? (
          showLoading && <LoadingState icon={Boxes} title="Loading type" />
        ) : !rootLayout ? (
          <EmptyState
            icon={<Boxes className={STATE_ICON_CLASS} />}
            title={emptyTitle ?? "Pick a type to inspect its layout"}
            subtitle={emptyTitle ? undefined : windows ? "Search by name, or use the KUSER / TEB / PEB shortcuts. Set an address to overlay live values." : "Search by name. Set an address to overlay live values."}
            reserveSubtitle
          />
        ) : (
          // pr-3 keeps ml-auto values clear of the overlay scrollbar (w-2.5).
          <div className="p-1 pr-3 text-xs">
            <div className="flex items-center gap-2 px-1 py-1 font-mono">
              <span className="font-semibold">{rootLayout.name}</span>
              <span className="text-muted-foreground">
                {rootLayout.kind} · {rootLayout.size} bytes
              </span>
              {rootLayout.source === "custom" && (
                <Badge size="xs" variant="secondary">
                  custom
                </Badge>
              )}
            </div>
            <TypeOverlay
              key={address?.toString()}
              ts={ts}
              sessionId={sessionId}
              isLive={isLive}
              layout={rootLayout}
              pointerSize={expressionContext.pointerSize}
              address={address}
              onNavigateToMemory={onNavigateToMemory}
            />
          </div>
        )}
      </PanelBody>
    </>
  );
}

interface OverlayProps {
  pointerSize?: number;
  ts: UseTypes;
  sessionId: string | undefined;
  isLive: boolean;
  layout: TypeLayout;
  address: bigint | null;
  onNavigateToMemory?: (address: string) => void;
}

function TypeOverlay({ ts, sessionId, isLive, layout, address, pointerSize, onNavigateToMemory }: OverlayProps) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [result, setResult] = useState<TypedTree | string>();
  const load = useCallback(async () => {
    const pass = createExpressionPass({ types: ts });
    try {
      return await loadTypedTree(pass.types!, layoutRef(layout), layout.module_base, address, expanded, layout, pointerSize);
    } catch (error) {
      return formatTauriError(error);
    }
  }, [ts, layout, address, expanded, pointerSize]);
  const refresh = useCoalescedRefresh(load, setResult);
  useLiveRefresh(sessionId, isLive && address !== null, () => {
    if (address !== null) refresh();
  });

  if (typeof result === "string") return <div className="text-destructive">{result}</div>;
  if (!result) return null;
  return (
    <TypedValueTree
      tree={result}
      expanded={expanded}
      onToggle={(path) => setExpanded((prev) => {
        const next = new Set(prev);
        if (!next.delete(path)) next.add(path);
        return next;
      })}
      onNavigateToMemory={onNavigateToMemory}
    />
  );
}

// -------------------------------------------------------------------------
// Custom mode: build/edit user-defined types (form + C-like text parser).
// -------------------------------------------------------------------------

interface CustomProps {
  ts: UseTypes;
  customTypes: CustomTypeDef[];
  onChanged: () => Promise<void>;
}

const BLANK_TYPE: CustomTypeDef = {
  id: "",
  name: "",
  fields: [],
  is_union: false,
  size: null,
  comment: null,
};

function CustomMode({ ts, customTypes, onChanged }: CustomProps) {
  const [editing, setEditing] = useState<CustomTypeDef | null>(null);
  const [importing, setImporting] = useState(false);
  const [enumId, setEnumId] = useState<string | null>(null);
  const selectedEnum = enumId ? customTypes.find((c) => c.id === enumId && c.enum_values) : undefined;
  const parseRequest = useRef(0);
  const [textMode, setTextMode] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);

  const startNew = () => {
    ++parseRequest.current;
    setEnumId(null);
    setTextMode(false);
    setEditing({ ...BLANK_TYPE, fields: [{ name: "", type_expr: "", offset: null, comment: null }] });
    setText("");
    setError(null);
  };

  const edit = (def: CustomTypeDef) => {
    ++parseRequest.current;
    setEnumId(def.enum_values ? def.id : null);
    setEditing(def.enum_values ? null : def);
    setTextMode(false);
    setError(null);
  };

  const save = async () => {
    if (!editing) return;
    try {
      await ts.saveCustomType(editing);
      setEditing(null);
      onChanged();
    } catch (e) {
      setError(formatTauriError(e));
    }
  };

  const remove = async (id: string) => {
    try {
      await ts.deleteCustomType(id);
      if (editing?.id === id) setEditing(null);
      await onChanged();
    } catch (e) {
      setError(formatTauriError(e));
    }
  };

  const parseText = async () => {
    const request = ++parseRequest.current;
    try {
      const def = await ts.parseCustomTypeText(text);
      if (request !== parseRequest.current) return;
      setEditing((prev) => prev && { ...def, id: prev.id });
      setTextMode(false);
      setError(null);
    } catch (e) {
      if (request === parseRequest.current) setError(formatTauriError(e));
    }
  };

  const updateField = (i: number, patch: Partial<CustomFieldDef>) => {
    setEditing((prev) => {
      if (!prev) return prev;
      const fields = prev.fields.map((f, idx) => (idx === i ? { ...f, ...patch } : f));
      return { ...prev, fields };
    });
  };

  return (
    <>
      <PanelToolbar overflow="wrap">
        <Button size="xs" variant="outline" onClick={startNew}>
          <Plus className="h-3 w-3" /> New Type
        </Button>
        <Button size="xs" variant="outline" disabled={!!editing} onClick={() => setImporting(true)}>
          Import Header…
        </Button>
        {editing && (
          <Button
            size="xs"
            variant={textMode ? "default" : "ghost"}
            onClick={() => {
              ++parseRequest.current;
              setTextMode((v) => !v);
              setError(null);
            }}
          >
            Paste C struct
          </Button>
        )}
      </PanelToolbar>
      {importing && <ImportHeaderDialog ts={ts} onImported={onChanged} onClose={() => setImporting(false)} />}
      <PanelBody className="@container" key={selectedEnum?.id ?? editing?.id ?? "list"}>
        {!editing && error && <p className="p-2 text-xs text-destructive">{error}</p>}
        <div className="flex gap-2 p-2 text-xs">
          {/* In narrow docks, show the list or the selected detail, never crush both. */}
          <div className={cn("w-full shrink-0 pr-2 @lg:block @lg:w-48 @lg:border-r", (editing || selectedEnum) && "hidden")}>
            {customTypes.length === 0 ? (
              <p className="text-muted-foreground">No custom types yet.</p>
            ) : (
              customTypes.map((c) => (
                <div
                  key={c.id}
                  className={cn("group flex items-center gap-1 rounded hover:bg-accent", (editing?.id ?? selectedEnum?.id) === c.id && "bg-accent")}
                >
                  <Button size="xs" variant="ghost" className="min-w-0 flex-1 justify-start" onClick={() => edit(c)}>
                    <span className="font-mono truncate" title={c.name}>{c.name}</span>
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`Delete ${c.name}`}
                    className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-muted-foreground hover:text-destructive"
                    onClick={() => void remove(c.id)}
                  >
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </div>
              ))
            )}
          </div>

          {/* Editor */}
          <div className={cn("min-w-0 flex-1 @lg:block", !editing && !selectedEnum && "hidden")}>
            {selectedEnum?.enum_values ? (
              <>
                <Button size="xs" variant="ghost" className="@lg:hidden" onClick={() => setEnumId(null)}>
                  Back to types
                </Button>
                <div className="break-all font-mono font-semibold">enum {selectedEnum.name}</div>
                <EnumRows values={selectedEnum.enum_values} />
              </>
            ) : !editing ? (
              <p className="text-muted-foreground">Select a type to edit, or create a new one.</p>
            ) : textMode ? (
              <div className="space-y-2">
                <Textarea
                  rows={10}
                  textareaSize="xs"
                  className="font-mono"
                  placeholder={"struct MyType {\n    unsigned long Flags;\n    void* Next;\n    wchar_t Name[16];\n};"}
                  value={text}
                  onChange={(e) => { ++parseRequest.current; setText(e.target.value); }}
                />
                <Button size="xs" onClick={parseText}>
                  Parse
                </Button>
                <Button size="xs" variant="ghost" onClick={() => {
                  ++parseRequest.current;
                  setEditing(null);
                  setError(null);
                }}>Cancel</Button>
                {error && <p className="text-destructive">{error}</p>}
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <Input
                    inputSize="xs"
                    placeholder="Type name"
                    value={editing.name}
                    className="font-mono"
                    onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                  />
                  <label className="flex items-center gap-1 shrink-0">
                    <Checkbox
                      checked={editing.is_union}
                      onCheckedChange={(checked) => setEditing({ ...editing, is_union: checked === true })}
                    />
                    union
                  </label>
                </div>

                {/* Fields */}
                <div className="space-y-1">
                  <div className="flex gap-1 text-muted-foreground">
                    <span className="flex-1">field</span>
                    <span className="flex-1">type</span>
                    <span className="w-16">offset</span>
                    <span className="w-4" />
                  </div>
                  {editing.fields.map((f, i) => (
                    <div key={i} className="flex items-center gap-1">
                      <Input
                        inputSize="xs"
                        placeholder="name"
                        value={f.name}
                        className="flex-1 font-mono"
                        onChange={(e) => updateField(i, { name: e.target.value })}
                      />
                      <Input
                        inputSize="xs"
                        placeholder="u32 / void* / struct name"
                        value={f.type_expr}
                        className="flex-1 font-mono"
                        onChange={(e) => updateField(i, { type_expr: e.target.value })}
                      />
                      <Input
                        inputSize="xs"
                        placeholder="auto"
                        value={f.offset != null ? `0x${f.offset.toString(16)}` : ""}
                        className="w-16 font-mono"
                        onChange={(e) => {
                          const v = e.target.value.trim();
                          const parsed = v ? parseInt(v.replace(/^0x/i, ""), 16) : NaN;
                          updateField(i, { offset: Number.isNaN(parsed) ? null : parsed });
                        }}
                      />
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        className="h-5 w-4 text-muted-foreground hover:text-destructive"
                        onClick={() =>
                          setEditing({ ...editing, fields: editing.fields.filter((_, idx) => idx !== i) })
                        }
                      >
                        <Trash2 className="h-3 w-3" />
                      </Button>
                    </div>
                  ))}
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      setEditing({
                        ...editing,
                        fields: [...editing.fields, { name: "", type_expr: "", offset: null, comment: null }],
                      })
                    }
                  >
                    <Plus className="h-3 w-3" /> Add field
                  </Button>
                </div>

                <div className="flex items-center gap-2">
                  <Button size="xs" onClick={save} disabled={!editing.name.trim()}>
                    Save
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => setEditing(null)}>
                    Cancel
                  </Button>
                  {error && <p className="text-destructive">{error}</p>}
                </div>
              </div>
            )}
          </div>
        </div>
      </PanelBody>
    </>
  );
}
