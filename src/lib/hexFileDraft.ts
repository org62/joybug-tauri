export type SaveChoice = "save" | "discard" | "cancel";
export interface SavePrompt {
  path: string;
  answer(choice: SaveChoice): void;
}

/** A workspace may have several images waiting on a close decision. */
export class SavePrompts {
  current: SavePrompt | null = null;
  private pending = new Set<SavePrompt>();

  constructor(private readonly notify: () => void) {}

  ask(path: string): Promise<SaveChoice> {
    return new Promise((resolve) => {
      const prompt: SavePrompt = {
        path,
        answer: (choice) => {
          if (!this.pending.delete(prompt)) return;
          this.current = this.pending.values().next().value ?? null;
          this.notify();
          resolve(choice);
        },
      };
      this.pending.add(prompt);
      this.current ??= prompt;
      this.notify();
    });
  }
}

/** Object identity distinguishes a byte restaged during an in-flight write. */
export type HexDraftByte = Readonly<{ value: number }>;

export interface HexFileDraft {
  /** Stable, immutable snapshot until the next edit. Offsets are absolute. */
  getSnapshot(): ReadonlyMap<bigint, HexDraftByte>;
  /** Changes on backend writes, including a partially applied draft. */
  getWriteRevision(): number;
  isWriting(): boolean;
  subscribe(listener: () => void): () => void;
  /** A null entry restores the original byte instead of writing it back. */
  stage(edits: ReadonlyMap<bigint, number | null>): void;
  discard(): void;
  apply(): Promise<void>;
}

const MAX_WRITE = 64 * 1024;

/** Emit only staged bytes, one bounded IPC payload at a time. */
export function* hexWriteRanges(edits: ReadonlyMap<bigint, HexDraftByte>) {
  const offsets = [...edits.keys()].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  for (let i = 0; i < offsets.length;) {
    const offset = offsets[i];
    const data = [edits.get(offset)!.value];
    i++;
    while (i < offsets.length && data.length < MAX_WRITE && offsets[i] === offsets[i - 1] + 1n) {
      data.push(edits.get(offsets[i++])!.value);
    }
    yield { offset, data };
  }
}

function* writtenOffsets(before: ReadonlyMap<bigint, HexDraftByte>, end: bigint) {
  for (const offset of before.keys()) if (offset < end) yield offset;
}

/** The document controls editability and serializes Apply with its own operations. */
export class SparseHexDraft implements HexFileDraft {
  private bytes = new Map<bigint, HexDraftByte>();
  private listeners = new Set<() => void>();
  private revision = 0;

  constructor(private readonly owner: {
    canEdit(): boolean;
    isWriting(): boolean;
    notify?(): void;
    apply(): Promise<void>;
  }) {}

  get dirty() { return this.bytes.size !== 0; }
  getSnapshot = (): ReadonlyMap<bigint, HexDraftByte> => this.bytes;
  getWriteRevision = () => this.revision;
  isWriting = () => this.owner.isWriting();
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  notify() {
    this.listeners.forEach((listener) => listener());
  }

  private update(next: Map<bigint, HexDraftByte>, wrote = false) {
    const dirty = this.dirty;
    this.bytes = next;
    if (wrote) this.revision++;
    this.notify();
    if (wrote || dirty !== this.dirty) this.owner.notify?.();
  }

  stage(edits: ReadonlyMap<bigint, number | null>) {
    if (!this.owner.canEdit() || !edits.size) return;
    const next = new Map(this.bytes);
    for (const [offset, value] of edits) {
      if (value === null) next.delete(offset);
      else next.set(offset, { value });
    }
    this.update(next);
  }

  discard() {
    if (this.dirty && this.owner.canEdit() && !this.isWriting()) this.update(new Map());
  }

  async apply() {
    if (!this.owner.canEdit()) throw new Error("File is not available for editing");
    await this.owner.apply();
  }

  /** An intervening edit wins, even when it staged the same value again. */
  acknowledge(before: ReadonlyMap<bigint, HexDraftByte>, offsets: Iterable<bigint>) {
    let next = this.bytes;
    for (const offset of offsets) {
      const old = before.get(offset);
      if (old && next.get(offset) === old) {
        if (next === this.bytes) next = new Map(next);
        next.delete(offset);
      }
    }
    this.update(next, true);
  }

  async writeRanges(write: (offset: bigint, data: number[]) => Promise<void>, options?: { partialWriteOnError: boolean }) {
    const before = this.bytes;
    if (!before.size) return;
    let end = 0n;
    try {
      for (const { offset, data } of hexWriteRanges(before)) {
        await write(offset, data);
        end = offset + BigInt(data.length);
      }
    } catch (err) {
      // Only the completed prefix is clean. Even the first failed in-place
      // write may have changed bytes that Discard needs to reload.
      if (end) this.acknowledge(before, writtenOffsets(before, end));
      else if (options?.partialWriteOnError) this.update(this.bytes, true);
      throw err;
    }
    if (before === this.bytes) this.update(new Map(), true);
    else this.acknowledge(before, before.keys());
  }
}
