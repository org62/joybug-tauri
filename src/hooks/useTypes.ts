import { useMemo, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { formatTauriError } from "@/lib/sessionHelpers";
import type { CustomTypeDef, TypeLayout, TypeSummary } from "@/lib/typeSystem";

export type NtBlockKind = "teb" | "peb";

export type HeaderImportOutcome =
  | { status: "imported"; added: number; replaced: number }
  | { status: "conflicts"; names: string[]; confirmation: string };

interface NtBlockOverlay {
  address: string | null;
  layout: TypeLayout | null;
}

function rethrowTypeError(error: unknown): never {
  throw new Error(formatTauriError(error));
}

// Custom definitions are shared by all sessions, including paused inspectors.
let customTypesVersion = 0;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function customTypesChanged() {
  customTypesVersion++;
  listeners.forEach((listener) => listener());
}

export function useCustomTypesVersion(): number {
  return useSyncExternalStore(subscribe, () => customTypesVersion);
}

/** Data layer for the type system: PDB type queries, memory reads for overlays,
 * and custom-type CRUD. All calls are OOB and work while Running/Paused/Open.
 * Stable identity per run: consumers key read effects on this object, so a
 * fresh literal per render would re-fire memory reads on every session update. */
export function useTypes(sessionId: string | undefined, runId?: number) {
  return useMemo(
    () => ({
      async searchTypes(filter: string, moduleBase?: string, maxResults = 500): Promise<TypeSummary[]> {
        if (!sessionId) return [];
        return invoke<TypeSummary[]>("list_session_types", {
          sessionId,
          moduleBase: moduleBase ?? null,
          filter: filter || null,
          maxResults,
        });
      },

      async getType(name: string, moduleBase?: string): Promise<TypeLayout | null> {
        if (!sessionId) return null;
        return invoke<TypeLayout | null>("get_session_type", {
          sessionId,
          runId,
          name,
          moduleBase: moduleBase ?? null,
        }).catch(rethrowTypeError);
      },

      async getTypeByIndex(moduleBase: string, index: number): Promise<TypeLayout | null> {
        if (!sessionId) return null;
        return invoke<TypeLayout | null>("get_session_type_by_index", {
          sessionId,
          runId,
          moduleBase,
          index,
        }).catch(rethrowTypeError);
      },

      async readMemory(address: string, size: number): Promise<Uint8Array | null> {
        if (!sessionId || size <= 0) return null;
        try {
          const bytes = await invoke<number[] | null>("read_memory_sync", { sessionId, runId, address, size });
          return bytes && bytes.length ? Uint8Array.from(bytes) : null;
        } catch {
          return null;
        }
      },

      async getNtBlockOverlay(kind: NtBlockKind): Promise<NtBlockOverlay> {
        if (!sessionId) return { address: null, layout: null };
        return invoke<NtBlockOverlay>("get_session_nt_block_overlay", { sessionId, kind });
      },

      async listCustomTypes(): Promise<CustomTypeDef[]> {
        return invoke<CustomTypeDef[]>("list_custom_types");
      },

      async saveCustomType(def: CustomTypeDef): Promise<CustomTypeDef> {
        const saved = await invoke<CustomTypeDef>("save_custom_type", { def });
        customTypesChanged();
        return saved;
      },

      async deleteCustomType(id: string): Promise<void> {
        await invoke("delete_custom_type", { id });
        customTypesChanged();
      },

      async importCustomTypeHeader(path: string, confirmation?: string): Promise<HeaderImportOutcome> {
        const outcome = await invoke<HeaderImportOutcome>("import_custom_type_header", { path, confirmation: confirmation ?? null });
        if (outcome.status === "imported") customTypesChanged();
        return outcome;
      },

      async parseCustomTypeText(text: string): Promise<CustomTypeDef> {
        return invoke<CustomTypeDef>("parse_custom_type_text", { text });
      },
    }),
    [sessionId, runId],
  );
}

export type UseTypes = ReturnType<typeof useTypes>;
