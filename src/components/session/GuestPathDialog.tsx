import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** A path for the server, never a desktop file dialog or a host-resolved path. */
export function GuestPathDialog({ title, description, action, onSubmit, onClose }: {
  title: string; description: string; action: string;
  onSubmit: (path: string) => void; onClose: () => void;
}) {
  const [path, setPath] = useState("");
  const id = useId();
  const valid = path.startsWith("/") && !path.includes("\0");
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent>
      <DialogHeader><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></DialogHeader>
      <form onSubmit={event => { event.preventDefault(); if (valid) onSubmit(path); }} className="space-y-3">
        <Label htmlFor={id}>Absolute path in guest</Label>
        <Input id={id} autoFocus value={path} onChange={event => setPath(event.target.value)} placeholder="/path/in/guest" />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={!valid}>{action}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
