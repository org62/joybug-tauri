import assert from "node:assert/strict";
import test from "node:test";
import { AddressSubmission } from "../src/lib/addressSubmission";

function delayedSymbol() {
  const { promise, resolve } = Promise.withResolvers<bigint | null>();
  return { context: { resolveSymbol: () => promise }, finish: resolve };
}

test("a slower first expression cannot overwrite the newer destination or history", async () => {
  const submissions = new AddressSubmission();
  const { context, finish } = delayedSymbol();
  const history: bigint[] = [];
  const navigate = (address: bigint) => history.push(address);
  const first = submissions.submit("module!slow", context, navigate, assert.fail);
  await submissions.submit("0x1234", context, navigate, assert.fail);
  finish(0x3000n);
  await first;
  assert.deepEqual(history, [0x1234n]);
});

test("Types shortcuts and Go share one address order in both directions", async () => {
  const submissions = new AddressSubmission();
  const { context, finish } = delayedSymbol();
  const addresses: bigint[] = [];
  const go = (address: bigint) => addresses.push(address);
  const slowGo = submissions.submit("module!slow", context, go, assert.fail);
  const shortcut = submissions.begin();
  if (shortcut()) go(0x1000n);
  finish(0x2000n);
  await slowGo;

  const slowShortcut = submissions.begin();
  await submissions.submit("0x3000", context, go, assert.fail);
  if (slowShortcut()) go(0x4000n);
  assert.deepEqual(addresses, [0x1000n, 0x3000n]);
});

test("retiring a run discards both late navigation and late errors", async () => {
  for (const result of [0x1234n, null]) {
    const submissions = new AddressSubmission();
    const { context, finish } = delayedSymbol();
    const delivered: (string | bigint)[] = [];
    const record = (value: string | bigint) => delivered.push(value);
    const oldRun = submissions.submit("module!field", context, record, record);
    submissions.invalidate();
    finish(result);
    await oldRun;
    assert.deepEqual(delivered, []);
  }
});
