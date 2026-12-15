import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "../helpers/test-fixtures";
import { IS_WINDOWS } from "../helpers/launch-commands";
import { fixtureExe } from "../helpers/session-helpers";
import { waitForModuleSymbols } from "../helpers/wait-helpers";
import { test, expect } from "../helpers/test-fixtures";
import { createAndStartSession, cleanupSession, closeWindow, invoke, goToWindow, type ModuleData } from "../helpers/session-helpers";
import { expectNtBlockShortcuts } from "../helpers/types-helpers";
import {
  waitForPaused,
  configureMinimalStopSettings,
  restoreDefaultSettings,
} from "../helpers/wait-helpers";

// Minimal shapes of the type-system DTOs we assert on.
interface TypeRef {
  name: string;
  size: number;
  class: { kind: string; index?: number };
}
interface TypeMember {
  name: string;
  offset: number;
  type_ref: TypeRef;
  bit_length: number | null;
}
interface TypeLayout {
  name: string;
  size: number;
  kind: string;
  index: number;
  module_base: string;
  members: TypeMember[];
  source: string;
}
interface CustomTypeDef {
  id: string;
  name: string;
  fields: { name: string; type_expr: string; offset: number | null }[];
  is_union: boolean;
}

/** Poll get_session_type until `name` resolves with a real member list (implies
 *  the module's symbols + type stream are parsed; cold PDB download can be slow). */
async function waitForTypeResolved(
  page: Page,
  sessionId: string,
  name: string,
  minMembers = 10,
): Promise<TypeLayout> {
  let layout: TypeLayout | null = null;
  await expect(async () => {
    layout = (await invoke(page, "get_session_type", {
      sessionId,
      name,
      moduleBase: null,
    })) as TypeLayout | null;
    expect(layout?.members?.length ?? 0).toBeGreaterThanOrEqual(minMembers);
  }).toPass({ timeout: 90_000, intervals: [500, 1000] });
  return layout!;
}

