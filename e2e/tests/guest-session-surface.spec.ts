import { test, expect, navigateTo } from "../helpers/test-fixtures";
import { cleanupSession, goToWindow, invoke } from "../helpers/session-helpers";

// Saved records resolve the target even while Stopped: this test does not probe
// a CLI, start a guest, or use a real container. Exercise both a fresh and a
// stale persisted layout (including after switching back to a desktop session).
test("managed records restore only supported tabs without changing desktop layouts", async ({ tauriPage: page }) => {
  const config = { serverUrl: "", launchCommand: "/bin/true", attachPid: null, workingDirectory: null };
  const local = await invoke(page, "create_debug_session", { ...config, name: "Desktop inspection", isLocalRun: true });
  const guest = await invoke(page, "create_debug_session", {
    ...config, name: "Guest inspection", isLocalRun: false,
    linuxGuest: { kind: "docker", context: "default", container_id: "a".repeat(64), container_name: "absent-fixture" },
  });
  try {
    await navigateTo(page, `/session/${local}`);
    const desktop = await invoke(page, "get_platform_info");
    await goToWindow(page, desktop.os === "windows" ? "PE Viewer" : "ELF Viewer");
    await goToWindow(page, "User Patches");
    await navigateTo(page, "/debugger");
    await page.evaluate(() => {
      for (const suffix of ["tabs", "layout"]) {
        const value = localStorage.getItem(`session-debugger-dock.${suffix}`);
        if (!value) throw new Error(`Missing desktop ${suffix}`);
        localStorage.setItem(`session-linux-guest-dock.${suffix}`, value);
      }
    });
    await navigateTo(page, `/session/${guest}`);
    await expect(page.locator('[data-session-status="Stopped"]')).toBeVisible();
    await expect(page.locator(".dock-tab", { hasText: /^User Patches$/ })).toHaveCount(0);
    await expect(page.locator(".dock-tab", { hasText: /^ELF Viewer$/ })).toBeVisible();
    await expect(page.locator(".dock-tab", { hasText: /^PE Viewer$/ })).toHaveCount(0);
    await goToWindow(page, "ELF Viewer");
    await goToWindow(page, "Types");
    await expect(page.getByRole("button", { name: "TEB", exact: true })).toHaveCount(0);
    await goToWindow(page, "Breakpoints");
    await expect(page.locator('[title="Add breakpoint"]')).toHaveCount(0);
    await page.getByRole("button", { name: "Add module breakpoint", exact: true }).click();
    await expect(page.getByRole("dialog").getByRole("combobox", { name: "Target type" })).toBeDisabled();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await navigateTo(page, `/session/${local}`);
    await expect(page.locator(".dock-tab", { hasText: /^User Patches$/ })).toBeVisible();
  } finally {
    await cleanupSession(page, guest);
    await cleanupSession(page, local);
  }
});
