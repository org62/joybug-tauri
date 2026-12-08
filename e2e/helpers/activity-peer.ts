import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, connect, type AddressInfo, type Socket } from "node:net";
import { TAURI_BINARY } from "./app";
import { expect, navigateTo, type Page } from "./test-fixtures";
import { cleanupSession, invoke } from "./session-helpers";

// protocol.rs (DebuggerRequest and DebuggerResponse): bincode varint enum tags.
const READ_MEMORY = 27, EMULATE = 68, SCAN_MEMORY_START = 74, SCAN_MEMORY_GET_RESULTS = 76, CANCEL = 100, ACK = 0;
// The scan worker's 256 KiB chunk size, encoded as bincode's u32 varint.
const SCAN_READ_SIZE = Buffer.from([252, 0, 0, 4, 0]);

/** Observe frame boundaries without buffering memory reads or traces. The
 * reused prefix covers the discriminant, ticket, or complete short read request.
 * A frame may span any number of TCP chunks (or share a chunk with the next). */
function observeFrames(complete: (prefix: Buffer, length: number) => void) {
  const header = Buffer.alloc(8), prefix = Buffer.alloc(64);
  let headerBytes = 0, length = 0, seen = 0;
  return (chunk: Buffer) => {
    for (let i = 0; i < chunk.length;) {
      if (headerBytes < 8) {
        const n = Math.min(8 - headerBytes, chunk.length - i);
        chunk.copy(header, headerBytes, i, i + n);
        i += n; headerBytes += n;
        if (headerBytes < 8) continue;
        length = Number(header.readBigUInt64LE()); seen = 0;
      }
      const n = Math.min(length - seen, chunk.length - i);
      if (seen < prefix.length) chunk.copy(prefix, seen, i, i + Math.min(n, prefix.length - seen));
      seen += n; i += n;
      if (seen === length) {
        complete(prefix.subarray(0, Math.min(length, prefix.length)), length);
        headerBytes = 0;
      }
    }
  };
}

interface ActivityPeer {
  address: string;
  holdNextScanRead(): () => boolean;
  holdNextValueScan(): () => boolean;
  valueScanPageRequests(): number;
  holdNextExecution(): { nativeStarted(): boolean; controlAcknowledged(): boolean };
  release(): void;
}

/** The real debugger peer, behind a loopback relay. Holding replies gives the
 * test an I/O barrier that works even on fast hosts. Commands, cancellation,
 * acknowledgements and events are still produced by the production endpoints. */
export async function withActivityPeer(
  args: string[], env: NodeJS.ProcessEnv, use: (peer: ActivityPeer) => Promise<void>,
): Promise<void> {
  const child = spawn(TAURI_BINARY, ["--listen", "127.0.0.1:0", ...args], {
    env: { ...process.env, ...env, RUST_LOG: "joybug_core::server=info,joybug_core::emulator::execution=debug", NO_COLOR: "1" },
    windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
  });
  const exit = once(child, "exit");
  // Attach rejection handler even if spawn fails before entering the callback.
  void exit.catch(() => {});
  let log = "", port = 0, nativeStarted = false, controlAck = false;
  let awaiting: "execution" | "scan" | "valueScan" | undefined;
  let scanReplyReady = false, scanPages = 0;
  let held: { client: Socket; backend: Socket; executionPrefix?: Buffer } | undefined;
  const streams = new Map<Socket, Socket>();
  child.stderr.setEncoding("utf8").on("data", (s: string) => {
    log = (log + s).slice(-8192);
    port ||= Number(/Server listening.*?127\.0\.0\.1:(\d+)(?=\s|\x1b)/.exec(log)?.[1] ?? 0);
    if (held?.executionPrefix && log.includes("emu_start: pc=")) nativeStarted = true;
  });
  const relay = createServer(client => {
    const backend = connect(port, "127.0.0.1");
    streams.set(client, backend);
    client.on("error", () => backend.destroy()).on("close", () => { streams.delete(client); backend.destroy(); });
    backend.on("error", () => client.destroy()).on("close", () => client.destroy());
    // Registered BEFORE pipe(): once the final request byte is inspected,
    // its reply barrier is in place before that byte can reach the server.
    client.on("data", observeFrames((req, length) => {
      if (req[0] === SCAN_MEMORY_GET_RESULTS) scanPages++;
      if (awaiting === "execution" && req[0] === EMULATE || awaiting === "valueScan" && req[0] === SCAN_MEMORY_START ||
          awaiting === "scan" && req[0] === READ_MEMORY && length === req.length && req.subarray(-SCAN_READ_SIZE.length).equals(SCAN_READ_SIZE)) {
        held = { client, backend, executionPrefix: awaiting === "execution" ? Buffer.from(req.subarray(1)) : undefined };
        backend.unpipe(client);
        // Don't restart the target until the server has finished the scan and
        // bytes of its real reply are waiting on the old connection.
        if (awaiting === "valueScan") backend.once("readable", () => { scanReplyReady = backend.readableLength > 0; });
        awaiting = undefined;
      } else if (req[0] === CANCEL && held?.executionPrefix && held.client !== client &&
          length === req.length && held.executionPrefix.subarray(0, length - 1).equals(req.subarray(1))) {
        // Cancel contains only the ticket, the first field of execution. The
        // protocol is synchronous per connection: the next full reply on this
        // independently handshaken socket must be Ack for that same ticket.
        const onAck = observeFrames((response, size) => {
          backend.off("data", onAck);
          controlAck = size === 1 && response[0] === ACK;
        });
        backend.on("data", onAck);
      }
    }));
    client.pipe(backend);
    // Never trap new handshakes: Stop uses a fresh, independent connection.
    backend.pipe(client);
  });
  try {
    await expect(async () => { expect(port, `debug peer did not listen: ${log}`).toBeGreaterThan(0); }).toPass({ timeout: 15_000 });
    const listening = once(relay, "listening");
    relay.listen(0, "127.0.0.1");
    await listening;
    await use({
      address: `127.0.0.1:${(relay.address() as AddressInfo).port}`,
      holdNextScanRead() { awaiting = "scan"; return () => !!held; },
      holdNextValueScan() { scanReplyReady = false; awaiting = "valueScan"; return () => scanReplyReady; },
      valueScanPageRequests: () => scanPages,
      holdNextExecution() {
        log = ""; awaiting = "execution"; nativeStarted = controlAck = false;
        return { nativeStarted: () => nativeStarted, controlAcknowledged: () => controlAck };
      },
      release() {
        awaiting = undefined;
        if (held && !held.client.destroyed && !held.backend.destroyed) held.backend.pipe(held.client);
        held = undefined;
      },
    });
  } finally {
    for (const [client, backend] of streams) { client.destroy(); backend.destroy(); }
    if (relay.listening) {
      const closed = once(relay, "close");
      relay.close();
      await closed;
    }
    child.kill();
    await exit;
  }
}

/** Create the same session record as the UI, pointing it at the matching test
 * peer instead of the normal embedded server. Always clean up before peer exit. */
export async function withPeerSession(page: Page, address: string, launchCommand: string,
  use: (id: string) => Promise<void>) {
  const sessionId: string = await invoke(page, "create_debug_session", {
    name: "Activity test", serverUrl: address, launchCommand, isLocalRun: false,
  });
  try {
    await navigateTo(page, `/session/${sessionId}`);
    await invoke(page, "start_debug_session", { sessionId });
    await use(sessionId);
  } finally {
    await cleanupSession(page, sessionId);
  }
}
