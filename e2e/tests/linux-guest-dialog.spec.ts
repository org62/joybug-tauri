import { randomBytes, randomUUID } from "node:crypto";
import { test, expect, navigateTo } from "../helpers/test-fixtures";
import { chooseLinuxGuest, findSessionById, invoke, openCreateProcessDialog } from "../helpers/session-helpers";
import type { LinuxGuest } from "../../src/lib/linuxGuest";

test.describe("Managed guest launch dialog", () => {
  test("a source build without a helper explains how to enable guest launch", async ({ tauriPage: page }) => {
    const platform = await invoke(page, "get_platform_info");
    test.skip(!platform.features.docker || platform.linux_guest_unavailable === null, "Requires a supported desktop built without the payload");
    await navigateTo(page, "/debugger");
    await openCreateProcessDialog(page);
    await page.getByRole("tab", { name: "Docker", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("status")).toContainText("JOYBUG_LINUX_GUEST_PAYLOAD");
    await expect(dialog.getByRole("combobox", { name: "Docker container" })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Create & Start" })).toBeDisabled();
    await dialog.getByRole("button", { name: "Cancel" }).click();
  });

  for (const [provider, tab, label, variable] of [
    ["docker", "Docker", "Docker container", "JOYBUG_E2E_DOCKER_CONTAINER"],
    ["wsl", "WSL", "WSL distribution", "JOYBUG_E2E_WSL_DISTRO"],
  ] as const) {
    test(`${tab}: require explicit selection and retain an unavailable saved identity`, async ({ tauriPage: page }) => {
      const designated = process.env[variable];
      test.skip(designated === undefined, `Set ${variable} to the test-owned target`);
      if (!designated || (provider === "docker" && !/^[0-9a-f]{64}$/.test(designated))) {
        throw new Error(`Invalid ${variable}: supply the exact distro name or full container ID`);
      }
      const token = randomUUID();
      await navigateTo(page, "/debugger");
      await openCreateProcessDialog(page);
      const dialog = page.getByRole("dialog");
      const command = dialog.locator("#launchCommand");
      await command.fill(`desktop-draft-${token}`);
      await dialog.getByRole("tab", { name: tab, exact: true }).click();
      await expect(command).toHaveValue("/bin/echo hello");
      await expect(dialog.locator('[title="Browse for executable"]')).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: "ETW capture" })).toHaveCount(0);
      const combo = dialog.getByRole("combobox", { name: label });
      const create = dialog.getByRole("button", { name: "Create Session", exact: true });
      await expect(combo).toBeEnabled({ timeout: 30_000 });
      await expect(create).toBeDisabled(); // discovery must not select the first result
      await dialog.getByRole("tab", { name: "Local", exact: true }).click();
      await expect(command).toHaveValue(`desktop-draft-${token}`);
      await dialog.getByRole("tab", { name: tab, exact: true }).click();
      await chooseLinuxGuest(page, provider, designated);
      await command.fill(" ");
      await expect(create).toBeDisabled();
      const launch = `/bin/echo ${token}`;
      await command.fill(launch);
      await dialog.getByRole("button", { name: "Working directory" }).click();
      await expect(dialog.locator('[title="Browse for working directory"]')).toHaveCount(0);
      const cwd = `/tmp/path with spaces ${token} `;
      await dialog.locator("#workingDirectory").fill(cwd);
      await dialog.getByRole("button", { name: "Environment variables" }).click();
      await dialog.locator("#environment").fill("SPACES=  a=b  ");
      await create.click();
      await expect(dialog).toHaveCount(0);
      const session = (await invoke(page, "get_debug_sessions")).find((s: { launch_command: string }) => s.launch_command === launch);
      expect(session.working_directory).toBe(cwd);
      expect(session.environment).toEqual([["SPACES", "  a=b  "]]);
      const target: LinuxGuest = session.linux_guest;
      expect(target.kind === "docker" ? target.container_id : target.distribution).toBe(designated);

      // Save the identity of a now-absent environment. No launch, lookup by
      // name, or changes to real containers/distros are needed to test Edit.
      const missing: LinuxGuest = target.kind === "docker"
        ? { ...target, container_id: randomBytes(32).toString("hex") } // same name as the live replacement
        : { kind: "wsl", distribution: `joybug-absent-${token}` };
      await invoke(page, "update_debug_session", {
        sessionId: session.id, name: session.name, serverUrl: "", launchCommand: launch, workingDirectory: cwd,
        environment: session.environment, isLocalRun: false, attachPid: null, linuxGuest: missing,
      });
      const card = page.locator(`[data-session-id="${session.id}"]`);
      // Same Docker name, different ID: wait for the updated identity, not the label.
      await expect(card).toContainText(missing.kind === "docker" ? missing.container_id.slice(0, 12) : missing.distribution);
      await card.getByRole("button", { name: "Edit", exact: true }).click();
      await expect(combo).toContainText("unavailable", { timeout: 30_000 });
      await dialog.getByRole("button", { name: "Update Session" }).click();
      await expect(dialog).toHaveCount(0);
      expect((await findSessionById(page, session.id)).linux_guest).toEqual(missing);
      await card.getByRole("button", { name: "Edit", exact: true }).click();
      await chooseLinuxGuest(page, provider, designated);
      await dialog.getByRole("button", { name: "Update Session" }).click();
      await expect(dialog).toHaveCount(0);
      expect((await findSessionById(page, session.id)).linux_guest).toEqual(target);
    });
  }
});
