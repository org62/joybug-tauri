import { browser } from '@wdio/globals';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { LinuxGuest } from '../../src/lib/linuxGuest';
import { expect, navigateTo, test, type Page } from '../helpers/test-fixtures';
import { chooseLinuxGuest, cleanupSession, closeWindow, createAndStartSession, fixtureExe, goToWindow, invoke, moduleBase, openCreateProcessDialog } from '../helpers/session-helpers';
import { getCapturedEvents, installEventCapture } from '../helpers/event-helpers';
import { configureMinimalStopSettings, continueSession, stepAndWaitForNewPc, waitForPauseOn, waitForStatus, waitForSymbolVa } from '../helpers/wait-helpers';
import { PC_ROW, PSEUDOCODE_FUNCTION, PSEUDOCODE_PC_ROW, PSEUDOCODE_ROW } from '../helpers/selectors';

const poll = { timeout: 30_000, intervals: [50, 100, 250] };
const fixtures = new URL('../fixtures/src/', import.meta.url);
const command = './hello_c --single-thread';

// Discovery performs the same local-context checks as Start. Never choose a
// container by name, use the default distro, or add tracing privileges in a test.
async function designated(page: Page, kind: LinuxGuest['kind'], identity: string): Promise<LinuxGuest> {
  const targets: LinuxGuest[] = await invoke(page, 'list_linux_guests', { provider: kind });
  const target = targets.find(t => t.kind === kind && (t.kind === 'docker' ? t.container_id : t.distribution) === identity);
  if (!target) throw new Error(`Designated ${kind} environment not available: ${identity}`);
  return target;
}

function exec(guest: LinuxGuest, argv: string[], input?: Buffer | string): string {
  const [bin, prefix] = guest.kind === 'docker'
    ? ['docker', ['--context', guest.context, 'exec', '-i', guest.container_id]] as const
    : [path.join(process.env.SystemRoot!, 'System32', 'wsl.exe'), ['--distribution', guest.distribution, '--cd', '~', '--exec']] as const;
  return execFileSync(bin, [...prefix, ...argv], { input, timeout: 45_000, encoding: 'utf8', windowsHide: true });
}

async function inGuestDir(guest: LinuxGuest, body: (dir: string) => Promise<void>) {
  const dir = `/tmp/joybug-e2e-${randomUUID()}`;
  exec(guest, ['/bin/sh', '-ec', 'umask 077; mkdir "$1"', 'fixture', dir]);
  try { await body(dir); }
  finally {
    exec(guest, ['/bin/sh', '-ec', 'cd "$1"; rm -f hello_c.c hello_c portable.h detached reload.c reload inspect.so next.so fork_guest fork-complete; cd /; rmdir "$1"', 'cleanup', dir]);
  }
}

function compile(guest: LinuxGuest, dir: string, source: string, debugDir?: string) {
  for (const [file, data] of [['hello_c.c', source], ['portable.h', readFileSync(new URL('portable.h', fixtures), 'utf8')]]) {
    exec(guest, ['/bin/sh', '-ec', 'cat > "$1"', 'write-fixture', `${dir}/${file}`], data);
  }
  // Deliberately non-PIE: the rebuilt fixture will reuse exactly the old base.
  const flags = debugDir === undefined ? [] : [`-fdebug-prefix-map=${dir}=${debugDir}`];
  exec(guest, ['/bin/sh', '-ec', 'cd "$1"; shift; exec cc -g -O0 -fno-omit-frame-pointer -no-pie -pthread "$@" hello_c.c -ldl -o hello_c', 'build-fixture', dir, ...flags]);
}

