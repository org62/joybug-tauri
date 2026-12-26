// Navigation store for cross-component navigation in docked tabs.
//
// Problem: when navigating to a docked tab (e.g., "go to disassembly at address X"),
// the target component may remount during tab activation. DOM events and callbacks
// are unreliable across remounts — the old component's listener can consume the
// pending address before the new component mounts.
//
// Solution: a module-level store + useSyncExternalStore. When request() is called,
// React batches the store notification with the tab layout change. The correct
// (possibly remounted) component's effect consumes the pending address.

type Listener = () => void;

/** Passive listing position, owned by one process or opened image. Unlike a
 * navigation request this is a snapshot: mounting a dock tab does not consume it. */
export class DisassemblyGraphTarget {
  private listeners = new Set<Listener>();
  private snapshot: { address: bigint | null; sequence: number; origin: "follow" | "listing" | "reveal"; alignToTop?: boolean };

  constructor(address: bigint | null = null) {
    this.snapshot = { address, sequence: 0, origin: "follow" };
  }

  private publish(address: bigint, origin: "follow" | "listing" | "reveal", alignToTop = false) {
    // Repeated selections and Go to PC are fresh reveals after a local pan.
    this.snapshot = { address, sequence: this.snapshot.sequence + 1, origin, alignToTop };
    this.listeners.forEach(listener => listener());
  }

  select = (address: bigint) => this.publish(address, "listing");
  selectFromGraph = (hex: string) => this.revealInListing(BigInt(hex));
  revealInListing = (address: bigint, alignToTop = false) => this.publish(address, "reveal", alignToTop);
  followPc = (address: bigint) => this.publish(address, "follow");

  /** A graph pick or history replay survives the dock remount that reveals it. */
  getListingReveal = () => this.snapshot.origin === "reveal" ? this.snapshot : null;

  subscribe = (listener: Listener) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => this.snapshot;
}

export class NavigationChannel<T = string> {
  private _pending: T | null = null;
  private _version = 0;
  private _listeners = new Set<Listener>();

  /** Set a pending navigation target and notify subscribers. */
  request(payload: T) {
    this._pending = payload;
    this._version++;
    this._listeners.forEach(l => l());
  }

  /** Consume the pending navigation target (returns null if already consumed). */
  consume(): T | null {
    const payload = this._pending;
    this._pending = null;
    return payload;
  }

  /** Consume only if the pending payload matches. Lets many subscribers share one
   *  channel — without the guard the first one to run would eat every payload. */
  consumeIf(match: (payload: T) => boolean): T | null {
    if (this._pending === null || !match(this._pending)) return null;
    return this.consume();
  }

  /** For useSyncExternalStore — subscribe to store changes. */
  subscribe = (onStoreChange: Listener): (() => void) => {
    this._listeners.add(onStoreChange);
    return () => this._listeners.delete(onStoreChange);
  };

  /** For useSyncExternalStore — returns a version that increments on each request. */
  getSnapshot = (): number => this._version;
}

/** Capture the active row before the tab switch, but commit it to history
 * only if the expression successfully resolves in the receiving view. */
export interface DisassemblyNavRequest {
  address: string;
  departedAddress?: bigint;
}

/** Select the target byte or a whole field in Memory/Hex. */
export interface MemoryNavRequest {
  address: string;
  selectLength: number;
}

// "Go to memory region" → the Memory Regions tab scrolls to and highlights the
// region containing this address (hex string).
export const memoryRegionsNavigation = new NavigationChannel<string>();
/** An address has meaning only within the process or static image that issued it. */
type ScopedAddress = { scope: string; address: string };
// Passive row selection may outlive a dock tab. Both consumers must claim
// only their own target's last request, even across a same-session restart.
export const sourceNavigation = new NavigationChannel<ScopedAddress>();
export const pseudocodeNavigation = new NavigationChannel<ScopedAddress>();
// "Go to X" → focus the primary input of tab X. Payload is the dock tab id
// (including dynamic ones like "memory-2"), so every subscribed view shares this
// one channel and claims the payload via consumeIf. See hooks/usePanelFocus.
export const panelFocus = new NavigationChannel<string>();
// Modules list "PE Viewer" click → the PE viewer tab selects that module
// (payload is the module base address). A channel rather than a DOM event so a
// freshly-opened tab consumes it on mount instead of racing its listener.
export const peviewerModuleNavigation = new NavigationChannel<string>();

/** Open the Types tab with a named type overlaid on an address (e.g. a thread's
 *  TEB → `{ typeName: "_TEB", address }`). The channel's version bump re-fires the
 *  load even when the same type+address is requested twice. */
export interface TypeNavRequest {
  typeName: string;
  address: string;
}
export const typesNavigation = new NavigationChannel<TypeNavRequest>();
