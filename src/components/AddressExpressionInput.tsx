import { ReactNode, useCallback } from "react";
import { HistoryInput } from "@/components/ui/history-input";
import { pushInputHistory } from "@/lib/inputHistory";
import { Button } from "@/components/ui/button";
import { sanitizeAddressInput } from "@/lib/hexUtils";
import type { ExpressionContext } from "@/lib/addressExpression";
import type { AddressSubmission } from "@/lib/addressSubmission";
import { useAddressSubmission } from "@/hooks/useAddressSubmission";
import { toastError } from "@/lib/logger";
import { cn } from "@/lib/utils";
import { usePanelFocus } from "@/hooks/usePanelFocus";

interface AddressExpressionInputProps {
  value: string;
  onChange: (value: string) => void;
  /** Called with the resolved address after Enter or the Go button. */
  onResolve: (address: bigint) => void;
  expressionContext: ExpressionContext;
  /** Share ordering with external navigation to this view. */
  submission?: AddressSubmission;
  /** Routes the invalid-expression toast to the session's log. */
  sessionId?: string;
  placeholder?: string;
  disabled?: boolean;
  /** Extra classes for the input (width sizing: `w-48`, `flex-1`, …). */
  inputClassName?: string;
  className?: string;
  /** Go-button content; defaults to "Go". */
  buttonLabel?: ReactNode;
  buttonTitle?: string;
  /** Dock tab id — "Go to" that tab focuses this input. Omit outside a dock tab. */
  focusTabId?: string;
  /** Enables ArrowUp/Down recall of past expressions under this identity. */
  historyKey: string;
}

/**
 * Address input shared by the disassembly, memory, breakpoints, and types
 * views. Accepts the full expression grammar of `parseAddressExpression`
 * (hex addresses, registers, `module!symbol`, `rax+0x10` and typed members
 * like `(Shape* rax)->origin.y`) and emits the resolved address on submit.
 */
export function AddressExpressionInput({
  value,
  onChange,
  onResolve,
  expressionContext,
  submission: shared,
  sessionId,
  placeholder,
  disabled,
  inputClassName,
  className,
  buttonLabel = "Go",
  buttonTitle = "Go to address",
  focusTabId,
  historyKey,
}: AddressExpressionInputProps) {
  const focusRef = usePanelFocus<HTMLInputElement>(focusTabId);
  const submission = useAddressSubmission(expressionContext.scope, !disabled, shared);
  const { registers, resolveSymbol } = expressionContext;
  // Advertise only what this input can actually resolve: register names need
  // a live register context, symbol names need a resolver (e.g. the PE viewer
  // has symbols but no registers).
  const hasRegisters = !!registers && Object.keys(registers).length > 0;
  const effectivePlaceholder =
    placeholder ??
    (hasRegisters
      ? "Address, symbol, rax+0x10..."
      : resolveSymbol
        ? "Address or symbol..."
        : "Address...");

  const submit = useCallback(() => {
    const expression = value.trim();
    return submission.submit(expression, expressionContext, (address) => {
      pushInputHistory(historyKey, expression);
      onResolve(address);
    }, (message) => toastError(message, sessionId));
  }, [value, submission, expressionContext, sessionId, onResolve, historyKey]);

  return (
    <div className={cn("flex items-center gap-1", className)}>
      <HistoryInput
        ref={focusRef}
        historyKey={historyKey}
        inputSize="xs"
        placeholder={effectivePlaceholder}
        value={value}
        disabled={disabled}
        className={cn("font-mono", inputClassName)}
        onChange={(e) => onChange(sanitizeAddressInput(e.target.value))}
        onKeyDown={(e) => {
          if (e.key === "Enter") submit();
        }}
      />
      <Button variant="outline" size="xs" onClick={submit} disabled={disabled} title={buttonTitle}>
        {buttonLabel}
      </Button>
    </div>
  );
}