async function start(page: Page, guest: LinuxGuest, dir: string, cmd: string, env?: string): Promise<string> {
  await navigateTo(page, '/debugger');
  await openCreateProcessDialog(page);
  const dlg = page.getByRole('dialog');
  await dlg.getByRole('tab', { name: guest.kind === 'docker' ? 'Docker' : 'WSL', exact: true }).click();
  await chooseLinuxGuest(page, guest.kind, guest.kind === 'docker' ? guest.container_id : guest.distribution);
  await dlg.locator('#launchCommand').fill(cmd);
  await dlg.getByRole('button', { name: 'Working directory', exact: true }).click();
  await dlg.locator('#workingDirectory').fill(dir);
  if (env !== undefined) {
    await dlg.getByRole('button', { name: 'Environment variables', exact: true }).click();
    await dlg.locator('#environment').fill(env);
  }
  await dlg.getByRole('button', { name: 'Create & Start' }).click();
  await page.waitForURL(/\/session\/[^/]+$/);
  return new URL(await page.url()).pathname.split('/').pop()!;
}

async function hitCompute(page: Page, sessionId: string, first: boolean) {
  const va = await waitForSymbolVa(page, sessionId, 'hello_c', 'compute');
  if (first) await invoke(page, 'add_module_breakpoint', { sessionId, moduleName: 'hello_c', target: { kind: 'symbol', name: 'compute' } });
  await expect(async () => {
    const s = await invoke(page, 'get_debug_session', { sessionId });
    expect(s.breakpoints.some((b: { is_active: boolean; address: number }) => b.is_active && BigInt(b.address) === BigInt(va))).toBe(true);
  }).toPass(poll);
  await continueSession(page, sessionId);
  const hit = await waitForPauseOn(page, sessionId, 'Breakpoint');
  expect(BigInt(hit.address)).toBe(BigInt(va));
}

/** A click publishes passive Source navigation even when no Source tab is
 * mounted. Leave a real desktop instruction pending across a SPA route change. */
async function leavePriorSourceSelection(page: Page): Promise<string> {
  const id = await createAndStartSession(page, 'Previous source target', `"${fixtureExe('hello_c')}" --single-thread`);
  try {
    await waitForPauseOn(page, id, 'InitialBreakpoint');
    if (await page.locator('.dock-tab', { hasText: /^Source$/ }).count()) await closeWindow(page, 'Source');
    await goToWindow(page, 'Disassembly');
    await expect(page.getByTestId('source-panel')).toHaveCount(0);
    const row = page.locator(PC_ROW).first();
    await expect(row).toBeVisible(poll);
    const address = await row.getAttribute('data-address');
    if (!address) throw new Error('Desktop PC row has no address');
    await row.click();
    return address;
  } finally { await cleanupSession(page, id); }
}

// Check the actual lease directory of this target, not a before/after glob in
// a borrowed environment which may contain other, concurrent Joybug runs.
function ownerDirectory(guest: LinuxGuest, pid: number): string {
  const cmdline = exec(guest, ['/bin/sh', '-ec', 'tid=$(awk \'$1 == "TracerPid:" {print $2}\' /proc/"$1"/status); cat /proc/"$tid"/cmdline', 'lease', String(pid)]).split('\0');
  const index = cmdline.indexOf('--guest-serve');
  expect(index).toBeGreaterThan(0);
  const socketDir = cmdline[index + 1];
  expect(socketDir).toMatch(/^\/tmp\/joybug-[0-9a-f-]+\/server$/);
  return path.posix.dirname(socketDir);
}

function exists(guest: LinuxGuest, pathname: string) {
  return exec(guest, ['/bin/sh', '-ec', 'if test -e "$1"; then printf yes; else printf no; fi', 'exists', pathname]) === 'yes';
}

