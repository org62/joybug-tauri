import { test, expect, navigateTo, type Page } from '../helpers/test-fixtures';
import { cleanupSession, clickWindowsMenuItem, closeWindow, createAndStartSession, debuggeeArch, fixtureExe, goToWindow, invoke, rowAddress } from '../helpers/session-helpers';
import { configureMinimalStopSettings, restoreDefaultSettings, waitForPaused, waitForStopped, waitForSymbolVa } from '../helpers/wait-helpers';
import { assemblyViewport, refreshUnderPointer } from '../helpers/assembly-viewport';
import { ASM_PANEL, ASM_ROW, SELECTED_ROW } from '../helpers/selectors';
import { gotoVa, openPe, pick } from '../helpers/pe-helpers';
import { IS_WINDOWS } from '../helpers/launch-commands';

const title = 'Disassembly Help';
const poll = { timeout: 15_000, intervals: [50, 100] };
const at = (page: Page, va: bigint) => page.locator(`${ASM_ROW}[data-address="${rowAddress(va)}"]`);

async function reveal(page: Page, address: bigint) {
  await at(page, address).click({ button: 'right' });
  await page.getByRole('menuitem', { name: title, exact: true }).click();
  await expect(page.getByTestId('help-address')).toHaveText(rowAddress(address), poll);
}

async function sideBySide(page: Page) {
  const panel = page.getByTestId('disassembly-help');
  await expect(panel).toBeVisible(poll);
  await expect(async () => {
    const listing = await page.locator(ASM_PANEL).boundingBox();
    const help = await panel.boundingBox();
    expect(listing && help && listing.width > 0 && help.width > 0 && listing.x + listing.width <= help.x + 1).toBe(true);
    expect(await panel.evaluate(el => Array.from(el.querySelectorAll('[data-slot="scroll-area-viewport"], [data-slot="panel-toolbar"]'))
      .every(child => child.scrollWidth <= child.clientWidth + 1))).toBe(true);
  }).toPass(poll);
}

