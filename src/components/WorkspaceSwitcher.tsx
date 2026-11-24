import { useId, useSyncExternalStore } from "react";
import { useMatch, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { isProcessAvailable, moduleBasename, sessionDisplayName } from "@/lib/sessionHelpers";
import { archLabel } from "@/lib/peDecode";
import { imageWorkspace, type ImageDocument } from "@/lib/peWorkspace";
import { useSessionRoster, type SessionSummary } from "@/hooks/useSessionRoster";
import { useDisplayStatus } from "@/hooks/useDisplayStatus";
import type { SessionStatus } from "@/contexts/SessionContext";

// `data-session-status` belongs to the session view's badge. The title bar
// uses `data-active-session-status` so a session page has only one such badge.

/** Status word plus the dot color, from the semantic palette in App.css. */
function statusPresentation(status: SessionStatus): { label: string; dot: string } {
  if (typeof status !== "string") return { label: "Error", dot: "bg-destructive" };
  switch (status) {
    // amber — the palette's literal "execution state: paused"
    case "Paused":
      return { label: "Paused", dot: "bg-syn-state" };
    case "Running":
      return { label: "Running", dot: "bg-syn-flow animate-pulse" };
    case "Provisioning":
      return { label: "Provisioning…", dot: "bg-syn-state animate-pulse" };
    case "Open":
      return { label: "Open", dot: "bg-muted-foreground" };
    default:
      return { label: status, dot: "bg-muted-foreground" };
  }
}

function StatusDot({ status, className }: { status: SessionStatus; className?: string }) {
  return (
    <span
      className={cn("size-2 rounded-full shrink-0", statusPresentation(status).dot, className)}
      aria-hidden
    />
  );
}

/** The pill body. Its own component so the debounce hook keys off one session. */
function SessionPill({ session }: { session: SessionSummary }) {
  // Same anti-flicker rule as the session view: a burst of steps must not
  // strobe the header between Paused and Running.
  const displayStatus = useDisplayStatus(session.status);
  const { label } = statusPresentation(displayStatus);

  return (
    <>
      <StatusDot status={displayStatus} />
      <span className="truncate max-w-[16ch] font-medium">{sessionDisplayName(session)}</span>
      <span className="text-muted-foreground">·</span>
      <span className="text-muted-foreground">{label}</span>
    </>
  );
}

function FilePill({ document, descriptionId }: { document: ImageDocument; descriptionId: string }) {
  const { path, dirty, summary: { info, format } } = document;
  const { FileHeader, OptionalHeader } = info.nt_headers;
  return (
    <>
      <span className="sr-only" id={descriptionId}>Active file: {path}{dirty ? " (modified)" : ""}</span>
      <span className="min-w-0 truncate font-mono">{moduleBasename(path)}</span>
      {dirty && <span className="shrink-0 text-syn-state" aria-hidden>●</span>}
      <span data-testid="pe-arch-badge" className="shrink-0 rounded border px-1 text-muted-foreground">
        {archLabel(FileHeader.Machine, OptionalHeader.Magic, format)}
      </span>
    </>
  );
}

export function WorkspaceSwitcher() {
  const navigate = useNavigate();
  const onImageRoute = Boolean(useMatch("/pe"));
  const sessionId = useMatch("/session/:sessionId")?.params.sessionId;
  const roster = useSessionRoster();
  const descriptionId = useId();
  useSyncExternalStore(imageWorkspace.subscribe, imageWorkspace.getSnapshot);

  // Stopped sessions are history, not workspace entries.
  const live = roster.filter((session) => isProcessAvailable(session.status));
  const { active, documents } = imageWorkspace;
  const image = active ?? documents[0];
  const primarySession = onImageRoute && image
    ? undefined
    : live.find((session) => session.id === sessionId) ?? live[0];
  const primaryFile = primarySession ? undefined : image;
  if (!primarySession && !primaryFile) return null;

  const extraCount = live.length + documents.length - 1;
  const selectFile = (document: ImageDocument) => {
    imageWorkspace.select(document);
    if (!onImageRoute) navigate("/pe");
  };
  const trigger = (
    <Button
      variant="ghost"
      size="xs"
      className="min-w-0 max-w-[15rem] shrink gap-1.5 border border-border bg-muted/40 hover:text-accent-foreground"
      data-active-session={primarySession?.id}
      data-active-session-status={primarySession && (typeof primarySession.status === "string" ? primarySession.status : "Error")}
      data-active-file={primaryFile?.path}
      aria-label={extraCount > 0 ? "Switch session or file"
        : primaryFile ? `Go to file: ${moduleBasename(primaryFile.path)}` : undefined}
      aria-describedby={primaryFile ? descriptionId : undefined}
      title={primaryFile?.path ?? (primarySession && `${sessionDisplayName(primarySession)} — go to session`)}
      onClick={extraCount === 0 ? () => {
        if (primarySession) navigate(`/session/${primarySession.id}`);
        else if (primaryFile) selectFile(primaryFile);
      } : undefined}
    >
      {primarySession && <SessionPill key={primarySession.id} session={primarySession} />}
      {primaryFile && <FilePill document={primaryFile} descriptionId={descriptionId} />}
      {extraCount > 0 && (
        <>
          <span className="shrink-0 text-muted-foreground">+{extraCount}</span>
          <ChevronDown className="size-3 text-muted-foreground" aria-hidden />
        </>
      )}
    </Button>
  );
  if (extraCount === 0) return trigger;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-56 max-w-[calc(100vw-1rem)]">
        {live.length > 0 && (
          <>
            <DropdownMenuLabel>Active sessions</DropdownMenuLabel>
            {live.map((session) => (
              <DropdownMenuItem key={session.id} onSelect={() => navigate(`/session/${session.id}`)} className="gap-2">
                <StatusDot status={session.status} />
                <span className="flex-1 truncate">{sessionDisplayName(session)}</span>
                <span className="text-xs text-muted-foreground">{statusPresentation(session.status).label}</span>
              </DropdownMenuItem>
            ))}
          </>
        )}
        {live.length > 0 && documents.length > 0 && <DropdownMenuSeparator />}
        {documents.length > 0 && (
          <>
            <DropdownMenuLabel>Open files</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={primaryFile?.scope}>
              {documents.map((doc) => (
                <DropdownMenuRadioItem
                  key={doc.scope}
                  value={doc.scope}
                  onSelect={() => selectFile(doc)}
                  aria-label={doc.path}
                  aria-describedby={doc.dirty ? `${descriptionId}-${doc.scope}` : undefined}
                  title={doc.path}
                >
                  <span className="min-w-0 break-all font-mono">{doc.path}</span>
                  {doc.dirty && <span id={`${descriptionId}-${doc.scope}`} className="ml-auto shrink-0 text-xs text-syn-state">Modified</span>}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
