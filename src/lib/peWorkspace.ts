import { invoke } from "@tauri-apps/api/core";
import { resolve as resolvePath } from "@tauri-apps/api/path";
import { save as saveFileDialog } from "@tauri-apps/plugin-dialog";
import type { ModuleExtraInfo } from "@/hooks/useModuleInfo";
import type { HexDraftByte, HexFileDraft } from "@/hooks/useHexEditor";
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

type SaveChoice = "save" | "discard" | "cancel";
type DirtyPrompt = { document: ImageDocument; answer: (choice: SaveChoice) => void };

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
  private bytes = new Map<bigint, HexDraftByte>();
  private draftListeners = new Set<() => void>();
  private writeRevision = 0;

  constructor(
    readonly key: string,
    generation: number,
    public summary: PeFileSummary,
    readonly notify: () => void,
  ) {
    this.scope = `image:${generation}`;
    this.path = summary.path;
  }

  get dirty() { return this.bufferDirty || this.bytes.size !== 0; }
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
    this.notifyDraft();
    return this.enqueue(operation).finally(() => {
      this.writesPending--;
      this.notify();
      this.notifyDraft();
    });
  }

  private notifyDraft() {
    this.draftListeners.forEach((listener) => listener());
  }

  private updateDraft(next: Map<bigint, HexDraftByte>, wrote = false) {
    const dirty = this.dirty;
    this.bytes = next;
    if (wrote) this.writeRevision++;
    this.notifyDraft();
    if (dirty !== this.dirty || wrote) this.notify();
  }

  readonly draft: HexFileDraft = {
    getSnapshot: () => this.bytes,
    getWriteRevision: () => this.writeRevision,
    isWriting: () => this.writing,
    subscribe: (listener) => {
      this.draftListeners.add(listener);
      return () => { this.draftListeners.delete(listener); };
    },
    stage: (edits) => {
      if (this.retiring || !edits.size) return;
      const next = new Map(this.bytes);
      for (const [offset, value] of edits) next.set(offset, { value });
      this.updateDraft(next);
    },
    discard: () => {
      if (!this.retiring && !this.writing) this.updateDraft(new Map());
    },
    apply: () => this.retiring ? Promise.reject(new Error("File is closing or reopening")) : this.write(() => this.applyDraft()),
  };

  private async applyDraft() {
    const entries = [...this.bytes].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    let written = 0;
    try {
      while (written < entries.length) {
        const [start, first] = entries[written];
        const data = [first.value];
        let end = written + 1;
        while (end < entries.length && entries[end][0] === entries[end - 1][0] + 1n) {
          data.push(entries[end++][1].value);
        }
        await invoke("pe_write_bytes", { path: this.path, offset: Number(start), data });
        this.bufferDirty = true;
        written = end;
      }
    } finally {
      if (written) {
        const next = new Map(this.bytes);
        for (let i = 0; i < written; i++) {
          const [offset, value] = entries[i];
          // The editor can stage a newer value while the IPC is in flight.
          if (next.get(offset) === value) next.delete(offset);
        }
        this.updateDraft(next, true);
      }
    }
  }

  async save(target: string | null) {
    await this.applyDraft();
    await invoke("pe_save", { path: this.path, saveAs: target });
    if (!target) this.bufferDirty = false;
    this.notify();
  }

  async setField(field: string, value: number) {
    if (this.retiring) return;
    const stagedBefore = this.bytes;
    try {
      await this.write(async () => {
        const [start, length] = await invoke<[number, number]>("pe_set_field", { path: this.path, field, value });
        this.summary = { ...this.summary, info: applyFieldEdit(this.summary.info, field, value) };
        this.bufferDirty = true;
        let remaining = this.bytes;
        for (let i = 0; i < length; i++) {
          const offset = BigInt(start + i);
          const old = stagedBefore.get(offset);
          if (old && remaining.get(offset) === old) {
            if (remaining === this.bytes) remaining = new Map(remaining);
            remaining.delete(offset);
          }
        }
        this.updateDraft(remaining, true);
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
  prompt: DirtyPrompt | null = null;
  private generation = 0;
  private selection = 0;
  private opening = new Map<string, OpenJob>();
  private copies = new Map<string, Promise<void>>();
  private prompts = new Set<DirtyPrompt>();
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
        const choice = await this.askSave(document);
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

  private askSave(document: ImageDocument): Promise<SaveChoice> {
    return new Promise((resolve) => {
      const prompt: DirtyPrompt = {
        document,
        answer: (choice) => {
          if (!this.prompts.delete(prompt)) return;
          this.prompt = this.prompts.values().next().value ?? null;
          this.notify();
          resolve(choice);
        },
      };
      this.prompts.add(prompt);
      this.prompt ??= prompt;
      this.notify();
    });
  }
}

// One in-memory owner per webview; route mounts are only views into it.
export const imageWorkspace = new ImageWorkspace();
appNavHistory.registerScopeActivator("/pe", (scope) => imageWorkspace.restoreScope(scope));