for (const [kind, variable] of [['docker', 'JOYBUG_E2E_DOCKER_CONTAINER'], ['wsl', 'JOYBUG_E2E_WSL_DISTRO']] as const) {
  test.describe(`Managed Linux launch: ${kind}`, () => {
    const id = process.env[variable];
    test.skip(id === undefined, `set ${variable} to a designated test environment`);

    test('debugs guest ELF and DWARF; restores the selector, not a stale image or process', async ({ tauriPage: page }) => {
      test.setTimeout(240_000);
      const guest = await designated(page, kind, id!);
      const hostDir = mkdtempSync(path.join(tmpdir(), 'joybug-decoy-'));
      try {
        writeFileSync(path.join(hostDir, 'hello_c.c'), 'NOT_THE_GUEST_SOURCE\n');
        await inGuestDir(guest, async dir => {
          const source = readFileSync(new URL('hello_c.c', fixtures), 'utf8');
          compile(guest, dir, source);
          await configureMinimalStopSettings(page);
          const priorAddress = await leavePriorSourceSelection(page);
          await installEventCapture(page, ['source-line-resolved']);
          let sessionId = await start(page, guest, dir, command);
          try {
            const event = await waitForPauseOn(page, sessionId, 'InitialBreakpoint');
            expect(event.context.arch).toBe('X64');
            const base = await moduleBase(page, sessionId, `${dir}/hello_c`);
            expect(base).toBeTruthy();
            const rip = BigInt(event.context.rip);
            expect(rip).toBeGreaterThan(BigInt(base!));
            const magic = await invoke(page, 'read_memory_sync', { sessionId, address: base, size: 4 });
            expect(magic).toEqual([0x7f, 0x45, 0x4c, 0x46]);
            await goToWindow(page, 'Handles');
            await expect(page.getByTestId('handles-handle-toggle')).toContainText('File Descriptors');
            await expect(page.getByTestId('handles-handle-row').first()).toContainText(/O_(RDONLY|WRONLY|RDWR)/);
            await page.keyboard.press('Control+k');
            await page.getByPlaceholder('Type a command or search...').fill('ETW Events');
            await expect(page.getByRole('option').filter({ hasText: 'Go to ETW Events' })).toHaveCount(0);
            await page.keyboard.press('Escape');
            await hitCompute(page, sessionId, true);
            const guestPc = BigInt(await stepAndWaitForNewPc(page, sessionId, 'step_in_debug_session'));
            expect(guestPc).not.toBe(BigInt(priorAddress));
            await goToWindow(page, 'Source');
            try {
              await expect(page.getByTestId('source-panel').getByText('acc += i * 2;', { exact: false }).last()).toBeVisible(poll);
            } catch (cause) {
              // finally stops the process before WDIO saves its normal snapshot.
              const panel = await page.getByTestId('source-panel').innerText();
              const replies = await getCapturedEvents(page, 'source-line-resolved');
              throw new Error(`${cause}\nSource panel before cleanup:\n${panel}\nGuest PC ${guestPc.toString(16)}, prior ${priorAddress}, replies ${JSON.stringify(replies)}`);
            }
            await goToWindow(page, 'Pseudocode');
            await expect(page.locator(PSEUDOCODE_FUNCTION)).toHaveText('compute', poll);
            await expect(page.locator(PSEUDOCODE_PC_ROW)).toHaveCount(1, poll);
            await expect.poll(async () => (await page.locator(PSEUDOCODE_ROW).allTextContents()).join('\n'), poll).toContain('above_threshold');
            const replies = (await getCapturedEvents(page, 'source-line-resolved')).filter(r => r.session_id === sessionId);
            expect(replies.some(r => BigInt(r.address) === guestPc && r.info?.file_path.endsWith('/hello_c.c'))).toBe(true);
            expect(replies.some(r => BigInt(r.address) === BigInt(priorAddress))).toBe(false);
            // A clean result is distinct from a missing original image. Filter
            // out runtime linker breakpoints in other modules, if present.
            await goToWindow(page, 'Image Patches');
            await page.getByPlaceholder('Filter by address or symbol').fill('hello_c');
            await expect(page.getByText(/^(No image patches|No matches)$/).last()).toBeVisible(poll);

            const ownedDir = ownerDirectory(guest, event.process_id);
            await invoke(page, 'stop_debug_session', { sessionId });
            await waitForStatus(page, sessionId, 'Stopped');
            await expect.poll(() => exists(guest, ownedDir), poll).toBe(false);
            expect(exists(guest, `/proc/${event.process_id}`)).toBe(false);
            await navigateTo(page, '/debugger');
            await page.locator(`[data-session-id="${sessionId}"]`).getByRole('button', { name: 'Edit' }).click();
            await page.getByRole('button', { name: 'Environment variables', exact: true }).click();
            await page.locator('#environment').fill('JOYBUG_GUEST_TEST=yes');
            await page.getByRole('button', { name: 'Update Session' }).click();
            await expect(page.getByRole('dialog')).toHaveCount(0);

            const missingGuestDir = hostDir.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '');
            compile(guest, dir, source.replace(/above_threshold/g, 'above_rebuilt_threshold'), missingGuestDir);
            await browser.reloadSession();
            await navigateTo(page, '/debugger');
            const cards = page.locator('[data-session-id]').filter({ hasText: command });
            await expect(cards).toHaveCount(1, poll);
            const restored = (await cards.getAttribute('data-session-id'))!;
            expect(restored).not.toBe(sessionId);
            sessionId = restored;
            const s = await invoke(page, 'get_debug_session', { sessionId });
            expect(s.linux_guest).toEqual(guest);
            expect(s.working_directory).toBe(dir);
            expect(s.environment).toEqual([['JOYBUG_GUEST_TEST', 'yes']]);
            expect(s.status).toBe('Stopped');
            expect(s.current_event).toBeNull();
            expect(s.server_url).toBe('');
            await invoke(page, 'start_debug_session', { sessionId });
            await navigateTo(page, `/session/${sessionId}`);
            await waitForPauseOn(page, sessionId, 'InitialBreakpoint');
            expect(await moduleBase(page, sessionId, `${dir}/hello_c`)).toBe(base);
            await hitCompute(page, sessionId, false);
            await goToWindow(page, 'Source');
            await expect(page.getByRole('button', { name: /Locate/ }).first()).toBeVisible(poll);
            await expect(page.getByText('NOT_THE_GUEST_SOURCE')).toHaveCount(0);
            await goToWindow(page, 'Pseudocode');
            await expect(page.locator(PSEUDOCODE_FUNCTION)).toHaveText('compute', poll);
            await expect.poll(async () => (await page.locator(PSEUDOCODE_ROW).allTextContents()).join('\n'), poll).toContain('above_rebuilt_threshold');
          } finally { await cleanupSession(page, sessionId); }
        });
      } finally { rmSync(hostDir, { recursive: true, force: true }); }
    });

    test('a pinned pseudocode view discards an unloaded image and follows its same-base replacement', async ({ tauriPage: page }) => {
      test.setTimeout(180_000);
      const guest = await designated(page, kind, id!);
      await inGuestDir(guest, async dir => {
        exec(guest, ['/bin/sh', '-ec', `cd "$1"
          cat > reload.c
          cc -g -O0 -no-pie reload.c -ldl -o reload
          cc -g -O0 -fPIC -shared -DLEAF=old_leaf reload.c -o inspect.so
          cc -g -O0 -fPIC -shared -DLEAF=new_leaf reload.c -o next.so`, 'fixture', dir],
          readFileSync(new URL('linux_guest_reload.c', fixtures)));
        await configureMinimalStopSettings(page);
        const sessionId = await start(page, guest, dir, './reload');
        try {
          await waitForPauseOn(page, sessionId, 'InitialBreakpoint');
          const arm = async (moduleName: string, name: string) => {
            await invoke(page, 'add_module_breakpoint', { sessionId, moduleName, target: { kind: 'symbol', name } });
            let va = 0;
            await expect(async () => {
              const s = await invoke(page, 'get_debug_session', { sessionId });
              va = s.breakpoints.find((b: { module_target?: {name?: string}; is_active: boolean }) =>
                b.is_active && b.module_target?.name === name)?.address;
              expect(va).toBeTruthy();
            }).toPass(poll);
            return va;
          };
          const runTo = async (va: number) => {
            await continueSession(page, sessionId);
            await expect(async () => {
              const s = await invoke(page, 'get_debug_session', { sessionId });
              expect(s.status).toBe('Paused');
              expect(s.current_event?.address).toBe(va);
            }).toPass(poll);
          };
          const first = await arm('reload', 'first_ready');
          const gap = await arm('reload', 'unloaded');
          const second = await arm('reload', 'second_ready');
          await runTo(first);
          const base = await moduleBase(page, sessionId, '/inspect.so');
          expect(base).toBeTruthy();
          await runTo(await arm('inspect.so', 'inspected'));
          await goToWindow(page, 'Pseudocode');
          const text = () => page.locator(PSEUDOCODE_ROW).allTextContents().then(rows => rows.join('\n'));
          await expect.poll(text, poll).toContain('old_leaf');
          await page.locator('#pseudocode-follow-pc').click();
          await runTo(gap);
          await expect(page.locator(PSEUDOCODE_FUNCTION)).toHaveText('No function', poll);
          await expect(page.locator(PSEUDOCODE_ROW)).toHaveCount(0);
          await runTo(second);
          expect(await moduleBase(page, sessionId, '/inspect.so')).toBe(base);
          await expect.poll(text, poll).toContain('new_leaf');
          expect(await text()).not.toContain('old_leaf');
        } finally { await cleanupSession(page, sessionId); }
      });
    });

    test('running guests accept new named intents but not changes to existing traps', async ({ tauriPage: page }) => {
      test.setTimeout(120_000);
      const guest = await designated(page, kind, id!);
      await inGuestDir(guest, async dir => {
        await configureMinimalStopSettings(page);
        const sessionId = await start(page, guest, dir, '/bin/sleep 300');
        try {
          await waitForPauseOn(page, sessionId, 'InitialBreakpoint');
          await goToWindow(page, 'Breakpoints');
          await continueSession(page, sessionId);
          await waitForStatus(page, sessionId, 'Running');
          await page.getByRole('button', { name: 'Add module breakpoint', exact: true }).click();
          const dialog = page.getByRole('dialog');
          await dialog.getByLabel('Module', { exact: true }).fill('fixture.so');
          await dialog.getByLabel('Symbol', { exact: true }).fill('late');
          await dialog.getByRole('button', { name: 'Add', exact: true }).click();
          const row = page.getByTestId('breakpoint-row').filter({ hasText: 'fixture.so!late' });
          const remove = row.locator('button[title="Remove breakpoint"]');
          await expect(row).toContainText('Pending');
          await expect(remove).toBeDisabled();
          await expect(row.locator('button[title="Enabled (pending)"]')).toBeDisabled();
          await expect(page.getByTestId('breakpoints-remove-all')).toBeDisabled();
          await row.click({ button: 'right' });
          const item = (name: string) => page.getByRole('menuitem', { name, exact: true });
          for (const name of ['Disable', 'Remove', 'Retry binding']) await expect(item(name)).toBeDisabled();
          await item('Set Group').click();
          await expect(page.locator('button[title="Disable group"]')).toBeDisabled();
          await expect(page.locator('button[title="Remove group"]')).toBeDisabled();
          await invoke(page, 'pause_debug_session', { sessionId });
          await waitForStatus(page, sessionId, 'Paused');
          await expect(remove).toBeEnabled();
          await expect(page.locator('button[title="Disable group"]')).toBeEnabled();
          await invoke(page, 'stop_debug_session', { sessionId });
          await waitForStatus(page, sessionId, 'Stopped');
          await expect(remove).toBeEnabled();
        } finally { await cleanupSession(page, sessionId); }
      });
    });

    test('automatically detaches before fork and lets the program reap its child', async ({ tauriPage: page }) => {
      test.setTimeout(120_000);
      const guest = await designated(page, kind, id!);
      await inGuestDir(guest, async dir => {
        exec(guest, ['cc', '-g', '-O0', '-x', 'c', '-', '-o', `${dir}/fork_guest`],
          readFileSync(new URL('linux_guest_fork.c', fixtures)));
        // Docker may already install a filter. Compare to an ordinary exec in
        // this guest, not to the desktop or an assumption of no sandbox.
        const policy = exec(guest, ['awk', 'BEGIN{m=-1; f=-1} $1=="Seccomp:"{m=$2} $1=="Seccomp_filters:"{f=$2} END{print m,f}', '/proc/self/status']).trim();
        expect(policy).toMatch(/^-?\d+ -?\d+$/);
        await configureMinimalStopSettings(page);
        const sessionId = await start(page, guest, dir, `./fork_guest ${policy}`);
        try {
          const paused = await waitForPauseOn(page, sessionId, 'InitialBreakpoint');
          const lease = ownerDirectory(guest, paused.process_id);
          await continueSession(page, sessionId);
          await waitForStatus(page, sessionId, 'Stopped');
          await navigateTo(page, '/logs');
          const notice = page.getByTestId('log-row').filter({ hasText: `Automatically detached from PID ${paused.process_id}:` }).first();
          await expect(notice).toBeVisible(poll);
          await expect(notice).toContainText(/process creation/i);
          await expect(notice).toContainText(/\b(?:fork|clone3?)\b/i);
          await expect.poll(() => exists(guest, `${dir}/fork-complete`), poll).toBe(true);
          await expect.poll(() => exists(guest, lease), poll).toBe(false);
        } finally {
          await cleanupSession(page, sessionId);
          await navigateTo(page, '/');
        }
      });
    });

    test('stop and detach affect only their own launch; guest env and cwd survive the relay', async ({ tauriPage: page }) => {
      test.setTimeout(150_000);
      const guest = await designated(page, kind, id!);
      await inGuestDir(guest, async dir => {
        compile(guest, dir, readFileSync(new URL('hello_c.c', fixtures), 'utf8'));
        await configureMinimalStopSettings(page, { stop_on_process_exit: true });
        const a = await start(page, guest, dir, command);
        let b: string | undefined;
        try {
          const aStop = await waitForPauseOn(page, a, 'InitialBreakpoint');
          const aDir = ownerDirectory(guest, aStop.process_id);
          const shell = `/bin/sh -c 'test "$JOYBUG_GUEST_TEST" = yes && test -f ./hello_c && printf done > detached'`;
          b = await start(page, guest, dir, shell, 'JOYBUG_GUEST_TEST=yes');
          const bStop = await waitForPauseOn(page, b, 'InitialBreakpoint');
          const bDir = ownerDirectory(guest, bStop.process_id);
          expect(bDir).not.toBe(aDir);
          await invoke(page, 'stop_debug_session', { sessionId: a });
          await waitForStatus(page, a, 'Stopped');
          await expect.poll(() => exists(guest, aDir), poll).toBe(false);
          expect(exists(guest, `/proc/${aStop.process_id}`)).toBe(false);
          const stillPaused = await invoke(page, 'get_debug_session', { sessionId: b });
          expect(stillPaused.current_event).toEqual(bStop);
          await invoke(page, 'detach_debug_session', { sessionId: b });
          await waitForStatus(page, b, 'Stopped');
          await expect.poll(() => exists(guest, `${dir}/detached`), poll).toBe(true);
          expect(exec(guest, ['cat', `${dir}/detached`])).toBe('done');
          await expect.poll(() => exists(guest, bDir), poll).toBe(false);
          await invoke(page, 'start_debug_session', { sessionId: b });
          await waitForPauseOn(page, b, 'InitialBreakpoint');
          await continueSession(page, b);
          const exit = await waitForPauseOn(page, b, 'ProcessExited');
          expect(exit.details).toMatch(/\b0x0+\b/i);
          await continueSession(page, b);
          await waitForStatus(page, b, 'Stopped');
        } finally {
          if (b) await cleanupSession(page, b);
          await cleanupSession(page, a);
        }
      });
    });
  });
}
