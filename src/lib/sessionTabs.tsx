import { imageTerms } from "@/lib/imageTerms";
import React from "react";
import type { SessionTarget } from "@/contexts/SessionTarget";
import type { PlatformFeatures } from "@/contexts/PlatformContext";
import {
  Code, Cpu, Box, Layers, ListTree, Search, HardDrive, MapPin, FileCode, FileDiff, Braces, GitFork, BookOpen,
  ScanSearch, Puzzle, Crosshair, Bookmark as BookmarkIcon, Boxes, Type, Radar, Fingerprint, KeyRound, Activity,
} from "lucide-react";
import type { ActionId } from "@/lib/keybindings";

// Single source of truth for the session's dock tabs. The Windows menu, the
// command palette, the keyboard chords, the initial layout and the tab contents
// all derive from this table — before it existed the same list was hand-written
// in four places and drifted (access_trace had no chord, memory was missing from
// the Windows menu). Mirrors the PE_TAB_DEFS pattern in pages/PeReader.tsx.

/** Menu submenu + palette section. Presentation only — see `home` for placement. */
export type TabCategory = "Code" | "Process" | "Memory" | "Search" | "Symbols" | "Debug";

/** Panel ids seeded in DebuggerDockingConfig.initialLayout. rc-dock preserves
 *  explicit box ids, which is what makes a tab's home resolvable at open time. */
export type HomePanelId =
  | "panel-left-top"
  | "panel-left-bottom"
  | "panel-center"
  | "panel-right-top"
  | "panel-right-bottom";

/** A tab's display title on the given platform. */
export function tabTitle(def: Pick<SessionTabDef, "title">, os: string): string {
  return typeof def.title === "function" ? def.title(os) : def.title;
}

export interface SessionTabDef {
  /** Dock tab id — also the layout key and the palette command suffix. */
  id: string;
  /** Dock tab title, Windows menu label, and "Go to {title}" in the palette.
   *  A function when the name depends on the platform (`tabTitle`). */
  title: string | ((os: string) => string);
  category: TabCategory;
  home: HomePanelId;
  /** Keybinding action; omitted for tabs with no chord (memory, access_trace). */
  action?: ActionId;
  /** Palette only — the Windows menu stays text-only. */
  icon: React.ReactNode;
  /** Extra cmdk fuzzy-match terms. */
  keywords?: string[];
  /** Minimum useful panel width in px. When opening, candidate panels narrower
   *  than this are skipped (falling back to the widest one). Omitted = fits
   *  anywhere, so a narrow side column is fine. */
  minWidth?: number;
  /** Platform feature this tab needs; hidden from the Windows menu and the
   *  palette when `PlatformFeatures[requires]` is false (see usePlatform). */
  requires?: keyof PlatformFeatures;
}

/** Width below which the wide views (hex dumps, disassembly, PE tables) become unusable. */
const WIDE = 560;

export const SESSION_TAB_CATEGORIES: TabCategory[] = [
  "Code", "Process", "Memory", "Search", "Symbols", "Debug",
];

