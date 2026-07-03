import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("@capacitor/core");
  vi.unstubAllGlobals();
});

describe("alarmSound", () => {
  it("copies the alarm asset into Library/Sounds and returns its name", async () => {
    const { getAlarmSoundInstallation, nativePromise, fetchMock } =
      await loadAlarmSound();

    await expect(getAlarmSoundInstallation()).resolves.toBe("alarm-v1.wav");

    expect(fetchMock).toHaveBeenCalledWith("sounds/alarm-v1.wav");
    expect(nativePromise).toHaveBeenCalledWith("Filesystem", "writeFile", {
      path: "Sounds/alarm-v1.wav",
      directory: "LIBRARY",
      data: btoa("RIFF"),
      recursive: true,
    });
  });

  it("skips the copy when the sound is already installed", async () => {
    const { getAlarmSoundInstallation, nativePromise, fetchMock } =
      await loadAlarmSound({ alreadyInstalled: true });

    await expect(getAlarmSoundInstallation()).resolves.toBe("alarm-v1.wav");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(nativePromise).not.toHaveBeenCalledWith(
      "Filesystem",
      "writeFile",
      expect.anything(),
    );
  });

  it("installs at most once per session", async () => {
    const { getAlarmSoundInstallation, fetchMock } = await loadAlarmSound();

    await getAlarmSoundInstallation();
    await getAlarmSoundInstallation();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns null on the web platform without native calls", async () => {
    const { getAlarmSoundInstallation, nativePromise, fetchMock } =
      await loadAlarmSound({ platform: "web" });

    await expect(getAlarmSoundInstallation()).resolves.toBeNull();

    expect(nativePromise).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back to null on write failure but retries on the next call", async () => {
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);

    try {
      const { getAlarmSoundInstallation, fetchMock } = await loadAlarmSound({
        failFirstWrite: true,
      });

      await expect(getAlarmSoundInstallation()).resolves.toBeNull();
      await expect(getAlarmSoundInstallation()).resolves.toBe("alarm-v1.wav");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

async function loadAlarmSound(
  options: {
    platform?: string;
    alreadyInstalled?: boolean;
    failFirstWrite?: boolean;
  } = {},
) {
  const platform = options.platform ?? "ios";
  let writeAttempts = 0;

  const nativePromise = vi.fn(
    async (pluginName: string, methodName: string) => {
      if (pluginName !== "Filesystem") {
        throw new Error(`Unexpected plugin ${pluginName}`);
      }

      if (methodName === "stat") {
        if (options.alreadyInstalled) {
          return { type: "file" };
        }
        throw new Error("File does not exist");
      }

      if (methodName === "writeFile") {
        writeAttempts += 1;
        if (options.failFirstWrite && writeAttempts === 1) {
          throw new Error("disk full");
        }
        return { uri: "file:///Library/Sounds/alarm-v1.wav" };
      }

      throw new Error(`Unexpected method ${methodName}`);
    },
  );

  const fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () =>
      new TextEncoder().encode("RIFF").buffer as ArrayBuffer,
  }));
  vi.stubGlobal("fetch", fetchMock);

  vi.resetModules();
  vi.doMock("@capacitor/core", () => ({
    Capacitor: {
      getPlatform: () => platform,
      isNativePlatform: () => platform !== "web",
      nativePromise,
    },
  }));

  const { getAlarmSoundInstallation } = await import("./alarmSound");

  return { getAlarmSoundInstallation, nativePromise, fetchMock };
}
