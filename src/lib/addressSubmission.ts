import { parseAddressExpression, type ExpressionContext } from "./addressExpression";

/** One ordering for a view's toolbar, palette and direct numeric jumps. */
export class AddressSubmission {
  private revision = 0;

  invalidate() {
    this.revision++;
  }

  /** Multi-step dialogs check this before applying and after each await. */
  begin() {
    const submitted = ++this.revision;
    return () => submitted === this.revision;
  }

  async submit(
    expression: string,
    context: ExpressionContext,
    onResolve: (address: bigint) => void,
    onError: (message: string) => void,
  ) {
    const current = this.begin();
    if (!expression.trim()) return;
    const result = await parseAddressExpression(expression, context);
    if (!current()) return;
    if (result.address === null) onError(result.error || "Invalid address expression");
    else onResolve(result.address);
  }
}