test.describe("Type System", () => {
  test("native TEB and PEB shortcuts ignore same-name custom types", async ({ tauriPage: page }) => {
    test.skip(!IS_WINDOWS, "Windows environment blocks");
    test.setTimeout(120_000);
    await configureMinimalStopSettings(page);
    const ids: string[] = [];
    let sessionId: string | undefined;
    try {
      sessionId = await createAndStartSession(page, "Native NT overlays", `"${fixtureExe("hello_c")}"`);
      await waitForPaused(page, sessionId);
      const modules: ModuleData[] = await invoke(page, "get_session_modules", { sessionId });
      const ntdll = modules.find((m) => /[\\/]system32[\\/]ntdll\.dll$/i.test(m.path));
      const image = modules.find((m) => /[\\/]hello_c\.exe$/i.test(m.path));
      expect(ntdll).toBeTruthy();
      expect(image).toBeTruthy();

      for (const name of ["_TEB", "_PEB"]) {
        const bogus = `Bogus${name}`;
        const saved: CustomTypeDef = await invoke(page, "save_custom_type", {
          def: { id: "", name, fields: [{ name: bogus, type_expr: "u32", offset: 0 }], is_union: false },
        });
        ids.push(saved.id);
        const ordinary: TypeLayout = await invoke(page, "get_session_type", { sessionId, name, moduleBase: null });
        expect(ordinary.source).toBe("custom");
        expect(ordinary.members.map((m) => m.name)).toEqual([bogus]);
      }

      await expectNtBlockShortcuts(page, sessionId, ntdll!, image!, 8);
    } finally {
      for (const id of ids) await invoke(page, "delete_custom_type", { id });
      await closeWindow(page, "Types").catch(() => {});
      if (sessionId) await cleanupSession(page, sessionId);
      await restoreDefaultSettings(page);
    }
  });

  test("reads PDB struct layouts from ntdll and overlays live values", async ({
    tauriPage: page,
  }) => {
    test.skip(!IS_WINDOWS, "ntdll's PDB types");
    // Cold ntdll PDB download can be slow.
    test.setTimeout(120_000);
    await configureMinimalStopSettings(page);

    try {
      const sessionId = await createAndStartSession(page, "Type System");
      await waitForPaused(page, sessionId);

      // Types come from ntdll's PDB.
      const kuser = await waitForTypeResolved(page, sessionId, "_KUSER_SHARED_DATA");

      // _KUSER_SHARED_DATA's declared size is not a stable constant — it grows
      // across Windows releases and differs between the x64 and ARM64 ntdll
      // PDBs — so asserting an exact number just pins the test to whichever
      // build it was written on. Assert the invariants instead: it is a struct,
      // it fits in the single page mapped at 0x7FFE0000, and every member lies
      // inside it. Those only hold if the layout genuinely parsed.
      expect(kuser.kind).toBe("struct");
      expect(kuser.size).toBeLessThanOrEqual(4096);
      for (const m of kuser.members) {
        expect(m.offset + m.type_ref.size).toBeLessThanOrEqual(kuser.size);
      }

      // NtSystemRoot is a fixed part of the KUSER ABI: WCHAR[260] at 0x30.
      // Unlike the total size, this offset has been stable for decades, so it
      // pins the parse to real layout data rather than a plausible-looking stub.
      const ntSystemRoot = kuser.members.find((m) => m.name === "NtSystemRoot");
      expect(ntSystemRoot).toBeTruthy();
      expect(ntSystemRoot!.offset).toBe(0x30);
      expect(ntSystemRoot!.type_ref.size).toBe(520);

      // _PEB: BeingDebugged is an unsigned char at offset 2, and no member should
      // render as an opaque "t#NN" (primitive + function-pointer resolution).
      const peb = (await invoke(page, "get_session_type", {
        sessionId,
        name: "_PEB",
        moduleBase: null,
      })) as TypeLayout;
      const beingDebugged = peb.members.find((m) => m.name === "BeingDebugged");
      expect(beingDebugged).toBeTruthy();
      expect(beingDebugged!.offset).toBe(2);
      expect(beingDebugged!.type_ref.name).toContain("char");
      expect(peb.members.some((m) => m.bit_length != null)).toBeTruthy(); // bitfields
      expect(peb.members.some((m) => /^t#\d+/.test(m.type_ref.name))).toBeFalsy();

      // list_session_types with a filter surfaces the struct.
      const listed = (await invoke(page, "list_session_types", {
        sessionId,
        moduleBase: null,
        filter: "_KUSER_SHARED_DATA",
        maxResults: 50,
      })) as { name: string }[];
      expect(listed.some((t) => t.name === "_KUSER_SHARED_DATA")).toBeTruthy();

      // Nested expansion by index: find a UDT member and resolve it.
      const udtMember = peb.members.find(
        (m) => m.type_ref.class.kind === "udt" && (m.type_ref.class.index ?? 0) > 0,
      );
      if (udtMember) {
        const nested = (await invoke(page, "get_session_type_by_index", {
          sessionId,
          moduleBase: peb.module_base,
          index: udtMember.type_ref.class.index,
        })) as TypeLayout | null;
        expect(nested).toBeTruthy();
      }

      const kuserBytes = (await invoke(page, "read_memory_sync", {
        sessionId,
        address: "0x7FFE0000",
        size: 64,
      })) as number[];
      expect(kuserBytes.length).toBe(64);

      // UI smoke: open the Types tab and overlay KUSER via the quick button.
      // Not in the default layout, so ask for it rather than clicking a tab header.
      await goToWindow(page, "Types");
      await page.getByRole("button", { name: "KUSER" }).first().click();
      await expect(page.getByText("NtSystemRoot", { exact: false }).first()).toBeVisible({
        timeout: 15_000,
      });

      // Changed-value highlighting: a step triggers the pause refresh, which
      // re-reads the overlay; KUSER_SHARED_DATA time fields always advance
      // between two reads, so some member values must get the shared
      // `data-changed` marker (`data-member-value` scopes to the types view).
      await invoke(page, "step_in_debug_session", { sessionId });
      await waitForPaused(page, sessionId);
      await expect(async () => {
        const changedCount = await page.locator("span[data-member-value][data-changed]").count();
        expect(changedCount).toBeGreaterThan(0);
      }).toPass({ timeout: 10_000, intervals: [100, 250] });

      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });

  test("per-thread TEB link overlays _TEB on that thread's TEB base", async ({
    tauriPage: page,
  }) => {
    test.skip(!IS_WINDOWS, "a Linux thread has no TEB");
    // Cold ntdll PDB download can be slow (needed for _TEB resolution).
    test.setTimeout(120_000);
    await configureMinimalStopSettings(page);

    try {
      const sessionId = await createAndStartSession(page, "Thread TEB");
      await waitForPaused(page, sessionId);

      const tebType = await waitForTypeResolved(page, sessionId, "_TEB");
      expect(tebType.members.some((m) => m.name === "ThreadLocalStoragePointer")).toBeTruthy();

      const threads = (await invoke(page, "get_session_threads", { sessionId })) as {
        id: number; teb_address: string | null; teb_architecture: string | null;
      }[];
      const session = await invoke(page, "get_debug_session", { sessionId });
      const withTeb = threads.find((t) => t.teb_address && t.teb_architecture === session.arch);
      expect(withTeb?.teb_address).toMatch(/^0x[0-9A-Fa-f]+$/);
      const tebAddr = withTeb!.teb_address!;

      await goToWindow(page, "Threads");
      const row = page.locator(`[data-testid="thread-row"][data-tid="${withTeb!.id}"]`);
      await row.getByRole("button", { name: `Thread ${withTeb!.id} details` }).click();
      // Matching architectures retain the typed _TEB overlay, not raw memory.
      await row.locator("dl").getByText(tebAddr, { exact: true }).click();
      await expect(page.getByText("_TEB", { exact: true }).first()).toBeVisible({
        timeout: 15_000,
      });
      await expect(
        page.getByText("ThreadLocalStoragePointer", { exact: false }).first(),
      ).toBeVisible({ timeout: 15_000 });

      // The overlay address input is set to the clicked thread's TEB base.
      await expect
        .poll(
          () =>
            page.locator("input").evaluateAll((els) =>
              (els as HTMLInputElement[]).map((e) => e.value),
            ),
          { timeout: 10_000, intervals: [100, 250] },
        )
        .toContain(tebAddr);

      await cleanupSession(page, sessionId);
    } finally {
      await restoreDefaultSettings(page);
    }
  });

  test("builds, resolves, and deletes a user-defined type", async ({
    tauriPage: page,
  }) => {
    test.setTimeout(60_000);
    await configureMinimalStopSettings(page);

    let savedId: string | null = null;
    try {
      const sessionId = await createAndStartSession(page, "Custom Types");
      await waitForPaused(page, sessionId);

      // Parse a C-like struct declaration.
      const parsed = (await invoke(page, "parse_custom_type_text", {
        text: "struct E2EType { unsigned long Flags; void* Next; wchar_t Name[16]; };",
      })) as CustomTypeDef;
      expect(parsed.name).toBe("E2EType");
      expect(parsed.fields.map((f) => f.name)).toEqual(["Flags", "Next", "Name"]);
      expect(parsed.fields[1].type_expr).toContain("*");
      expect(parsed.fields[2].type_expr).toContain("[16]");

      // Save it (backend assigns an id).
      const saved = (await invoke(page, "save_custom_type", { def: parsed })) as CustomTypeDef;
      expect(saved.id).toBeTruthy();
      savedId = saved.id;

      // It appears in the list.
      const list = (await invoke(page, "list_custom_types", {})) as CustomTypeDef[];
      expect(list.some((c) => c.id === savedId)).toBeTruthy();

      // Resolve it into a layout with computed, sequential offsets:
      // Flags@0 (4B), Next@8 (pointer-aligned), Name@16 (wchar_t[16] = 32B) → size 48.
      const layout = (await invoke(page, "resolve_custom_type", {
        sessionId,
        id: savedId,
      })) as TypeLayout;
      expect(layout.source).toBe("custom");
      expect(layout.members.map((m) => m.offset)).toEqual([0, 8, 16]);
      expect(layout.members[1].type_ref.class.kind).toBe("pointer");
      expect(layout.members[2].type_ref.class.kind).toBe("array");
      expect(layout.size).toBe(48);

      // Delete it.
      await invoke(page, "delete_custom_type", { id: savedId });
      const after = (await invoke(page, "list_custom_types", {})) as CustomTypeDef[];
      expect(after.some((c) => c.id === savedId)).toBeFalsy();
      savedId = null;

      await cleanupSession(page, sessionId);
    } finally {
      if (savedId) await invoke(page, "delete_custom_type", { id: savedId }).catch(() => {});
      await restoreDefaultSettings(page);
    }
  });

  test("imports a C header, inspects its types and confirms replacements atomically", async ({ tauriPage: page }) => {
    test.setTimeout(60_000);
    const dir = await mkdtemp(join(tmpdir(), "joybug-types-"));
    const path = join(dir, "example.h");
    const header = `
      #include <stdint.h>
      typedef enum { HEADER_ACTIVE = 1u << 3 } E2EHeaderState;
      struct E2EHeaderRow { uint8_t tag; E2EHeaderState state; uint64_t payload; E2EHeaderState cells[2][2]; };
    `;
    const names = ["E2EHeaderRow", "E2EHeaderState", "E2EHeaderPrefix"];
    const list = async () => (await invoke(page, "list_custom_types", {}) as CustomTypeDef[])
      .filter((def) => names.includes(def.name));
    const original = await list();
    const dialog = page.getByRole("dialog");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const openImport = async () => {
      await button("Import Header…").click();
      await expect(dialog.getByRole("button", { name: "Import", exact: true })).toBeDisabled();
      await dialog.getByLabel("Header path").fill(path);
      await button("Import").click();
    };
    let sessionId: string | undefined;
    try {
      await configureMinimalStopSettings(page);
      sessionId = await createAndStartSession(page, "Header import", `"${fixtureExe("hello_c")}"`);
      await waitForPaused(page, sessionId);
      await goToWindow(page, "Types");
      await button("Custom Types").click();
      await button("New Type").click();
      await expect(button("Import Header…")).toBeDisabled();
      await button("Cancel").click();
      await writeFile(path, header);
      await openImport();
      await expect(dialog).toBeHidden();
      const saved = await list();
      expect(saved.map((d) => d.name).sort()).toEqual(["E2EHeaderRow", "E2EHeaderState"]);
      await expect(page.getByText("E2EHeaderRow", { exact: true })).toBeVisible();
      await page.getByText("E2EHeaderState", { exact: true }).click();
      await expect(page.getByText("HEADER_ACTIVE", { exact: true })).toBeVisible();

      await button("Inspect").click();
      const inspect = async (name: string) => {
        await page.getByPlaceholder(/^Type name/).fill(name);
        await page.getByRole("button", { name: new RegExp(`${name}.*custom`) }).click();
      };
      await inspect("E2EHeaderRow");
      await expect(page.getByText("payload", { exact: true })).toBeVisible();
      await expect(page.getByText("+0x8", { exact: true })).toBeVisible();
      await page.getByText("cells", { exact: true }).click();
      await expect(page.getByText("[1][1]", { exact: false }).first()).toBeVisible();
      await expect(page.getByText("HEADER_ACTIVE", { exact: true })).toHaveCount(4);
      await inspect("E2EHeaderState");
      await expect(page.getByText("HEADER_ACTIVE", { exact: true })).toBeVisible();
      await expect(page.getByText("enum · 4 bytes", { exact: true })).toBeVisible();

      await button("Custom Types").click();
      await writeFile(path, header.replace("payload", "updated"));
      await openImport();
      await expect(dialog.getByText("E2EHeaderRow", { exact: true })).toBeVisible();
      await expect(dialog.getByText("E2EHeaderState", { exact: true })).toBeVisible();
      await button("Cancel").click();
      await expect(dialog).toBeHidden();
      expect(await list()).toEqual(saved);
      await openImport();
      await button("Replace and import").click();
      await expect(dialog).toBeHidden();
      const replaced = await list();
      expect(replaced.map((d) => d.id)).toEqual(saved.map((d) => d.id));
      expect(replaced.find((d) => d.name === "E2EHeaderRow")?.fields[2].name).toBe("updated");

      await writeFile(path, "struct E2EHeaderPrefix { int ok; };\nstruct Broken { int bad:1; };");
      await openImport();
      await expect(dialog.locator('[role="alert"]')).toContainText(/line 2, column \d+.*Broken.*bitfields/);
      await expect(dialog.getByLabel("Header path")).toHaveValue(path);
      await button("Cancel").click();
      expect(await list()).toEqual(replaced);
    } finally {
      try {
        if (await dialog.isVisible()) await page.keyboard.press("Escape");
        for (const def of await list()) {
          if (!original.some((d) => d.id === def.id)) await invoke(page, "delete_custom_type", { id: def.id });
        }
        if (sessionId) await cleanupSession(page, sessionId);
        await restoreDefaultSettings(page);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  test("reads struct layouts from the target's own debug info (PDB / DWARF)", async ({
    tauriPage: page,
  }) => {
    await configureMinimalStopSettings(page);
    const sessionId = await createAndStartSession(page, "Own Types", `${fixtureExe("hello_c")} types`);
    try {
      await waitForPaused(page, sessionId);
      await waitForModuleSymbols(page, sessionId, "hello_c", { minSymbolCount: 1, timeout: 20_000 });

      // `struct Shape` from hello_c.c: a nested struct, two bitfields, an
      // enum, a pointer and an array — every member kind the layout model has.
      const shape = await waitForTypeResolved(page, sessionId, "Shape", 6);
      expect(shape.kind).toBe("struct");
      const member = (name: string) => {
        const m = shape.members.find((m) => m.name === name);
        expect(m, `member ${name}`).toBeTruthy();
        return m!;
      };
      const origin = member("origin");
      expect(origin.offset).toBe(0);
      expect(origin.type_ref.class.kind).toBe("udt");
      expect(origin.type_ref.name).toBe("Point");
      expect(origin.type_ref.size).toBe(8);
      expect(member("flags").bit_length).toBe(3);
      expect(member("filled").bit_length).toBe(1);
      expect(member("color").type_ref.class.kind).toBe("enum");
      expect(member("name").type_ref.class.kind).toBe("pointer");
      expect(member("name").type_ref.size).toBe(8);
      const scale = member("scale");
      expect(scale.type_ref.class.kind).toBe("array");
      expect(scale.type_ref.size).toBe(32);
      expect(shape.size).toBeGreaterThanOrEqual(scale.offset + 32);
      expect(shape.members.some((m) => /^t#\d+/.test(m.type_ref.name))).toBeFalsy();

      // The enum resolves with its values; the union's members all sit at 0.
      const word = (await invoke(page, "get_session_type", { sessionId, name: "Word", moduleBase: null })) as TypeLayout;
      expect(word.kind).toBe("union");
      expect(word.members.every((m) => m.offset === 0)).toBeTruthy();

      // The browse list surfaces the program's own types.
      const listed = (await invoke(page, "list_session_types", {
        sessionId,
        moduleBase: null,
        filter: "Point",
        maxResults: 50,
      })) as { name: string }[];
      expect(listed.some((t) => t.name === "Point")).toBeTruthy();
    } finally {
      await cleanupSession(page, sessionId);
      await restoreDefaultSettings(page);
    }
  });
});
