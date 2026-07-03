import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
  vi.doUnmock("@capacitor/core");
  vi.doUnmock("@capacitor/preferences");
  vi.unstubAllGlobals();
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

  // Builds shipped before the native-storage fix stored everything in webview
  // localStorage. After updating to a fixed build, native Preferences is empty,
  // so without adoption every reminder would look deleted.
  it("adopts legacy localStorage data when native Preferences is empty", async () => {
    const legacyReminders = [{ id: "legacy-reminder" }];
    const localStorage = createFakeLocalStorage({
      "reminders:v1": JSON.stringify(legacyReminders),
    });
    vi.stubGlobal("localStorage", localStorage);
    const preferences = {
      get: vi.fn().mockResolvedValue({ value: null }),
      remove: vi.fn(),
      set: vi.fn().mockResolvedValue(undefined),
    };

    const { readJson, STORAGE_KEYS } = await loadNativeStorage(preferences);

    await expect(
      readJson<Array<{ id: string }>>(STORAGE_KEYS.reminders, []),
    ).resolves.toEqual(legacyReminders);
    expect(preferences.set).toHaveBeenCalledWith({
      key: STORAGE_KEYS.reminders,
      value: JSON.stringify(legacyReminders),
    });
  });

  it("prefers native Preferences over stale localStorage data", async () => {
    const nativeReminders = [{ id: "native-reminder" }];
    vi.stubGlobal(
      "localStorage",
      createFakeLocalStorage({
        "reminders:v1": JSON.stringify([{ id: "stale-reminder" }]),
      }),
    );
    const preferences = {
      get: vi
        .fn()
        .mockResolvedValue({ value: JSON.stringify(nativeReminders) }),
      remove: vi.fn(),
      set: vi.fn(),
    };

    const { readJson, STORAGE_KEYS } = await loadNativeStorage(preferences);

    await expect(
      readJson<Array<{ id: string }>>(STORAGE_KEYS.reminders, []),
    ).resolves.toEqual(nativeReminders);
    expect(preferences.set).not.toHaveBeenCalled();
  });

  it("mirrors native writes into localStorage and clears it on remove", async () => {
    const localStorage = createFakeLocalStorage();
    vi.stubGlobal("localStorage", localStorage);
    const preferences = {
      get: vi.fn().mockResolvedValue({ value: null }),
      remove: vi.fn().mockResolvedValue(undefined),
      set: vi.fn().mockResolvedValue(undefined),
    };

    const { writeJson, removeStoredValue, STORAGE_KEYS } =
      await loadNativeStorage(preferences);

    await writeJson(STORAGE_KEYS.reminders, [{ id: "mirrored" }]);
    expect(localStorage.getItem(STORAGE_KEYS.reminders)).toBe(
      JSON.stringify([{ id: "mirrored" }]),
    );

    await removeStoredValue(STORAGE_KEYS.reminders);
    expect(preferences.remove).toHaveBeenCalledWith({
      key: STORAGE_KEYS.reminders,
    });
    expect(localStorage.getItem(STORAGE_KEYS.reminders)).toBeNull();
  });

  it("still resolves removals when localStorage access throws", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => {
        throw new Error("storage access denied");
      },
    });
    const preferences = {
      get: vi.fn().mockResolvedValue({ value: null }),
      remove: vi.fn().mockResolvedValue(undefined),
      set: vi.fn(),
    };

    const { removeStoredValue, STORAGE_KEYS } =
      await loadNativeStorage(preferences);

    await expect(
      removeStoredValue(STORAGE_KEYS.reminders),
    ).resolves.toBeUndefined();
    expect(preferences.remove).toHaveBeenCalledWith({
      key: STORAGE_KEYS.reminders,
    });
  });
});

function createFakeLocalStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));

  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
}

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
