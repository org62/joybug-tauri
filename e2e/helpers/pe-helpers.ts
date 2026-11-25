import { expect } from "./expect";
import type { Page } from "./pw";
import { IMAGE_HEADER_GROUP } from "./launch-commands";
import { navigateTo } from "./app";
import { ASM_PANEL } from "./selectors";

export const activeFile = (page: Page) => page.locator("header button[data-active-file]");

export async function closeActiveFile(page: Page): Promise<void> {
  const close = page.getByRole("main").getByRole("button", { name: "Close file", exact: true });
  await expect(close).toBeEnabled({ timeout: 20_000 });
  await close.click();
}

/** Dispatch the app's seam for native file drops, which WebDriver cannot drive. */
export async function dropFiles(page: Page, paths: string[]): Promise<void> {
  await page.evaluate((p: string[]) => {
    window.dispatchEvent(new CustomEvent("joybug:test-file-drop", { detail: { paths: p } }));
  }, paths);
}

/** Open an image through the standalone viewer's deep link. */
export async function openPe(page: Page, path: string): Promise<void> {
  await navigateTo(page, "/pe?path=" + encodeURIComponent(path));
  await expect(activeFile(page)).toHaveAttribute("title", path, { timeout: 15_000 });
  await expect(page.getByText(IMAGE_HEADER_GROUP, { exact: true }).first()).toBeVisible({ timeout: 15_000 });
}

/** Enter an address in the visible disassembly's Go To box. */
export async function gotoVa(page: Page, va: string) {
  const input = page.locator(`${ASM_PANEL} input`).first();
  await input.fill(va);
  await input.press("Enter");
}

/** A structure-tree leaf row, located by its label. */
export function leaf(page: Page, label: string) {
  return page.locator(`[data-testid="pe-leaf"][data-label="${label}"]`).first();
}

/** The address link of a structure-tree leaf row. */
export function leafLink(page: Page, label: string) {
  return leaf(page, label).locator("button").first();
}

/** Choose an option in one of the PE viewer's selects. */
export async function pick(page: Page, testId: string, option: string | RegExp): Promise<void> {
  await page.getByTestId(testId).click();
  await page.getByRole("option", { name: option, exact: typeof option === "string" }).click();
}
