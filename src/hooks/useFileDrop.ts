import { useEffect, useRef, useState } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { toastError, toastInfo } from '@/lib/logger';

/**
 * Extensions that are worth handing to the PE parser. A UX nicety for obvious
 * non-PE files only — the backend stays the authority on what actually parses.
 */
export const PE_FILE_EXTENSIONS = ["exe", "dll", "sys", "efi", "ocx", "cpl", "scr"];
/** ELF files by the extensions they usually carry. */
export const ELF_FILE_EXTENSIONS = ["so", "elf", "o", "ko", "axf"];
/** Anything the offline image viewer opens: PE or ELF (a versioned soname
 *  like `libc.so.6` included). On Unix an executable has no extension, so
 *  callers there accept any file and let the backend's magic check decide
 *  (see `imageDropPattern`). */
export const IMAGE_FILE_PATTERN = new RegExp(
  `\\.(${[...PE_FILE_EXTENSIONS, ...ELF_FILE_EXTENSIONS].join("|")}|so(\\.\\d+)+)$`,
  "i",
);
export const PE_FILE_REJECT_MESSAGE = 'Not a PE or ELF file (.exe, .dll, .sys, .so, ...)';

/**
 * Reduce a native drop to the single path a consumer accepts: takes the first
 * dropped file (toasting when extras are ignored), rejects paths that don't
 * match an optional `pattern` with `rejectMessage`, and returns the accepted path or null.
 */
export function pickDroppedFile(
  paths: string[],
  accept?: { pattern: RegExp; rejectMessage: string },
): string | null {
  const dropped = paths[0];
  if (!dropped) return null;
  if (paths.length > 1) toastInfo('Multiple files dropped; using the first');
  if (accept && !accept.pattern.test(dropped)) {
    toastError(accept.rejectMessage);
    return null;
  }
  return dropped;
}

export interface UseFileDropOptions {
  /** Called with the absolute filesystem paths of the dropped files. */
  onDrop: (paths: string[]) => void;
  /** Default true. Pass false while modal dialogs are open so a drop can't fire underneath them. */
  enabled?: boolean;
}

/**
 * Subscribes to Tauri's native window drag-drop (which delivers real file
 * paths and suppresses HTML5 drops). The event is window-global, so there is
 * exactly one consumer: FileDropProvider. Routes that want to handle a drop
 * themselves register a claim via useFileDropTarget instead of calling this.
 *
 * `onDrop` is kept in a ref: callback identity churn never re-subscribes.
 */
export function useFileDrop({ onDrop, enabled = true }: UseFileDropOptions): { isDragOver: boolean } {
  const [isDragOver, setIsDragOver] = useState(false);
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;

  useEffect(() => {
    if (!enabled) {
      setIsDragOver(false);
      return;
    }

    let disposed = false;
    const unlistenPromise = getCurrentWebview().onDragDropEvent((event) => {
      if (disposed) return;
      switch (event.payload.type) {
        case 'enter':
          setIsDragOver(true);
          break;
        case 'leave':
          setIsDragOver(false);
          break;
        case 'drop':
          setIsDragOver(false);
          onDropRef.current(event.payload.paths);
          break;
      }
    });

    // Test seam: native OS drops can't be synthesized over CDP, so e2e tests
    // dispatch this CustomEvent to exercise the drop-handling path.
    const onTestDrop = (e: Event) => {
      const paths = (e as CustomEvent<{ paths: string[] }>).detail?.paths;
      if (paths?.length) onDropRef.current(paths);
    };
    window.addEventListener('joybug:test-file-drop', onTestDrop);

    return () => {
      disposed = true;
      unlistenPromise.then((fn) => fn());
      window.removeEventListener('joybug:test-file-drop', onTestDrop);
    };
  }, [enabled]);

  return { isDragOver };
}