// Category is not derivable from home, nor the reverse: the Process tabs live in
// both side columns, while most categories share the center panel.
// `as const` is what yields the SessionTabId union below; consumers read the
// widened SESSION_TAB_DEFS so optional fields stay accessible.
const TAB_DEFS = [
  // ── Code ──
  { id: "disassembly", title: "Disassembly", category: "Code", home: "panel-center", minWidth: WIDE,
    action: "panel.disassembly", icon: <Code className="size-4" />,
    keywords: ["disassembly", "asm", "code"] },
  { id: "disassembly-help", title: "Disassembly Help", category: "Code", home: "panel-right-bottom",
    icon: <BookOpen className="size-4" />, keywords: ["instruction", "help", "opcode", "encoding"] },
  { id: "graph", title: "Disassembly Graph", category: "Code", home: "panel-center", minWidth: WIDE,
    icon: <GitFork className="size-4" />, keywords: ["graph", "cfg", "basic block"] },
  { id: "source", title: "Source", category: "Code", home: "panel-center", minWidth: WIDE,
    action: "panel.source", icon: <FileCode className="size-4" />,
    keywords: ["source", "code", "c", "cpp", "line"] },
  { id: "pseudocode", title: "Pseudocode", category: "Code", home: "panel-center", minWidth: WIDE,
    icon: <Braces className="size-4" />,
    keywords: ["pseudocode", "decompiler", "decompile", "c", "kuna"] },
  { id: "code_explorer", title: "Code Explorer", category: "Code", home: "panel-center", minWidth: WIDE,
    action: "panel.codeExplorer", icon: <Radar className="size-4" />,
    keywords: ["code", "explorer", "coverage", "heatmap", "functions", "breakpoint"] },

  // ── Process ──
  { id: "registers", title: "Registers", category: "Process", home: "panel-right-top",
    action: "panel.registers", icon: <Cpu className="size-4" />,
    keywords: ["registers", "regs"] },
  { id: "callstack", title: "Stack", category: "Process", home: "panel-right-bottom",
    action: "panel.callstack", icon: <ListTree className="size-4" />,
    keywords: ["callstack", "call stack", "stack", "frames", "rsp"] },
  { id: "threads", title: "Threads", category: "Process", home: "panel-left-bottom",
    action: "panel.threads", icon: <Layers className="size-4" />,
    keywords: ["threads"] },
  { id: "handles", title: "Handles", category: "Process", home: "panel-center", minWidth: WIDE,
    action: "panel.handles", icon: <KeyRound className="size-4" />,
    keywords: ["handles", "windows", "hwnd", "tcp", "connections", "sockets", "privileges", "token", "objects",
      "file descriptors", "fd", "pipes", "capabilities"],
    requires: "handles" },
  { id: "modules", title: "Modules", category: "Process", home: "panel-left-top",
    action: "panel.modules", icon: <Box className="size-4" />,
    keywords: ["modules", "dll"] },
  { id: "etw_events", title: "ETW Events", category: "Process", home: "panel-center", minWidth: WIDE,
    icon: <Activity className="size-4" />,
    keywords: ["etw", "sandbox", "trace", "events", "file", "registry", "network", "process", "detonate", "telemetry"],
    requires: "etw" },

  // ── Memory ──
  { id: "memory", title: "Memory", category: "Memory", home: "panel-center", minWidth: WIDE,
    icon: <HardDrive className="size-4" />,
    keywords: ["memory", "hex", "dump"] },
  { id: "memory_regions", title: "Memory Regions", category: "Memory", home: "panel-center", minWidth: WIDE,
    action: "panel.memoryRegions", icon: <HardDrive className="size-4" />,
    keywords: ["memory", "regions", "map"] },
  { id: "strings", title: "Strings", category: "Memory", home: "panel-center", minWidth: WIDE,
    action: "panel.strings", icon: <Type className="size-4" />,
    keywords: ["strings", "ascii", "unicode", "utf16", "text"] },

  // ── Search ──
  { id: "memory_search", title: "Memory Search", category: "Search", home: "panel-center", minWidth: WIDE,
    action: "panel.memorySearch", icon: <Search className="size-4" />,
    keywords: ["memory", "search", "find", "pattern"] },
  { id: "memory_scanner", title: "Memory Scanner", category: "Search", home: "panel-center", minWidth: WIDE,
    action: "panel.memoryScanner", icon: <ScanSearch className="size-4" />,
    keywords: ["memory", "scanner", "scan", "cheat"] },
  { id: "pointer_scan", title: "Pointer Scan", category: "Search", home: "panel-center", minWidth: WIDE,
    action: "panel.pointerScan", icon: <Crosshair className="size-4" />,
    keywords: ["pointer", "scan", "path", "cheat", "static"] },
  { id: "access_trace", title: "Access Trace", category: "Search", home: "panel-center", minWidth: WIDE,
    icon: <Fingerprint className="size-4" />,
    keywords: ["access", "trace", "watchpoint", "reads", "writes", "hardware", "what accesses"] },

  // ── Symbols ──
  { id: "symbols", title: "Symbols", category: "Symbols", home: "panel-left-top",
    action: "panel.symbols", icon: <Search className="size-4" />,
    keywords: ["symbols", "functions"] },
  { id: "types", title: "Types", category: "Symbols", home: "panel-left-top",
    action: "panel.types", icon: <Boxes className="size-4" />,
    keywords: ["types", "struct", "teb", "peb", "kuser"] },
  { id: "peviewer", title: (os) => imageTerms(os).viewer, category: "Symbols", home: "panel-left-top", minWidth: WIDE,
    action: "panel.peViewer", icon: <FileCode className="size-4" />,
    keywords: ["pe", "elf", "portable", "executable", "image", "viewer"] },

  // ── Debug ──
  { id: "breakpoints", title: "Breakpoints", category: "Debug", home: "panel-center",
    action: "panel.breakpoints", icon: <MapPin className="size-4" />,
    keywords: ["breakpoints", "bp"] },
  { id: "patches", title: "User Patches", category: "Debug", home: "panel-center", minWidth: WIDE,
    action: "panel.patches", icon: <Puzzle className="size-4" />,
    keywords: ["patches", "assemble", "patch", "user"] },
  { id: "image_patches", title: "Image Patches", category: "Debug", home: "panel-center", minWidth: WIDE,
    action: "panel.imagePatches", icon: <FileDiff className="size-4" />,
    keywords: ["image", "patches", "patch", "hook", "diff", "modified", "detour"] },
  { id: "bookmarks", title: "Bookmarks", category: "Debug", home: "panel-center",
    action: "panel.bookmarks", icon: <BookmarkIcon className="size-4" />,
    keywords: ["bookmarks", "bookmark", "freeze", "lock", "cheat", "address"] },
] as const satisfies readonly SessionTabDef[];

/** Every tab id the session knows about — the key type for tab-content records. */
export type SessionTabId = (typeof TAB_DEFS)[number]["id"];

export const SESSION_TAB_DEFS: readonly SessionTabDef[] = TAB_DEFS;

/** The tabs this platform can serve — what the Windows menu and palette list. */
const MANAGED_TABS = new Set<SessionTabId>([
  "disassembly", "disassembly-help", "graph", "source", "pseudocode", "registers", "callstack", "threads", "handles",
  "modules", "memory", "memory_regions", "symbols", "types", "peviewer", "breakpoints", "image_patches",
]);

export function visibleSessionTabs(target: SessionTarget): SessionTabDef[] {
  return SESSION_TAB_DEFS.filter((d) => (!d.requires || target.features[d.requires]) &&
    (!target.managed || MANAGED_TABS.has(d.id as SessionTabId)));
}

const SESSION_TAB_BY_ID = new Map<string, SessionTabDef>(SESSION_TAB_DEFS.map((d) => [d.id, d]));

export const SESSION_TAB_BY_ACTION = new Map<ActionId, SessionTabDef>(
  SESSION_TAB_DEFS.filter((d) => d.action).map((d) => [d.action as ActionId, d]),
);

/** Dynamic memory tabs are "memory-1", "memory-2", … — all share the `memory` def. */
export function sessionTabDefFor(tabId: string): SessionTabDef | undefined {
  const baseId = tabId.startsWith("memory-") ? "memory" : tabId;
  return SESSION_TAB_BY_ID.get(baseId);
}
