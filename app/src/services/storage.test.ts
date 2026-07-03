import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
  vi.doUnmock("@capacitor/core");
  vi.doUnmock("@capacitor/preferences");
});

describe("storage", () => {
  it("keeps Preferences available after a read timeout", async () => {
    const nativeReminders = [{ id: "native-reminder" }];
    const preferences = {
      get: vi
        .fn()
        .mockImplementationOnce(() => new Promise(() => undefined))
        .mockResolvedValueOnce({ value: JSON.stringify(nativeReminders) }),
      remove: vi.fn(),
      set: vi.fn(),
    };

    const { readJson, STORAGE_KEYS } = await loadNativeStorage(preferences);
    const timedOutRead = readJson<Array<{ id: string }>>(
      STORAGE_KEYS.reminders,
      [],
    );

    await expect(timedOutRead).resolves.toEqual([]);
    await expect(
      readJson<Array<{ id: string }>>(STORAGE_KEYS.reminders, []),
    ).resolves.toEqual(nativeReminders);
    expect(preferences.get).toHaveBeenCalledTimes(2);
  });

  it("never treats the Preferences plugin as a thenable", async () => {
    // Capacitor plugin objects are Proxies whose `get` trap turns every
    // property — even `then` — into a native method call. If storage ever
    // awaits the plugin (or resolves a Promise with it), promise adoption
    // calls plugin.then(resolve, reject) over the bridge, native never
    // answers, and the call hangs on device until a timeout. Reads must
    // reach get() without ever touching `then`.
    const nativeReminders = [{ id: "native-reminder" }];
    const preferences = {
      get: vi
        .fn()
        .mockResolvedValue({ value: JSON.stringify(nativeReminders) }),
      remove: vi.fn(),
      set: vi.fn(),
      then: vi.fn(),
    };

    const { readJson, STORAGE_KEYS } = await loadNativeStorage(preferences);

    await expect(
      readJson<Array<{ id: string }>>(STORAGE_KEYS.reminders, []),
    ).resolves.toEqual(nativeReminders);
    expect(preferences.get).toHaveBeenCalledTimes(1);
    expect(preferences.then).not.toHaveBeenCalled();
  });

  it("stops calling Preferences after a permanent native failure", async () => {
    const preferences = {
      get: vi.fn().mockRejectedValue(new Error("not implemented")),
      remove: vi.fn(),
      set: vi.fn(),
    };

    const { readJson, STORAGE_KEYS } = await loadNativeStorage(preferences);

    await expect(readJson(STORAGE_KEYS.reminders, [])).resolves.toEqual([]);
    await expect(readJson(STORAGE_KEYS.reminders, [])).resolves.toEqual([]);
    expect(preferences.get).toHaveBeenCalledTimes(1);
  });
});

function loadNativeStorage(preferences: {
  get: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  then?: ReturnType<typeof vi.fn>;
}) {
  vi.resetModules();
  vi.doMock("@capacitor/core", () => ({
    Capacitor: {
      getPlatform: () => "ios",
    },
  }));
  vi.doMock("@capacitor/preferences", () => ({
    Preferences: preferences,
  }));

  return import("./storage");
}
