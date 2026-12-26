import { useState, useEffect, useRef, useCallback } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";
import { HistoryInput } from "@/components/ui/history-input";
import { pushInputHistory } from "@/lib/inputHistory";
import { Button } from "@/components/ui/button";
import { Loader2 } from "lucide-react";
import { parseAddressExpression, type ExpressionContext } from "@/lib/addressExpression";
import { useAddressSubmission } from "@/hooks/useAddressSubmission";

export interface SymbolResolveResult {
  address: bigint;
  displayName: string;
}

export type SymbolResolverWithName = (name: string) => Promise<SymbolResolveResult | null>;

interface RegisterEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  registerName: string;
  registerField: string;
  currentValue: string;
  onCommit: (field: string, hexValue: string) => void;
  expressionContext: ExpressionContext;
  resolveSymbolWithName: SymbolResolverWithName;
  /** Number of hex characters for the preview (16 for 64-bit, 8 for 32-bit). Defaults to 16. */
  hexWidth?: number;
}

export function RegisterEditDialog({
  open,
  onOpenChange,
  registerName,
  registerField,
  currentValue,
  onCommit,
  expressionContext,
  resolveSymbolWithName,
  hexWidth = 16,
}: RegisterEditDialogProps) {
  const [input, setInput] = useState("");
  const [preview, setPreview] = useState<string | null>(null);
  const [resolvedLabel, setResolvedLabel] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const submission = useAddressSubmission(expressionContext.scope, open);
  const debounceRef = useRef<number | undefined>(undefined);

  // Reset state when dialog opens
  useEffect(() => {
    if (open) {
      const stripped = currentValue.replace(/^0x/i, "");
      setInput(stripped);
      setPreview(`0x${stripped.padStart(hexWidth, "0").toUpperCase()}`);
      setResolvedLabel(null);
      setError(null);
      setResolving(false);
    }
    return () => {
      clearTimeout(debounceRef.current);
    };
  }, [open, currentValue, hexWidth]);

  // Focus input when dialog opens
  useEffect(() => {
    if (open) {
      // Small delay to let the dialog render
      const t = setTimeout(() => inputRef.current?.select(), 50);
      return () => clearTimeout(t);
    }
  }, [open]);

  const resolve = useCallback(
    (expr: string) => {
      const current = submission.begin();
      clearTimeout(debounceRef.current);
      setPreview(null);
      setResolvedLabel(null);
      setError(null);

      const showValue = (hex: string, label: string | null) => {
        const digits = hex.replace(/^0+(?=.)/, "");
        if (digits.length > hexWidth) {
          setError(`Value exceeds the ${hexWidth * 4}-bit register width`);
          return;
        }
        setPreview(`0x${digits.padStart(hexWidth, "0").toUpperCase()}`);
        setResolvedLabel(label);
      };
      const trimmed = expr.trim();
      if (!trimmed || /^(0x)?[0-9a-f]+$/i.test(trimmed)) {
        if (trimmed) showValue(trimmed.replace(/^0x/i, ""), null);
        setResolving(false);
        return;
      }

      setResolving(true);
      debounceRef.current = window.setTimeout(async () => {
        if (!current()) return;
        // The matched label belongs only to this preview, even if another
        // symbol lookup completes while its memory read is still pending.
        let label: string | null = null;
        const result = await parseAddressExpression(trimmed, {
          ...expressionContext,
          resolveSymbol: async (name) => {
            const match = await resolveSymbolWithName(name);
            label = match?.displayName ?? null;
            return match?.address ?? null;
          },
        });
        if (!current()) return;
        if (result.address !== null) showValue(result.address.toString(16), label);
        else setError(result.error ?? "Invalid expression");
        setResolving(false);
      }, 300);
    },
    [submission, expressionContext, resolveSymbolWithName, hexWidth]
  );

  const handleInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const val = e.target.value;
      setInput(val);
      resolve(val);
    },
    [resolve]
  );

  const handleCommit = useCallback(() => {
    if (!preview || resolving) return;
    pushInputHistory("register-value", input);
    const hex = preview.replace(/^0x/i, "");
    onCommit(registerField, hex);
    onOpenChange(false);
  }, [preview, resolving, input, registerField, onCommit, onOpenChange]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        handleCommit();
      }
    },
    [handleCommit]
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle className="text-base">Edit {registerName}</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            Enter a hex value, register name, symbol, or expression (e.g.
            rsp+0x10)
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-2">
          <HistoryInput
            historyKey="register-value"
            ref={inputRef}
            className="font-mono text-sm"
            value={input}
            onChange={handleInputChange}
            onKeyDown={handleKeyDown}
            placeholder="0x0, rsp+0x10, ntdll!main..."
            spellCheck={false}
            autoComplete="off"
          />

          <div className="min-h-5 text-xs font-mono flex items-center gap-2">
            {resolving && (
              <span className="flex items-center gap-1 text-muted-foreground">
                <Loader2 className="h-3 w-3 animate-spin" />
                Resolving...
              </span>
            )}
            {!resolving && error && (
              <span className="text-destructive">{error}</span>
            )}
            {!resolving && preview && !error && (
              <>
                <span className="text-foreground">{preview}</span>
                {resolvedLabel && (
                  <span className="text-muted-foreground">({resolvedLabel})</span>
                )}
              </>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={handleCommit}
            disabled={!preview || resolving}
          >
            Set
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
