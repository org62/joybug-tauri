import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { guestIdentity, guestLabel, type LinuxGuest } from "@/lib/linuxGuest";
import { formatTauriError } from "@/lib/sessionHelpers";

type Provider = LinuxGuest["kind"];
type ProbeResult = { choices: LinuxGuest[] } | { error: string };

/** No discovery while the dialog is closed or another launch mode is selected. */
export function useGuestTargets(provider: Provider | null) {
  const [revision, setRevision] = useState(0);
  const [reply, setReply] = useState<{ provider: Provider; revision: number; result: ProbeResult } | null>(null);
  useEffect(() => {
    setReply(null);
    if (!provider) return;
    let current = true;
    const publish = (result: ProbeResult) => {
      if (current) setReply({ provider, revision, result });
    };
    invoke<LinuxGuest[]>("list_linux_guests", { provider }).then(
      (choices) => publish({ choices }),
      (error) => publish({ error: formatTauriError(error) }),
    );
    return () => { current = false; };
  }, [provider, revision]);

  const result = reply && reply.provider === provider && reply.revision === revision ? reply.result : null;
  return { result, refresh: () => setRevision((n) => n + 1) };
}

export function LinuxGuestSelector({ provider, value, onChange, result, refresh }: {
  provider: Provider;
  value: LinuxGuest | null;
  onChange: (guest: LinuxGuest) => void;
  result: ProbeResult | null;
  refresh?: () => void;
}) {
  const label = provider === "docker" ? "Docker container" : "WSL distribution";
  const choices = result && "choices" in result ? result.choices : [];
  const key = value ? guestIdentity(value) : "";
  const listed = choices.some((g) => guestIdentity(g) === key);
  return (
    <div className="space-y-2">
      <Label htmlFor="linuxGuestTarget">{label}</Label>
      <div className="flex items-center gap-2">
        <Select value={key} disabled={!choices.length} onValueChange={(k) => {
          const choice = choices.find((g) => guestIdentity(g) === k);
          if (choice) onChange(choice);
        }}>
          <SelectTrigger id="linuxGuestTarget" aria-label={label} className="min-w-0 flex-1"
            data-container-id={value?.kind === "docker" ? value.container_id : undefined}
            data-distribution={value?.kind === "wsl" ? value.distribution : undefined}>
            <SelectValue placeholder={`Choose a ${label}`} />
          </SelectTrigger>
          <SelectContent>
            {value && !listed && <SelectItem value={key} disabled>{guestLabel(value)}{result ? " — unavailable" : ""}</SelectItem>}
            {choices.map((guest) => (
              <SelectItem key={guestIdentity(guest)} value={guestIdentity(guest)}
                data-container-id={guest.kind === "docker" ? guest.container_id : undefined}
                data-distribution={guest.kind === "wsl" ? guest.distribution : undefined}>
                {guestLabel(guest)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button type="button" variant="outline" size="icon" aria-label={`Refresh ${label} list`}
          title={`Refresh ${label} list`} disabled={!result || !refresh} onClick={refresh}>
          <RefreshCw className={!result ? "size-4 animate-spin" : "size-4"} />
        </Button>
      </div>
      <p role="status" className="break-words text-xs text-muted-foreground">
        {!result ? `Looking for ${provider === "docker" ? "running containers" : "installed WSL 2 distributions"}…`
          : "error" in result ? result.error
          : !choices.length ? (provider === "docker" ? "No running Linux containers in the current Docker context." : "No WSL 2 distributions are installed.")
          : value && !listed ? "This target is unavailable. Choose a replacement or keep the saved target."
          : "Launches an installed Linux command as the guest’s configured user."}
      </p>
    </div>
  );
}
