import { useId, useRef, useState, type RefObject } from "react";
import { ChevronDown, Download } from "lucide-react";
import { browsePdbPath } from "@/components/pe/OpenPeDialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toastError } from "@/lib/logger";
import { archLabel } from "@/lib/peDecode";
import { imageWorkspace, type ImageDocument } from "@/lib/peWorkspace";
import { formatTauriError, moduleBasename } from "@/lib/sessionHelpers";

export function OpenFilesMenu({ active, documents, windows, triggerRef, focusOpen }: {
  active: ImageDocument;
  documents: readonly ImageDocument[];
  windows: boolean;
  triggerRef: RefObject<HTMLButtonElement>;
  focusOpen: () => void;
}) {
  const id = useId();
  const { info, format } = active.summary;
  const [menuDocument, setMenuDocument] = useState<ImageDocument | null>(null);
  const target = menuDocument ?? active;
  const targetOpen = documents.includes(target);
  return (
    <DropdownMenu onOpenChange={(open) => setMenuDocument(open ? active : null)}>
      <DropdownMenuTrigger asChild>
        <Button
          ref={triggerRef}
          variant="outline"
          size="xs"
          className="min-w-0 max-w-[15rem] shrink border-border bg-muted/40 gap-1.5"
          aria-label="Open files"
          aria-describedby={id}
          title={active.path}
        >
          <span className="sr-only" id={id}>Active file: {active.path}{active.dirty ? " (modified)" : ""}</span>
          <span className="truncate font-mono">{moduleBasename(active.path)}</span>
          {active.dirty && <span className="shrink-0 text-syn-state" aria-hidden>●</span>}
          <span data-testid="pe-arch-badge" className="shrink-0 rounded border px-1 text-muted-foreground">
            {archLabel(info.nt_headers.FileHeader.Machine, info.nt_headers.OptionalHeader.Magic, format)}
          </span>
          {documents.length > 1 && <span className="shrink-0 text-muted-foreground">+{documents.length - 1}</span>}
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-56 max-w-[calc(100vw-1rem)]">
        <DropdownMenuRadioGroup value={active.scope}>
          {documents.map((doc) => (
            <DropdownMenuRadioItem
              key={doc.scope}
              value={doc.scope}
              onSelect={() => imageWorkspace.select(doc)}
              aria-label={doc.path}
              aria-describedby={doc.dirty ? `${id}-${doc.scope}` : undefined}
              title={doc.path}
            >
              <span className="min-w-0 break-all font-mono">{doc.path}</span>
              {doc.dirty && <span id={`${id}-${doc.scope}`} className="ml-auto shrink-0 text-xs text-syn-state">Modified</span>}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={!targetOpen || target.retiring || target.writing} onSelect={() => void imageWorkspace.save(target, windows, true)}>Save As…</DropdownMenuItem>
        <DropdownMenuItem disabled={!targetOpen || !target.canRetire} onSelect={() => {
          void imageWorkspace.close(target).then(() => {
            if (!imageWorkspace.active) focusOpen();
          });
        }}>Close file</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ImageSymbolsMenu({ active }: { active: ImageDocument | null }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [pdbDocument, setPdbDocument] = useState<ImageDocument | null>(null);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button ref={trigger} size="sm" variant="outline" aria-label="Symbol actions" disabled={!active?.canRetire} className="shrink-0">
            <Download /> Symbols
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuLabel>
            {active?.summary.symbols_loaded ? `${active.summary.symbol_count.toLocaleString()} symbols` : "No symbols loaded"}
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          {active?.summary.format === "pe" && (
            <DropdownMenuItem onSelect={() => setPdbDocument(active)}>Load PDB from file…</DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => {
            if (active) void imageWorkspace.loadSymbols(active).catch((err) => toastError(`Symbol load failed: ${formatTauriError(err)}`));
          }}>
            Find symbols automatically
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {pdbDocument && imageWorkspace.documents.includes(pdbDocument) && (
        <LoadPdbDialog document={pdbDocument} onClose={() => setPdbDocument(null)} returnFocus={() => trigger.current?.focus()} />
      )}
    </>
  );
}

function LoadPdbDialog({ document, onClose, returnFocus }: {
  document: ImageDocument;
  onClose: () => void;
  returnFocus: () => void;
}) {
  const id = useId();
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const busy = Boolean(document.symbolRequest);

  const load = async () => {
    const selected = path.trim();
    if (!selected || busy) return;
    setError(null);
    try {
      await imageWorkspace.loadSymbols(document, selected);
      onClose();
    } catch (err) {
      setError(formatTauriError(err));
    }
  };

  const browse = async () => {
    try {
      const selected = await browsePdbPath();
      if (selected !== null) setPath(selected);
    } catch (err) {
      setError(formatTauriError(err));
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus(); }}>
        <DialogHeader>
          <DialogTitle>Load PDB from file</DialogTitle>
          <DialogDescription className="break-all">Load symbols for {moduleBasename(document.path)}.</DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void load(); }}>
          <Label htmlFor={id}>PDB path</Label>
          <div className="flex gap-2">
            <Input id={id} className="min-w-0 flex-1 font-mono" value={path} disabled={busy} onChange={(e) => setPath(e.target.value)} />
            <Button variant="outline" type="button" disabled={busy} onClick={browse}>Browse…</Button>
          </div>
          {error && <p className="break-words text-sm text-destructive" role="alert">{error}</p>}
          <DialogFooter>
            <Button variant="outline" type="button" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy || !path.trim()}>Load</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function SaveChangesDialog({ returnFocus }: { returnFocus: () => void }) {
  const prompt = imageWorkspace.prompt;
  if (!prompt) return null;
  return (
    <Dialog open onOpenChange={(open) => { if (!open) prompt.answer("cancel"); }}>
      <DialogContent onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus(); }}>
        <DialogHeader>
          <DialogTitle>Save changes to {moduleBasename(prompt.document.path)}?</DialogTitle>
          <DialogDescription className="break-all">{prompt.document.path}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => prompt.answer("cancel")}>Cancel</Button>
          <Button variant="outline" onClick={() => prompt.answer("discard")}>Discard</Button>
          <Button onClick={() => prompt.answer("save")}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
