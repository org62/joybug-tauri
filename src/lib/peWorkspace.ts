import { invoke } from "@tauri-apps/api/core";
import { resolve as resolvePath } from "@tauri-apps/api/path";
import { save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import type { ModuleExtraInfo } from "@/hooks/useModuleInfo";
import { SavePrompts, SparseHexDraft } from "@/lib/hexFileDraft";
import { toastError, toastSuccess } from "@/lib/logger";
import { DisassemblyGraphTarget, NavigationChannel, type DisassemblyNavRequest, type MemoryNavRequest } from "@/lib/navigationStore";
import { appNavHistory } from "@/lib/navHistory";
import type { AddrMode } from "@/lib/peAddress";
import type { Architecture } from "@/lib/instructionHelp";
import { applyFieldEdit } from "@/lib/peDecode";
import { formatTauriError, moduleBasename } from "@/lib/sessionHelpers";

export interface PeFileSummary {
  arch: Architecture;
  path: string;
  format: "pe" | "elf";
  size: number;
  base: string;
  info: ModuleExtraInfo;
  symbols_loaded: boolean;
  symbol_count: number;
}

/** Only the image buffer IPC uses numeric file offsets. */
export function imageBufferOffset(offset: bigint): number {
  if (offset < 0n || offset > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Invalid image file offset");
  return Number(offset);
}

function* fieldOffsets(start: number, length: number) {
  for (let i = 0; i < length; i++) yield BigInt(start + i);
}

async function fileKey(path: string, windows: boolean): Promise<string> {
  const absolute = await resolvePath(path);
  return windows ? absolute.replace(/\\/g, "/").toLowerCase() : absolute;
}

export class ImageDocument {
  readonly scope: string;
  readonly path: string;
  readonly hexNavigation = new NavigationChannel<MemoryNavRequest>();
  readonly disasmNavigation = new NavigationChannel<DisassemblyNavRequest>();
  readonly graphTarget = new DisassemblyGraphTarget();
  readonly historyRestore = new NavigationChannel<bigint>();
  readonly hexAnchor = { current: null as bigint | null };
  readonly disasmAnchor = { current: null as bigint | null };
  readonly flushEdit = { current: null as (() => void) | null };
  selectedTabs: readonly string[] | null = null;
  mode: AddrMode = "va";
  xrefTarget: bigint | null = null;
  emuOrigin: bigint | null = null;
  symbolRevision = 0;
  symbolRequest: { pdbPath?: string; done: Promise<void> } | null = null;
  /** Close and rebase own the buffer exclusively; they also prevent new edits. */
  retiring = false;
  private operations = Promise.resolve();
  private writesPending = 0;
  private bufferDirty = false;
  readonly draft: SparseHexDraft = new SparseHexDraft({
    canEdit: () => !this.retiring,
    isWriting: () => this.writing,
    notify: () => this.notify(),
    apply: () => this.write(() => this.applyDraft()),
  });

  constructor(
    readonly key: string,
    generation: number,
    public summary: PeFileSummary,
    readonly notify: () => void,
  ) {
    this.scope = `image:${generation}`;
    this.path = summary.path;
  }

  get dirty() { return this.bufferDirty || this.draft.dirty; }
  get writing() { return this.writesPending !== 0; }
  get canRetire() { return !this.retiring && !this.symbolRequest; }
  get settled() { return this.operations; }
  // Writes, saves and retirements share a queue. Symbol discovery can run
  // independently of edits, but a retirement waits for its install by path.
  // A rejected command must not prevent the next command from running.
  enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operations.then(operation);
    this.operations = result.then(() => {}, () => {});
    return result;
  }

  write<T>(operation: () => Promise<T>): Promise<T> {
    this.writesPending++;
    this.notify();
    this.draft.notify();
    return this.enqueue(operation).finally(() => {
      this.writesPending--;
      this.notify();
      this.draft.notify();
    });
  }

  private applyDraft() {
    return this.draft.writeRanges(async (offset, data) => {
      await invoke("pe_write_bytes", { path: this.path, offset: imageBufferOffset(offset), data });
      this.bufferDirty = true;
    });
  }

  async save(target: string | null) {
    await this.applyDraft();
    await invoke("pe_save", { path: this.path, saveAs: target });
    if (!target) this.bufferDirty = false;
    this.notify();
  }

  async setField(field: string, value: number) {
    if (this.retiring) return;
    const stagedBefore = this.draft.getSnapshot();
    try {
      await this.write(async () => {
        const [start, length] = await invoke<[number, number]>("pe_set_field", { path: this.path, field, value });
        this.summary = { ...this.summary, info: applyFieldEdit(this.summary.info, field, value) };
        this.bufferDirty = true;
        this.draft.acknowledge(stagedBefore, fieldOffsets(start, length));
      });
    } catch (err) {
      toastError(`Failed to edit field: ${formatTauriError(err)}`);
    }
  }
}

type OpenJob = { base: string | null; pdbPath: string | null; done: Promise<ImageDocument | null> };

class ImageWorkspace {
  documents: readonly ImageDocument[] = [];
  active: ImageDocument | null = null;
  private generation = 0;
  private selection = 0;
  private opening = new Map<string, OpenJob>();
  private copies = new Map<string, Promise<void>>();
  // Image Save replaces a whole buffer. A raw editor modifying the same path
  // would make that buffer stale even if the two drafts never overlap.
  private rawPaths = new Map<string, string>();

  async claimRaw(id: string, path: string, windows: boolean) {
    const key = await fileKey(path, windows);
    if (this.copies.has(key) || this.opening.has(key) || this.documents.some((doc) => doc.key === key)) {
      throw new Error("Close the file in the image viewer first.");
    }
    this.rawPaths.set(id, key);
  }

  releaseRaw(id: string) {
    this.rawPaths.delete(id);
  }

  private checkRawOwner(key: string) {
    for (const path of this.rawPaths.values()) {
      if (path === key) throw new Error("Close the file in Hex Editor first.");
    }
  }
  private version = 0;
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = () => this.version;

  notify = () => {
    this.version++;
    this.listeners.forEach((listener) => listener());
  };

  readonly prompts = new SavePrompts(this.notify);

  private activate(document: ImageDocument, recordHistory: boolean) {
    if (!this.documents.includes(document) || this.active === document) return;
    this.active?.flushEdit.current?.();
    if (recordHistory && this.active) appNavHistory.recordHostDeparture(this.active.scope);
    this.active = document;
    this.notify();
  }

  select(document: ImageDocument) {
    this.selection++;
    this.activate(document, true);
  }

  restoreScope(scope: string): boolean {
    const document = this.documents.find((doc) => doc.scope === scope);
    if (!document) return false;
    this.selection++;
    this.activate(document, false);
    return true;
  }

  async open(path: string, windows: boolean, base: string | null, pdbPath: string | null, recordHistory: boolean) {
    const selection = ++this.selection;
    let key: string;
    try {
      key = await fileKey(path, windows);
      this.checkRawOwner(key);
    } catch (err) {
      toastError(`Failed to resolve image path: ${formatTauriError(err)}`);
      return;
    }
    let job = this.opening.get(key);
    if (!job || job.base !== base || job.pdbPath !== pdbPath) {
      const prior = job?.done;
      job = { base, pdbPath, done: this.openDocument(key, path, base, pdbPath, prior) };
      this.opening.set(key, job);
    }
    const document = await job.done;
    if (this.opening.get(key) === job) this.opening.delete(key);
    if (document && (selection === this.selection || !this.active)) {
      this.activate(document, selection === this.selection && recordHistory);
    }
  }

  private async openDocument(key: string, path: string, base: string | null, pdbPath: string | null, prior?: Promise<ImageDocument | null>): Promise<ImageDocument | null> {
    if (prior) await prior;
    await this.copies.get(key)?.catch(() => {});
    let existing = this.documents.find((doc) => doc.key === key);
    if (existing?.retiring) {
      await existing.settled;
      existing = this.documents.find((doc) => doc.key === key);
    }
    try {
      let explicitBase: bigint | null = null;
      if (base !== null) {
        const digits = base.replace(/^0x/i, "");
        if (!/^[0-9a-f]+$/i.test(digits) || (explicitBase = BigInt(`0x${digits}`)) > 0xffffffffffffffffn) {
          throw new Error(`Invalid base '${base}'`);
        }
      }
      if (existing && (explicitBase === null || explicitBase === BigInt(existing.summary.base))) {
        if (pdbPath && existing.summary.format === "pe") {
          void this.loadSymbols(existing, pdbPath, true).catch((err) => toastError(`Symbol load failed: ${formatTauriError(err)}`));
        }
        return existing;
      }
      const open = async () => {
        const summary = await invoke<PeFileSummary>("pe_open", { path: existing?.path ?? path, base, pdbPath });
        const document = new ImageDocument(key, ++this.generation, summary, this.notify);
        if (existing) {
          appNavHistory.invalidateScope(existing.scope);
          this.documents = this.documents.map((doc) => doc === existing ? document : doc);
          if (this.active === existing) this.active = document;
        } else {
          this.documents = [...this.documents, document];
        }
        this.notify();
        return document;
      };
      return existing ? await this.retire(existing, open) : await open();
    } catch (err) {
      toastError(`Failed to open file: ${formatTauriError(err)}`);
      return null;
    }
  }

  async save(document: ImageDocument, windows: boolean, copy = false) {
    if (document.retiring || document.writing || !this.documents.includes(document)) return;
    document.flushEdit.current?.();
    if (!copy && !document.dirty) return;
    try {
      await document.write(async () => {
        const target = copy ? await saveFileDialog({ defaultPath: document.path }) : null;
        if (copy && !target) return;
        const key = target ? await fileKey(target, windows) : document.key;
        this.checkRawOwner(key);
        if (!target || key === document.key) {
          await document.save(null);
          toastSuccess("File saved");
          return;
        }
        if (this.copies.has(key) || this.opening.has(key) || this.documents.some((doc) => doc.key === key)) {
          throw new Error(`Another image is open or in use at '${target}'`);
        }
        const done = document.save(target);
        this.copies.set(key, done);
        try {
          await done;
          toastSuccess(`Saved copy to ${moduleBasename(target)}`);
        } finally {
          this.copies.delete(key);
        }
      });
    } catch (err) {
      toastError(`Failed to save file: ${formatTauriError(err)}`);
    }
  }

  async loadSymbols(document: ImageDocument, pdbPath?: string, wait = false): Promise<void> {
    if (document.retiring || !this.documents.includes(document)) return;
    while (document.symbolRequest) {
      const request = document.symbolRequest;
      if (request.pdbPath === pdbPath) return request.done;
      if (!wait) return;
      await request.done.catch(() => {});
      if (document.retiring || !this.documents.includes(document)) return;
    }
    const done = invoke<{ loaded: boolean; count: number; error: string | null }>(
      "pe_load_symbols", { path: document.path, pdbPath },
    ).then((result) => {
      if (!result.loaded) throw new Error(result.error ?? "No matching symbols found");
      document.summary = { ...document.summary, symbols_loaded: true, symbol_count: result.count };
      document.symbolRevision++;
      toastSuccess(`Loaded ${result.count} symbols`);
    }).finally(() => {
      document.symbolRequest = null;
      this.notify();
    });
    document.symbolRequest = { pdbPath, done };
    this.notify();
    return done;
  }

  async close(document: ImageDocument) {
    if (!document.canRetire || !this.documents.includes(document)) return;
    try {
      await this.retire(document, async () => {
        await invoke("pe_close", { path: document.path });
        const index = this.documents.indexOf(document);
        this.documents = this.documents.filter((doc) => doc !== document);
        appNavHistory.invalidateScope(document.scope);
        if (this.active === document) {
          this.active = this.documents[Math.min(index, this.documents.length - 1)] ?? null;
        }
        this.notify();
      });
    } catch (err) {
      toastError(`Failed to close file: ${formatTauriError(err)}`);
    }
  }

  private retire<T>(document: ImageDocument, action: () => Promise<T>): Promise<T | null> {
    document.flushEdit.current?.();
    document.retiring = true;
    this.notify();
    return document.enqueue(async () => {
      await document.symbolRequest?.done.catch(() => {});
      if (document.dirty) {
        const choice = await this.prompts.ask(document.path);
        if (choice === "cancel") return null;
        if (choice === "save") {
          try {
            await document.save(null);
          } catch (err) {
            toastError(`Failed to save file: ${formatTauriError(err)}`);
            return null;
          }
        }
      }
      return action();
    }).finally(() => {
      document.retiring = false;
      this.notify();
    });
  }
}

// One in-memory owner per webview; route mounts are only views into it.
export const imageWorkspace = new ImageWorkspace();
appNavHistory.registerScopeActivator("/pe", (scope) => imageWorkspace.restoreScope(scope));
