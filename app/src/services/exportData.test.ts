import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSettings, Reminder } from "../types";
import { createDefaultSettings } from "../types";
import { exportAllData, exportFileName } from "./exportData";

const capacitorMocks = vi.hoisted(() => ({
  getPlatform: vi.fn(() => "ios"),
  isNativePlatform: vi.fn(() => true),
  nativePromise: vi.fn(),
}));

const storageMocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  listRemindersFromStorage: vi.fn(),
  listEventsFromStorage: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: capacitorMocks,
}));

vi.mock("./storage", () => ({
  getSettings: storageMocks.getSettings,
  listRemindersFromStorage: storageMocks.listRemindersFromStorage,
  listEventsFromStorage: storageMocks.listEventsFromStorage,
}));

const settings: AppSettings = createDefaultSettings(
  new Date("2026-07-04T00:00:00.000Z"),
);

const reminder = { id: "reminder-1", text: "Drink water" } as Reminder;

describe("exportData", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capacitorMocks.getPlatform.mockReturnValue("ios");
    capacitorMocks.isNativePlatform.mockReturnValue(true);
    storageMocks.getSettings.mockResolvedValue(settings);
    storageMocks.listRemindersFromStorage.mockResolvedValue([reminder]);
    storageMocks.listEventsFromStorage.mockResolvedValue([]);
    capacitorMocks.nativePromise.mockImplementation(
      async (pluginName: string, methodName: string) => {
        if (pluginName === "Filesystem" && methodName === "writeFile") {
          return { uri: "file:///cache/export.json" };
        }
        if (pluginName === "Share" && methodName === "share") {
          return {};
        }
        throw new Error(`Unexpected native call ${pluginName}.${methodName}`);
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("formats the export file name from the date", () => {
    expect(exportFileName(new Date(2026, 6, 4, 9, 30))).toBe(
      "flexible-reminder-export-2026-07-04.json",
    );
  });

  it("writes the export to cache and opens the share sheet on iOS", async () => {
    await expect(exportAllData(new Date(2026, 6, 4))).resolves.toBe("saved");

    const writeCall = capacitorMocks.nativePromise.mock.calls.find(
      ([plugin, method]) => plugin === "Filesystem" && method === "writeFile",
    );
    expect(writeCall).toBeDefined();
    const writeOptions = writeCall?.[2] as {
      path: string;
      data: string;
      directory: string;
      encoding: string;
    };
    expect(writeOptions.path).toBe("flexible-reminder-export-2026-07-04.json");
    expect(writeOptions.directory).toBe("CACHE");
    expect(writeOptions.encoding).toBe("utf8");

    const payload = JSON.parse(writeOptions.data);
    expect(payload.app).toBe("flexible-reminder");
    expect(payload.reminders).toEqual([reminder]);
    expect(payload.settings.schemaVersion).toBe(settings.schemaVersion);

    expect(capacitorMocks.nativePromise).toHaveBeenCalledWith(
      "Share",
      "share",
      expect.objectContaining({ url: "file:///cache/export.json" }),
    );
  });

  it("treats a dismissed share sheet as canceled, not an error", async () => {
    capacitorMocks.nativePromise.mockImplementation(
      async (pluginName: string, methodName: string) => {
        if (pluginName === "Filesystem" && methodName === "writeFile") {
          return { uri: "file:///cache/export.json" };
        }
        throw new Error("Share canceled");
      },
    );

    await expect(exportAllData()).resolves.toBe("canceled");
  });

  it("surfaces real share failures", async () => {
    capacitorMocks.nativePromise.mockImplementation(
      async (pluginName: string, methodName: string) => {
        if (pluginName === "Filesystem" && methodName === "writeFile") {
          return { uri: "file:///cache/export.json" };
        }
        throw new Error("not implemented");
      },
    );

    await expect(exportAllData()).rejects.toThrow("not implemented");
  });

  it("downloads the export as a file in the browser", async () => {
    capacitorMocks.getPlatform.mockReturnValue("web");
    capacitorMocks.isNativePlatform.mockReturnValue(false);

    const anchor = {
      href: "",
      download: "",
      click: vi.fn(),
      remove: vi.fn(),
    };
    vi.stubGlobal("document", {
      createElement: vi.fn(() => anchor),
      body: { appendChild: vi.fn() },
    });
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:export"),
      revokeObjectURL: vi.fn(),
    });

    await expect(exportAllData(new Date(2026, 6, 4))).resolves.toBe(
      "downloaded",
    );

    expect(anchor.download).toBe("flexible-reminder-export-2026-07-04.json");
    expect(anchor.href).toBe("blob:export");
    expect(anchor.click).toHaveBeenCalledTimes(1);
    expect(capacitorMocks.nativePromise).not.toHaveBeenCalled();
  });
});
