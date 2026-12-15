import { useId, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ImageTerms } from "@/lib/imageTerms";
import { formatTauriError, moduleBasename } from "@/lib/sessionHelpers";

export async function browseDebugFile(terms: ImageTerms): Promise<string | null> {
  const path = await open({
    multiple: false, directory: false,
    filters: [terms.debugFileFilter, { name: "All Files", extensions: ["*"] }],
  });
  return typeof path === "string" ? path : null;
}

interface LoadSymbolsDialogProps {
  terms: ImageTerms;
  moduleName: string;
  allowForce?: boolean;
  busy?: boolean;
  /** Resolve on success, return the mismatch details for confirmation, or reject on failure. */
  onLoad: (path: string, force: boolean) => Promise<void | string>;
  onError?: (error: unknown) => void;
  onClose: () => void;
  returnFocus?: () => void;
}

export function LoadSymbolsDialog({ terms, moduleName, allowForce, busy, onLoad, onError, onClose, returnFocus }: LoadSymbolsDialogProps) {
  const id = useId();
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const pending = busy || loading;
  const hasPath = !!path.trim();

  const load = async (force: boolean) => {
    if (!hasPath || pending) return;
    setError(null);
    setLoading(true);
    try {
      const mismatch = await onLoad(path, force);
      if (mismatch) setConfirmation(mismatch);
      else onClose();
    } catch (err) {
      setConfirmation(null);
      setError(formatTauriError(err));
      onError?.(err);
    } finally {
      setLoading(false);
    }
  };

  const browse = async () => {
    try {
      const file = await browseDebugFile(terms);
      if (file !== null) {
        setPath(file);
        setError(null);
      }
    } catch (err) {
      setError(formatTauriError(err));
      onError?.(err);
    }
  };

  return (
    <Dialog open onOpenChange={open => { if (!open && !pending) onClose(); }}>
      <DialogContent onCloseAutoFocus={event => {
        if (returnFocus) { event.preventDefault(); returnFocus(); }
      }}>
        <DialogHeader>
          <DialogTitle>{confirmation ? `Force load ${terms.debugFile}?` : `Load ${terms.debugFile} from file`}</DialogTitle>
          <DialogDescription className="break-all">Load symbols for {moduleBasename(moduleName)}.</DialogDescription>
        </DialogHeader>
        {confirmation ? (
          <>
            <p className="break-all whitespace-pre-wrap text-sm font-mono">{path}</p>
            <p className="break-words text-sm">{confirmation}</p>
            <p className="text-sm text-destructive">Symbols may point to incorrect addresses. Joybug remembers this override for the target until you unload symbols.</p>
            <DialogFooter>
              <Button variant="outline" disabled={pending} onClick={() => setConfirmation(null)}>Back</Button>
              <Button variant="destructive" disabled={pending} onClick={() => void load(true)}>Load anyway</Button>
            </DialogFooter>
          </>
        ) : (
          <form className="space-y-3" onSubmit={event => { event.preventDefault(); void load(false); }}>
            <Label htmlFor={id}>{terms.debugFile} path</Label>
            <div className="flex gap-2">
              <Input id={id} className="min-w-0 flex-1 font-mono" value={path} disabled={pending}
                onChange={event => { setPath(event.target.value); setError(null); }} />
              <Button variant="outline" type="button" disabled={pending} onClick={browse}>Browse…</Button>
            </div>
            {error && <p className="break-words text-sm text-destructive" role="alert">{error}</p>}
            <DialogFooter>
              <Button variant="outline" type="button" disabled={pending} onClick={onClose}>Cancel</Button>
              {allowForce && <Button variant="outline" type="button" disabled={pending || !hasPath}
                onClick={() => setConfirmation(terms.format === "PE" ? "Skip the module’s GUID and age check?" : "Skip the module’s build ID check?")}>Force load…</Button>}
              <Button type="submit" disabled={pending || !hasPath}>Load</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
