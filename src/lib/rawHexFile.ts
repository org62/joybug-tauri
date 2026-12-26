import { invoke } from "@tauri-apps/api/core";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import type { HexDataSource } from "@/hooks/useHexEditor";
import { SavePrompts, SparseHexDraft } from "@/lib/hexFileDraft";
import { toastError, toastSuccess } from "@/lib/logger";
import { NavigationChannel, type MemoryNavRequest } from "@/lib/navigationStore";
import { formatTauriError } from "@/lib/sessionHelpers";
import { imageWorkspace } from "@/lib/peWorkspace";

interface RawFile {
  id: string;
  path: string;
  length: string;
  writable: boolean;
}

const hex = (offset: bigint) => `0x${offset.toString(16)}`;

class RawDocument {
  readonly navigation = new NavigationChannel<MemoryNavRequest>();
  readonly scrollAnchor = { current: null as bigint | null };
  readonly flushEdit = { current: null as (() => void) | null };
  readonly expressionContext: { scope: string };
  readonly dataSource: HexDataSource;
  readonly draft: SparseHexDraft;

  constructor(readonly file: RawFile, owner: RawWorkspace) {
    const { id, length, writable } = file;
    this.expressionContext = { scope: `raw:${id}` };
    this.draft = new SparseHexDraft({
      canEdit: () => writable && owner.active === this && !owner.busy,
      isWriting: () => owner.busy,
      notify: owner.notify,
      apply: () => owner.exclusive(() => this.write()),
    });
    this.dataSource = {
      byteLength: BigInt(length),
      externalSave: true,
      draft: writable ? this.draft : undefined,
      readBytes: async (offset, size) => new Uint8Array(await invoke<ArrayBuffer>("raw_file_read", {
        id, offset: hex(offset), size,
      })),
    };
  }

  async write() {
    if (!this.draft.dirty) return;
    try {
      await this.draft.writeRanges((offset, data) => invoke("raw_file_write", {
        id: this.file.id, offset: hex(offset), data,
      }), { partialWriteOnError: true });
      toastSuccess("File saved");
    } catch (err) {
      throw new Error(`Failed to save file: ${formatTauriError(err)}. Some bytes may already be on disk.`);
    }
  }
}

class RawWorkspace {
  active: RawDocument | null = null;
  busy = false;
  private version = 0;
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getSnapshot = () => this.version;
  getPrompt = () => this.prompts.current;
  notify = () => {
    this.version++;
    this.listeners.forEach((listener) => listener());
  };

  private prompts = new SavePrompts(this.notify);

  /** Flush while the old document is still editable, then freeze it through
   * the chooser, dirty decision, any writes and native handle retirement. */
  async exclusive<T>(action: () => Promise<T>): Promise<T> {
    this.active?.flushEdit.current?.();
    this.busy = true;
    this.active?.draft.notify();
    this.notify();
    try {
      return await action();
    } finally {
      this.busy = false;
      this.active?.draft.notify();
      this.notify();
    }
  }

  private async release(id: string) {
    await invoke("raw_file_close", { id });
    imageWorkspace.releaseRaw(id);
  }

  async open(windows: boolean, path?: string) {
    if (this.busy) return;
    try {
      await this.exclusive(async () => {
        const selected = path ?? await openFileDialog({ multiple: false, directory: false });
        if (!selected) return;
        const file = await invoke<RawFile>("raw_file_open", { path: selected });
        try {
          await imageWorkspace.claimRaw(file.id, file.path, windows);
          const candidate = new RawDocument(file, this);
          if (await this.retire()) this.active = candidate;
        } finally {
          // A cancelled prompt or rejected save/close keeps the original document.
          if (this.active?.file.id !== file.id) await this.release(file.id);
        }
      });
    } catch (err) {
      toastError(`Failed to open file: ${formatTauriError(err)}`);
    }
  }

  async save() {
    if (this.busy || !this.active) return;
    try {
      await this.active.draft.apply();
    } catch (err) {
      toastError(formatTauriError(err));
    }
  }

  discard() {
    if (this.busy || !this.active) return;
    this.active.flushEdit.current?.();
    this.active.draft.discard();
  }

  /** Keep the lock through window shutdown so a drop can't open another file. */
  async close(closeWindow?: () => Promise<void>) {
    if (this.busy) return;
    try {
      await this.exclusive(async () => {
        if (await this.retire()) await closeWindow?.();
      });
    } catch (err) {
      toastError(`Failed to close window: ${formatTauriError(err)}`);
    }
  }

  private async retire(): Promise<boolean> {
    const current = this.active;
    if (!current) return true;
    if (current.draft.dirty) {
      const choice = await this.prompts.ask(current.file.path);
      if (choice === "cancel") return false;
      if (choice === "save") {
        try {
          await current.write();
        } catch (err) {
          toastError(formatTauriError(err));
          return false;
        }
      }
    }
    try {
      await this.release(current.file.id);
    } catch (err) {
      toastError(`Failed to close file: ${formatTauriError(err)}`);
      return false;
    }
    this.active = null;
    return true;
  }
}

// The webview owns the handle and draft. Leaving /hex only unmounts the view.
export const rawHexFile = new RawWorkspace();
