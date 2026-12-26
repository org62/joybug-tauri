import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { SavePrompt } from "@/lib/hexFileDraft";
import { moduleBasename } from "@/lib/sessionHelpers";

export function SaveChangesDialog({ prompt, returnFocus }: { prompt: SavePrompt | null; returnFocus?: () => void }) {
  if (!prompt) return null;
  return (
    <Dialog open onOpenChange={(open) => { if (!open) prompt.answer("cancel"); }}>
      <DialogContent onCloseAutoFocus={returnFocus && ((event) => { event.preventDefault(); returnFocus(); })}>
        <DialogHeader>
          <DialogTitle>Save changes to {moduleBasename(prompt.path)}?</DialogTitle>
          <DialogDescription className="break-all">{prompt.path}</DialogDescription>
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
