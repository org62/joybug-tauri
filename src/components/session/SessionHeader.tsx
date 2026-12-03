import React from 'react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Activity, Square, Play, RedoDot, ArrowDownToDot, ArrowUpFromDot, Pause, Plus, ChevronDown, Unplug, Loader2, AlertTriangle, RotateCcw, HardDriveDownload, FileDown, Unlink } from 'lucide-react';
import { exceptionName, formatExceptionCode, EXCEPTION_SINGLE_STEP } from '@/lib/exceptionNames';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { DockWindowsMenu, DockWindowsMenuGroup } from '@/components/DockWindowsMenu';
import { visibleSessionTabs, tabTitle, SESSION_TAB_CATEGORIES } from '@/lib/sessionTabs';
import { useTargetPlatform } from '@/contexts/SessionTarget';
import { DebugEventInfo, DebugSession, ExceptionDetail, SessionContext, SessionStatus } from '@/contexts/SessionContext';
import { useHoverPopup } from '@/hooks/useHoverPopup';
import { ExceptionHoverPopup } from '@/components/ExceptionDetailBlock';
import { shortHex } from '@/lib/hexUtils';
import { guestLabel } from '@/lib/linuxGuest';
import { sessionDisplayName, dumpMenuLabels } from '@/lib/sessionHelpers';
import { useKeybindingContext } from '@/contexts/KeybindingContext';
import { useDebugSettings } from '@/hooks/useDebugSettings';
import { useTelemetryStatus, type TelemetryStatus } from '@/lib/perf';
import { cn } from '@/lib/utils';

export interface SessionHeaderProps {
  session: DebugSession;
  busyAction: "go" | "stepIn" | "stepOut" | "stepOver" | "stop" | "restart" | "pause" | "detach" | "attach" | "dump" | null;
  handleGo: () => void;
  handleGoPassException: () => void;
  handleStepIn: () => void;
  handleStepOver: () => void;
  handleStepOut: () => void;
  handleStop: () => void;
  handleStart: () => void;
  handleRestart: () => void;
  handlePause: () => void;
  handleDetach: () => void;
  handleCreateDump: (fullMemory: boolean) => void;
  handleAttach: () => void;
  canStep: boolean;
  canPassException: boolean;
  canStop: boolean;
  canStart: boolean;
  canPause: boolean;
  canDetach: boolean;
  canDump: boolean;
  dockingRef: React.RefObject<{ getActiveTabs: () => string[] }>; // rc-dock doesn't export DockingLayoutRef type properly
  getStatusBadge: (status: SessionStatus) => React.ReactNode;
  toggleTab: (tabId: string) => void;
  resetLayout: () => void;
  addNewMemoryTab?: () => void;
  /** Number of modules whose symbols are still downloading (0 hides the indicator). */
  symbolLoadingCount?: number;
}

/** Target architecture, shown once a process exists. WOW64 gets its own
 *  label: the 32-bit register file and 4-byte pointers are visible everywhere. */
const ARCH_LABEL: Record<NonNullable<DebugSession["arch"]>, string> = {
  X86: "x86 (WOW64)",
  X64: "x64",
  Arm64: "ARM64",
};

const ArchBadge: React.FC<{ session: DebugSession }> = ({ session }) => {
  const label = session.arch ? ARCH_LABEL[session.arch] : null;
  if (!label) return null;
  return (
    <Badge variant="outline" size="xs" data-testid="session-arch" title="Target architecture">
      {label}
    </Badge>
  );
};

/**
 * Says so while a Settings -> Diagnostics switch changes what this view shows
 * or records, so a degraded disassembly is never mistaken for the real one
 * and telemetry is never on unnoticed.
 */
const DiagnosticsBadges: React.FC = () => {
  const { settings } = useDebugSettings();
  const degraded = settings.diag_naive_disassembly
    ? "Naive disassembly"
    : settings.diag_skip_symbolization ? "No symbols in disassembly" : null;
  // The backend's verdict, not the switches: it also knows whether the
  // collector address is one it can use, and whether the collector answers.
  const telemetry = useTelemetryStatus();
  const unsent = telemetry ? unsentTelemetry(telemetry) : null;
  return (
    <>
      {degraded && (
        <Badge
          variant="outline"
          size="xs"
          data-testid="session-diag-disassembly"
          title="A diagnostic disassembly mode is on (Settings → Diagnostics)"
        >
          <AlertTriangle />
          {degraded}
        </Badge>
      )}
      {telemetry?.active && (
        <Badge
          variant="outline"
          size="xs"
          data-testid="session-telemetry"
          data-connected={unsent ? 'false' : 'true'}
          className={cn(unsent && 'text-muted-foreground opacity-60')}
          title={unsent ?? 'Performance telemetry is on (Settings → Diagnostics)'}
        >
          {unsent ? <Unlink /> : <Activity />}
          Telemetry
        </Badge>
      )}
    </>
  );
};

