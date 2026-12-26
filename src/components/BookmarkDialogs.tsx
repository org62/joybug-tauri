import { useId, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { expressionSyntaxError } from '@/lib/addressExpression';
import { formatTauriError } from '@/lib/sessionHelpers';
import { toastSuccess } from '@/lib/logger';

export type BookmarkAction = { kind: 'expression'; id?: string; source?: string } | { kind: 'Import' | 'Export' };

interface DialogProps {
  sessionId: string;
  action: BookmarkAction;
  onClose: () => void;
}

export function BookmarkDialog({ sessionId, action, onClose }: DialogProps) {
  const id = useId();
  const [input, setInput] = useState(action.kind === 'expression' ? action.source ?? '' : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const expression = action.kind === 'expression';
  const exporting = action.kind === 'Export';
  const text = input.trim();
  const syntax = expression && text ? expressionSyntaxError(text) : null;

  function change(value: string) {
    setInput(value);
    setError(null);
    setConfirmOverwrite(false);
  }

  async function browse() {
    const filters = [{ name: 'Joybug bookmarks', extensions: ['json'] }];
    setBusy(true);
    try {
      const file = exporting ? await save({ filters, defaultPath: text || 'bookmarks.json' })
        : await open({ filters, multiple: false, directory: false });
      if (typeof file === 'string') change(file);
    } catch (err) {
      setError(formatTauriError(err));
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (busy || !text || syntax) return;
    setBusy(true);
    setError(null);
    try {
      if (action.kind === 'expression') {
        await invoke('save_bookmark_expression', { sessionId, id: action.id ?? null, expression: text });
      } else if (exporting) {
        const { exported } = await invoke<{ exported: number }>('export_bookmarks', { sessionId, path: text, overwrite: confirmOverwrite });
        toastSuccess(`Exported ${exported}`);
      } else {
        const { imported, skipped } = await invoke<{ imported: number; skipped: number }>('import_bookmarks', { sessionId, path: text });
        toastSuccess(`Imported ${imported}, skipped ${skipped}`);
      }
      onClose();
    } catch (err) {
      const message = formatTauriError(err);
      if (exporting && message === 'File already exists') setConfirmOverwrite(true);
      else setError(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{expression ? (action.id ? 'Edit Expression' : 'Add Expression') : `${action.kind} Bookmarks`}</DialogTitle>
          <DialogDescription>
            {expression ? <>Watch an object with <code>Shape* hello_c!g_shape</code> or a field with{' '}
              <code>(Shape* 0x1234)-&gt;origin.y</code>. Use <code>&amp;</code> for a field’s storage address.</>
              : 'Export saves all bookmarks for this target. Import keeps existing IDs and adds new rows with freezes off. Custom types are not included.'}
          </DialogDescription>
        </DialogHeader>
        <form className="min-w-0 space-y-3" onSubmit={event => { event.preventDefault(); void submit(); }}>
          <Label htmlFor={id}>{expression ? 'Expression' : 'File path'}</Label>
          <div className="flex gap-2">
            <Input id={id} className="min-w-0 flex-1 font-mono" value={input} disabled={busy}
              onChange={event => change(event.target.value)} />
            {!expression && <Button variant="outline" type="button" disabled={busy} onClick={browse}>Browse…</Button>}
          </div>
          {confirmOverwrite && <p className="text-sm">This file already exists. Replace it with the current bookmarks?</p>}
          {(syntax || error) && <p role="alert" className="break-all text-sm text-destructive">{syntax || error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button type="submit" variant={confirmOverwrite ? 'destructive' : 'default'} disabled={busy || !text || !!syntax}>
              {expression ? 'Save' : confirmOverwrite ? 'Overwrite' : action.kind}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
