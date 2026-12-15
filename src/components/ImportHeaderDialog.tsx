import { useId, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import type { HeaderImportOutcome, UseTypes } from "@/hooks/useTypes";
import { toastSuccess } from "@/lib/logger";
import { formatTauriError } from "@/lib/sessionHelpers";

interface ImportHeaderDialogProps {
  ts: UseTypes;
  onImported: () => Promise<void>;
  onClose: () => void;
}

export function ImportHeaderDialog({ ts, onImported, onClose }: ImportHeaderDialogProps) {
  const id = useId();
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<Extract<HeaderImportOutcome, { status: "conflicts" }> | null>(null);

  const changePath = (next: string) => {
    setPath(next);
    setError(null);
    setPreview(null);
  };

  const browse = async () => {
    setBusy(true);
    try {
      const file = await open({ multiple: false, directory: false, filters: [{ name: "C headers", extensions: ["h"] }] });
      if (typeof file === "string") changePath(file);
    } catch (err) {
      setError(formatTauriError(err));
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    if (busy || !path.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const result = await ts.importCustomTypeHeader(path.trim(), preview?.confirmation);
      if (result.status === "conflicts") {
        if (preview) setError("The header or saved types changed. Review the updated list before replacing.");
        setPreview(result);
        return;
      }
      await onImported();
      onClose();
      toastSuccess(`Header imported: ${result.added} added, ${result.replaced} replaced`);
    } catch (err) {
      setPreview(null);
      setError(formatTauriError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Import Header</DialogTitle>
          <DialogDescription>
            Import structs, unions and enums from a standalone C11 header. Layout uses 64-bit Windows (LLP64) on every platform.
          </DialogDescription>
        </DialogHeader>
        <form className="min-w-0 space-y-3" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <Label htmlFor={id}>Header path</Label>
          <div className="flex gap-2">
            <Input id={id} className="min-w-0 flex-1 font-mono" value={path} disabled={busy}
              onChange={(e) => changePath(e.target.value)} />
            <Button variant="outline" type="button" disabled={busy} onClick={browse}>Browse…</Button>
          </div>
          {preview && (
            <div className="space-y-2 text-sm">
              <p>These custom types already exist. Replacing them affects all sessions.</p>
              <ScrollArea className="max-h-[30vh] rounded-md border">
                <ul className="break-all p-2 font-mono text-xs">
                  {preview.names.map((name) => <li key={name}>{name}</li>)}
                </ul>
              </ScrollArea>
            </div>
          )}
          {error && (
            <ScrollArea className="max-h-[20vh]">
              <p className="break-all text-sm text-destructive" role="alert">{error}</p>
            </ScrollArea>
          )}
          <DialogFooter>
            <Button variant="outline" type="button" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button variant={preview ? "destructive" : "default"} type="submit" disabled={!path.trim() || busy}>
              {preview ? "Replace and import" : "Import"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