/**
 * Why telemetry that is on is not reaching its collector, or null when it is
 * (or when it only records to a file). Only the file switch can make up for it.
 */
function unsentTelemetry(status: TelemetryStatus): string | null {
  if (!status.url || status.connected === true) return null;
  const fallback = status.recording_to_file ? ' Recording to file only.' : '';
  if (status.connected === null) return `Telemetry is not connected yet: trying ${status.url}.${fallback}`;
  const reason = status.last_error ? `\n${status.last_error}` : '';
  return `Telemetry is not connected: the collector at ${status.url} cannot be reached.${fallback}${reason}\n(Settings → Diagnostics)`;
}

const ExceptionBadge: React.FC<{ event: DebugEventInfo | null }> = ({ event }) => {
  // The header renders inside the session's context provider; frame clicks in
  // the popup navigate the disassembly through the same callback the panels use.
  const navigate = React.useContext(SessionContext)?.onNavigateToDisassembly;
  const popup = useHoverPopup<ExceptionDetail>(300);
  if (event?.event_type !== "Exception" || event.exception_code == null) return null;
  const code = event.exception_code;
  const secondChance = event.exception_first_chance === false;
  const detail = event.exception ?? null;
  // The backend's record names the code; `exceptionName` is only the fallback
  // for an event that reaches the badge without one.
  const name = detail?.name ?? exceptionName(code);
  // A single-step exception reaching us is always program-raised — the
  // debugger's own steps surface as StepComplete, never as an Exception.
  // Spell that out so the user isn't misled into thinking they stepped.
  const isProgramSingleStep = code === EXCEPTION_SINGLE_STEP;
  // Access violations name the access and the referenced address right on the
  // badge ("write 0xDEAD0000"); everything else in the hover popup.
  const memory = detail?.access && detail.referenced_address
    ? ` · ${detail.access} ${shortHex(detail.referenced_address)}`
    : "";
  const label = isProgramSingleStep
    ? `${name} · raised by program`
    : `${name}${memory}${secondChance ? " · second-chance" : ""}`;
  const title = isProgramSingleStep
    ? "The debuggee raised this single-step exception itself — this is NOT a debugger step. Use Go ▸ Pass Exception to deliver it to the program's own handler, or Go ▸ Handle Exception to swallow it."
    : `${name} (${formatExceptionCode(code)}) — ${secondChance ? "second" : "first"}-chance`;
  return (
    <>
      <Badge
        variant="destructive"
        size="xs"
        data-testid="session-exception"
        // The popup carries the full record when the backend produced one;
        // the native title stays only for events without it.
        title={detail ? undefined : title}
        onMouseEnter={detail ? (e) => popup.show(e, detail) : undefined}
        onMouseMove={detail ? popup.move : undefined}
        onMouseLeave={detail ? popup.leave : undefined}
      >
        <AlertTriangle className="h-3 w-3 mr-1" />
        {label}
      </Badge>
      <ExceptionHoverPopup
        popup={popup}
        testId="session-exception-popup"
        onClickAddress={navigate}
        header={isProgramSingleStep ? title : undefined}
      />
    </>
  );
};