test.describe(title, () => {
  test('debugger follows the displayed bytes through a patch, invalid row and restart', async ({ tauriPage: page }) => {
    await configureMinimalStopSettings(page);
    const sessionId = await createAndStartSession(page, 'Instruction help', `"${fixtureExe('hello_c')}" help`);
    const panel = page.getByTestId('disassembly-help');
    const address = page.getByTestId('help-address');
    try {
      await waitForPaused(page, sessionId);
      const arch = await debuggeeArch(page, sessionId);
      const marker = BigInt(await waitForSymbolVa(page, sessionId, 'hello_c', 'hello_c_marker'));
      await clickWindowsMenuItem(page, 'Code', title);
      await expect(address).toBeVisible(poll);
      await closeWindow(page, title);
      await goToWindow(page, title);
      await gotoVa(page, rowAddress(marker));
      await expect(at(page, marker)).toHaveAttribute('data-highlight', 'selected', poll);
      await expect(address).toHaveText(rowAddress(marker), poll);
      await expect(page.getByTestId('help-arch')).toHaveText(arch === 'Arm64' ? 'ARM64' : 'x64');
      const other = (await assemblyViewport(page))!.rows.find(row => row.address > marker)!;
      await at(page, other.address).click();
      await expect(address).toHaveText(rowAddress(other.address), poll);
      await at(page, marker).hover();
      await expect(address).toHaveText(rowAddress(other.address));
      await at(page, marker).click();
      await expect(address).toHaveText(rowAddress(marker), poll);
      const write = async (data: number[]) => {
        await invoke(page, 'request_memory_write', { sessionId, address: Number(marker), data });
        await refreshUnderPointer(page);
        await expect(address).toHaveText(rowAddress(marker), poll);
      };
      await write(arch === 'Arm64' ? [0x20, 4, 0, 0x91] : [0x48, 0x83, 0x44, 0x8b, 0x10, 7]);
      await expect(page.getByTestId('help-summary')).toContainText(/add|sum/i, poll);
      const encoding = page.getByTestId('help-encoding');
      await expect(encoding).toContainText(arch === 'Arm64' ? '0x91000420' : 'RCX × 4', poll);
      if (arch === 'X64') {
        for (const label of ['REX', 'ModR/M', 'SIB', 'Displacement', 'Immediate']) await expect(encoding).toContainText(label);
      }
      await sideBySide(page);
      await page.screenshot('e2e/results/disassembly-help.png');
      await write(arch === 'Arm64' ? [0, 0, 0, 0] : [6]);
      await expect(panel).toContainText('Undecodable instruction', poll);
      await expect(encoding).toHaveCount(0);
      await expect(panel).toContainText(arch === 'Arm64' ? '00' : '06');
      await invoke(page, 'restart_debug_session', { sessionId });
      await waitForPaused(page, sessionId);
      const session = await invoke(page, 'get_debug_session', { sessionId });
      await expect(address).toHaveText(rowAddress(BigInt(session.stop_address)), poll);
      await expect(panel).not.toContainText('Undecodable instruction');
      await invoke(page, 'stop_debug_session', { sessionId });
      await waitForStopped(page, sessionId);
      await expect(address).toHaveCount(0, poll);
      await panel.getByPlaceholder('Mnemonic').fill('add');
      await expect(panel).toContainText('Reference forms · add', poll);
    } finally {
      if (await panel.isVisible()) await closeWindow(page, title);
      await cleanupSession(page, sessionId);
      await restoreDefaultSettings(page);
    }
  });

  test('image viewer follows clicks, not hover or scroll, and supports lookup, reveal and document replacement', async ({ tauriPage: page }) => {
    await navigateTo(page, '/pe');
    const panel = page.getByTestId('disassembly-help');
    const input = panel.getByPlaceholder('Mnemonic');
    const tab = page.locator('.dock-tab', { hasText: /^Disassembly Help$/ });
    const address = page.getByTestId('help-address');
    await page.getByRole('main').getByRole('button', { name: 'Windows', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: title, exact: true }).click();
    await page.keyboard.press('Escape');
    try {
      await input.fill('cdqe');
      await expect(panel).toContainText('Reference forms · cdqe', poll);
      await pick(page, 'help-arch', 'x86');
      await expect(panel).toContainText('No reference for cdqe on x86', poll);
      const file = fixtureExe('hello_c');
      const summary = await invoke(page, 'pe_open', { path: file, base: null, pdbPath: null });
      await invoke(page, 'pe_close', { path: file });
      const entry = BigInt(summary.base) + BigInt(summary.info.nt_headers.OptionalHeader.AddressOfEntryPoint);
      await openPe(page, file);
      await tab.click();
      await expect(address).toHaveText(rowAddress(entry), poll);
      await sideBySide(page);
      const rows = (await assemblyViewport(page))!.rows;
      const { address: a } = rows[3], { address: b } = rows[5];
      await at(page, a).click();
      await expect(address).toHaveText(rowAddress(a), poll);
      await at(page, b).hover();
      await expect(page.locator(SELECTED_ROW)).toHaveAttribute('data-address', rowAddress(a));
      await expect(address).toHaveText(rowAddress(a));
      await at(page, b).click();
      await expect(address).toHaveText(rowAddress(b), poll);
      await input.fill('b.eq');
      await pick(page, 'help-arch', 'ARM64');
      await expect(panel).toContainText(/condition/i, poll);
      await at(page, a).click();
      await expect(input).toHaveValue('b.eq');
      await expect(address).toHaveCount(0);
      await panel.getByRole('button', { name: 'Follow disassembly' }).click();
      await expect(address).toHaveText(rowAddress(a), poll);
      await input.fill('nop');
      await reveal(page, b);
      await expect(input).toHaveValue('');
      await closeWindow(page, title);
      await reveal(page, a);
      await sideBySide(page);

      // Use a fixed point in the address column and observe the actual row under it.
      const vp = (await assemblyViewport(page))!;
      const box = (await at(page, b).boundingBox())!;
      const x = Math.round(vp.x - 60), y = Math.round(box.y + box.height / 2);
      await page.mouse.move(x, y);
      await expect(address).toHaveText(rowAddress(a));
      await page.mouse.wheel(0, 72);
      await expect(async () => {
        const pointed = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-address]')?.dataset.address, { x, y });
        expect(pointed && BigInt(pointed) > b).toBe(true);
      }).toPass(poll);
      await expect(address).toHaveText(rowAddress(a));
      const delta = 0x10000000n;
      await navigateTo(page, `/pe?path=${encodeURIComponent(file)}&base=${rowAddress(BigInt(summary.base) + delta)}`);
      await expect(at(page, entry + delta)).toBeVisible(poll);
      await tab.click();
      await expect(address).toHaveText(rowAddress(entry + delta), poll);
      const next = fixtureExe(IS_WINDOWS ? 'hello_c32' : 'echo_c');
      await openPe(page, next);
      await tab.click();
      await expect(address).toBeVisible(poll);
      await expect(address).not.toHaveText(rowAddress(entry + delta), poll);
      if (IS_WINDOWS) {
        await expect(page.getByTestId('help-arch')).toHaveText('x86', poll);
        await expect(page.getByTestId('help-encoding')).toContainText('Opcode', poll);
      }
    } finally {
      if (await panel.isVisible()) await closeWindow(page, title);
    }
  });
});
