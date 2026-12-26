import { useRef, useState } from "react";
import { Download } from "lucide-react";
import { LoadSymbolsDialog } from "@/components/LoadSymbolsDialog";
import { imageTerms } from "@/lib/imageTerms";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toastError } from "@/lib/logger";
import { imageWorkspace, type ImageDocument } from "@/lib/peWorkspace";
import { formatTauriError } from "@/lib/sessionHelpers";

export function ImageSymbolsMenu({ active }: { active: ImageDocument | null }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [pdbDocument, setPdbDocument] = useState<ImageDocument | null>(null);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button ref={trigger} size="sm" variant="outline" aria-label="Symbol actions" disabled={!active?.canRetire} className="shrink-0">
            <Download /> Symbols
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuLabel>
            {active?.summary.symbols_loaded ? `${active.summary.symbol_count.toLocaleString()} symbols` : "No symbols loaded"}
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          {active?.summary.format === "pe" && (
            <DropdownMenuItem onSelect={() => setPdbDocument(active)}>Load PDB from file…</DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => {
            if (active) void imageWorkspace.loadSymbols(active).catch((err) => toastError(`Symbol load failed: ${formatTauriError(err)}`));
          }}>
            Find symbols automatically
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {pdbDocument && imageWorkspace.documents.includes(pdbDocument) && (
        <LoadSymbolsDialog terms={imageTerms("windows")} moduleName={pdbDocument.path}
          busy={Boolean(pdbDocument.symbolRequest)} onLoad={path => imageWorkspace.loadSymbols(pdbDocument, path.trim())}
          onClose={() => setPdbDocument(null)} returnFocus={() => trigger.current?.focus()} />
      )}
    </>
  );
}
