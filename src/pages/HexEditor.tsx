import { useSyncExternalStore } from "react";
import { Binary, FileUp, Save } from "lucide-react";
import { HexView } from "@/components/HexView";
import { Button } from "@/components/ui/button";
import { EmptyState, STATE_ICON_CLASS } from "@/components/ui/empty-state";
import { Page } from "@/components/ui/page";
import { useFileDropTarget } from "@/contexts/FileDropContext";
import { pickDroppedFile } from "@/hooks/useFileDrop";
import { rawHexFile } from "@/lib/rawHexFile";
import { usePlatform } from "@/hooks/usePlatform";

export default function HexEditor() {
  useSyncExternalStore(rawHexFile.subscribe, rawHexFile.getSnapshot);
  const { active, busy } = rawHexFile;
  const windows = usePlatform().os === "windows";
  const file = active?.file;
  const length = active?.dataSource.byteLength;
  const readOnly = busy || !file?.writable || !length;

  useFileDropTarget({
    message: "Drop a file to open in Hex Editor",
    enabled: !busy,
    onDrop: (paths) => {
      const path = pickDroppedFile(paths);
      if (path) void rawHexFile.open(windows, path);
    },
  });

  return (
    <Page scroll={false} container={false} data-testid="raw-hex">
      <div role="group" aria-label="Hex editor controls" className="flex flex-wrap items-center gap-2 px-3 py-2 border-b shrink-0 text-sm">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void rawHexFile.open(windows)}>
          <FileUp /> Open…
        </Button>
        {/* A valid partial cell can still be waiting for the action's flush. */}
        <Button size="sm" variant="outline" disabled={readOnly} onClick={() => void rawHexFile.save()}>
          <Save /> Save
        </Button>
        <Button size="sm" variant="outline" disabled={readOnly} onClick={() => rawHexFile.discard()}>Discard</Button>
        <Button size="sm" variant="outline" disabled={busy || !file} onClick={() => void rawHexFile.close()}>Close file</Button>
        {file && (
          <>
            <span data-testid="raw-hex-path" title={file.path} className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
            {active?.draft.dirty && <span className="text-syn-state">Modified</span>}
            {!file.writable && <span>Read-only — no write access</span>}
            <span className="text-muted-foreground">{length?.toString()} bytes</span>
          </>
        )}
      </div>
      <div className="relative flex-1 min-h-0" ref={(node) => { if (node) node.inert = busy; }}>
        {active ? (
          <HexView key={active.file.id} dataSource={active.dataSource} readOnly={readOnly}
            expressionContext={active.expressionContext} navigation={active.navigation}
            scrollAnchor={active.scrollAnchor} flushEdit={active.flushEdit} />
        ) : (
          <EmptyState icon={<Binary className={STATE_ICON_CLASS} />} title="No file open"
            subtitle="Use Open… or drop a file here to inspect and edit its bytes." />
        )}
      </div>
    </Page>
  );
}