export const SessionHeader: React.FC<SessionHeaderProps> = ({
  session,
  busyAction,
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
  handleCreateDump,
  handleAttach,
  canStep,
  canPassException,
  canStop,
  canStart,
  canPause,
  canDetach,
  canDump,
  getStatusBadge,
  toggleTab,
  resetLayout,
  addNewMemoryTab,
  dockingRef,
  symbolLoadingCount = 0,
}) => {
  const { getKeybinding } = useKeybindingContext();

  // Non-invasive Open session: no debug loop, so no stepping/pause. The single
  // Attach/Detach button becomes "Attach" here and "Detach" once attached.
  const isOpen = !session.linux_guest && session.status === 'Open';

  // One submenu per category — twenty windows are too many to scan flat.
  // "Add Memory Window" lives inside the Memory submenu, next to the tabs it
  // creates, rather than at the top level.
  const platform = useTargetPlatform();
  const dumpLabels = dumpMenuLabels(platform.os);
  const windowGroups: DockWindowsMenuGroup[] = SESSION_TAB_CATEGORIES.map((category) => ({
    label: category,
    tabs: visibleSessionTabs(platform)
      .filter((d) => d.category === category)
      .map((d) => ({
        id: d.id,
        label: tabTitle(d, platform.os),
        shortcut: d.action ? getKeybinding(d.action) : undefined,
      })),
    children: category === "Memory" && addNewMemoryTab && (
      <DropdownMenuItem onSelect={(e: Event) => { e.preventDefault(); addNewMemoryTab(); }}>
        <Plus />
        <span className="flex-1">Add Memory Window</span>
        <span className="ml-auto text-xs text-muted-foreground">{getKeybinding("panel.addMemory")}</span>
      </DropdownMenuItem>
    ),
  }));

  return (
    <div className="mb-2 flex items-center justify-between">
      <div className="flex items-center gap-4">
        {/* The Back button moved to the app header (brand + nav). The name
            stays: this bar anchors the top-left of the session view, and an
            empty corner reads as a bug. It is smaller than the old page-title
            h1 because the header's pill already carries the name globally.
            The status badge stays too — its data-session-status attribute is
            the e2e suite's paused signal (e2e/helpers/wait-helpers.ts) and
            must resolve to exactly one node. */}
        <div className="flex items-center gap-3">
          <h1 className="text-sm font-semibold truncate max-w-[28ch]">
            {sessionDisplayName(session)}
          </h1>
          {getStatusBadge(session.status)}
          {session.linux_guest && session.status === "Provisioning" && (
            <span role="status" className="text-sm text-muted-foreground">
              Starting {session.linux_guest.kind === "docker" ? "Docker" : "WSL"} debugger in {guestLabel(session.linux_guest)}…
            </span>
          )}
          <ArchBadge session={session} />
          <ExceptionBadge event={session.current_event} />
          <DiagnosticsBadges />
          {symbolLoadingCount > 0 && (
            <Badge variant="outline" size="xs" title="Symbol downloads in progress">
              <Loader2 className="h-3 w-3 mr-1 animate-spin" />
              Downloading symbols ({symbolLoadingCount})
            </Badge>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2">
        {/* The command-palette hint lives in the app header now — one per
            screen, not one per bar. */}
        {canStart && (
          <Button
            onClick={handleStart}
            size="sm"
            variant="outline"
            title={`Start (${getKeybinding("debug.go")})`}
          >
            <Play className="h-4 w-4 mr-2" />
            Start
          </Button>
        )}
        {!canStart && !isOpen && (
          <Button
            onClick={handlePause}
            disabled={!canPause || busyAction !== null}
            size="sm"
            variant="outline"
            title={`Pause (${getKeybinding("debug.go")})`}
            aria-label="Pause"
          >
            <Pause className="h-4 w-4" />
          </Button>
        )}
        {/* Step buttons group with tighter spacing. Every transport control is
            outlined and equally weighted — Go, the three steps, and Stop are all
            first-class actions, so none of them gets promoted over the others. */}
        {!canStart && !isOpen && (
          <div className="inline-flex items-center gap-1">
            <div className="inline-flex">
              <Button
                onClick={handleGo}
                disabled={!canStep || busyAction !== null}
                size="sm"
                variant="outline"
                title={`Go (${getKeybinding("debug.go")})`}
                aria-label="Go"
                className="rounded-r-none"
              >
                <Play className="h-4 w-4" />
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    disabled={!canStep || busyAction !== null}
                    size="sm"
                    variant="outline"
                    className="rounded-l-none border-l border-l-border px-1"
                    aria-label="Go options"
                  >
                    <ChevronDown className="h-3 w-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem onSelect={handleGo}>
                    <span className="flex-1">Go (Handle Exception)</span>
                    <DropdownMenuShortcut>{getKeybinding("debug.go")}</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={handleGoPassException}
                    disabled={!canPassException}
                  >
                    <span className="flex-1">Go (Pass Exception)</span>
                    <DropdownMenuShortcut>{getKeybinding("debug.goPassException")}</DropdownMenuShortcut>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {/* The three share a dot motif and differ only in how the arrow meets
                it — over, into, out of — which is the same language VS Code and
                friends use. The previous three corner arrows were near-identical
                at 16px and said nothing about what each one does. */}
            <Button
              onClick={handleStepOver}
              disabled={!canStep || busyAction !== null}
              size="sm"
              variant="outline"
              title={`Step Over (${getKeybinding("debug.stepOver")})`}
              aria-label="Step Over"
            >
              <RedoDot className="h-4 w-4" />
            </Button>
            <Button
              onClick={handleStepIn}
              disabled={!canStep || busyAction !== null}
              size="sm"
              variant="outline"
              title={`Step In (${getKeybinding("debug.stepIn")})`}
              aria-label="Step In"
            >
              <ArrowDownToDot className="h-4 w-4" />
            </Button>
            <Button
              onClick={handleStepOut}
              disabled={!canStep || busyAction !== null}
              size="sm"
              variant="outline"
              title={`Step Out (${getKeybinding("debug.stepOut")})`}
              aria-label="Step Out"
            >
              <ArrowUpFromDot className="h-4 w-4" />
            </Button>
          </div>
        )}

        {!canStart && isOpen && (
          <Button
            onClick={handleAttach}
            disabled={busyAction !== null}
            size="sm"
            variant="outline"
            title="Attach the debugger to this process to enable breakpoints and stepping"
          >
            <Unplug className="h-4 w-4 mr-2" />
            {busyAction === "attach" ? "Attaching..." : "Attach"}
          </Button>
        )}

        {/* Stop with Detach folded into a split dropdown, mirroring the Go
            (Handle/Pass Exception) split button. */}
        {!canStart && (
          <div className="inline-flex">
            {/* Neutral, not destructive: stopping is routine and recoverable (Restart
                is one item down this very menu), and red is reserved for error and
                changed-since-last-step. The filled square carries the meaning. */}
            <Button
              onClick={handleStop}
              disabled={!canStop || busyAction === "stop"}
              size="sm"
              variant="outline"
              className={isOpen ? undefined : "rounded-r-none"}
              title={`Stop Session (${getKeybinding("debug.stop")})`}
              aria-label="Stop"
            >
              <Square className="h-4 w-4" />
            </Button>
            {!isOpen && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    disabled={busyAction !== null || (!canStop && !canDetach && !canDump)}
                    size="sm"
                    variant="outline"
                    className="rounded-l-none border-l border-l-border px-1"
                    aria-label="Stop options"
                  >
                    <ChevronDown className="h-3 w-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    onSelect={handleRestart}
                    disabled={!canStop}
                    title="Stop the session and start a fresh run"
                  >
                    <RotateCcw className="h-4 w-4" />
                    <span className="flex-1">Restart Session</span>
                    <DropdownMenuShortcut>{getKeybinding("debug.restart")}</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={handleDetach}
                    disabled={!canDetach}
                    title="Detach from the target and leave it running (available while paused)"
                  >
                    <Unplug className="h-4 w-4" />
                    <span className="flex-1">Detach (leave running)</span>
                    <DropdownMenuShortcut>{getKeybinding("debug.detach")}</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  {platform.features.minidump && (<>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onSelect={() => handleCreateDump(true)}
                    disabled={!canDump}
                    title={dumpLabels.fullTitle}
                  >
                    <HardDriveDownload className="h-4 w-4" />
                    <span className="flex-1">{dumpLabels.full}</span>
                    <DropdownMenuShortcut>{getKeybinding("debug.dumpFull")}</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => handleCreateDump(false)}
                    disabled={!canDump}
                    title={dumpLabels.miniTitle}
                  >
                    <FileDown className="h-4 w-4" />
                    <span className="flex-1">{dumpLabels.mini}</span>
                    <DropdownMenuShortcut>{getKeybinding("debug.dumpMini")}</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  </>)}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )}

        {/* Separator before the Windows menu */}
        <div className="w-px h-6 bg-border mx-1" />

        <DockWindowsMenu
          dockingRef={dockingRef}
          groups={windowGroups}
          onToggleTab={toggleTab}
          onResetLayout={resetLayout}
        />
      </div>
    </div>
  );
};
