/** Persisted selector. Docker's name is a display hint, never a lookup key. */
export type LinuxGuest =
  | { kind: 'docker'; context: string; container_id: string; container_name: string }
  | { kind: 'wsl'; distribution: string };

export function guestIdentity(guest: LinuxGuest): string {
  return JSON.stringify(guest.kind === 'docker'
    ? [guest.kind, guest.context, guest.container_id]
    : [guest.kind, guest.distribution]);
}

export function guestLabel(guest: LinuxGuest): string {
  return guest.kind === 'docker'
    ? `${guest.container_name ? `${guest.container_name} · ` : ''}${guest.container_id.slice(0, 12)} (${guest.context})`
    : guest.distribution;
}
