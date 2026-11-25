import { expect, type Page } from "./test-fixtures";

interface LayoutReplyGate {
  held: boolean;
  finish(): void;
}

declare global {
  interface Window { __graphLayoutReplyGate?: LayoutReplyGate }
}

/** Hold one real layout result while its consumer changes. Only delivery is
 * delayed; other replies keep flowing. No app state or output is forged. */
export async function withHeldLayout(page: Page, entry: string, whileHeld: () => Promise<void>,
  requestLayout = () => page.getByRole("button", { name: "Refresh graph" }).click()) {
  await page.evaluate((entry) => {
    if (window.__graphLayoutReplyGate) throw new Error("A graph reply is already being held");
    const original = Worker.prototype.postMessage;
    let deliver: (() => void) | undefined;
    let detach: (() => void) | undefined;
    const gate: LayoutReplyGate = {
      held: false,
      finish() {
        if (Worker.prototype.postMessage === intercept) Worker.prototype.postMessage = original;
        detach?.();
        deliver?.();
      },
    };
    const intercept = new Proxy(original, {
      apply(send, worker: Worker, args) {
        const request = args[0];
        if (request?.cmd === "layout" && request.graph?.children?.some((n: { id: string }) => n.id === entry)) {
          Worker.prototype.postMessage = original;
          // Workers have no DOM ancestor capture phase. Wrap the already
          // registered ELK handler itself; another listener can run too late.
          const receive = worker.onmessage;
          if (!receive) throw new Error("Graph worker has no reply handler");
          worker.onmessage = function (answer) {
            if (answer.data?.id !== request.id || !answer.data.data?.children) {
              receive.call(worker, answer);
              return;
            }
            detach!();
            deliver = () => receive.call(worker, answer);
            gate.held = true;
          };
          detach = () => { worker.onmessage = receive; };
        }
        return Reflect.apply(send, worker, args);
      },
    });
    window.__graphLayoutReplyGate = gate;
    Worker.prototype.postMessage = intercept;
  }, entry);
  try {
    await requestLayout();
    await expect.poll(() => page.evaluate(() => window.__graphLayoutReplyGate?.held), {
      timeout: 15_000, intervals: [50, 100],
    }).toBe(true);
    await whileHeld();
  } finally {
    await page.evaluate(async () => {
      const gate = window.__graphLayoutReplyGate!;
      delete window.__graphLayoutReplyGate;
      gate.finish();
      // ELK delivers to its promise in a zero-delay task. Queue behind that
      // task, then cross a paint so assertions see any resulting React commit.
      if (gate.held) await new Promise<void>(resolve => setTimeout(() =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())), 0));
    });
  }
}
