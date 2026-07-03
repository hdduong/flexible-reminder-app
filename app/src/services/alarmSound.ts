import { Capacitor } from "@capacitor/core";
import { withNativeTimeout } from "./nativeTimeout";

// UNNotificationSound(named:) searches the app container's Library/Sounds
// directory, which — unlike the Xcode project (generated fresh in CI) — the
// web layer can write to at runtime. The alarm file ships as a Vite public
// asset and is copied there on first use, so notifications can reference it
// by bare file name.
const ALARM_SOUND_FILE = "alarm-v1.wav";
const ALARM_SOUND_ASSET_PATH = "sounds/alarm-v1.wav";
const ALARM_SOUND_LIBRARY_PATH = `Sounds/${ALARM_SOUND_FILE}`;
const FILESYSTEM_CALL_TIMEOUT_MS = 10_000;

interface CapacitorNativeBridge {
  getPlatform?: () => string;
  isNativePlatform?: () => boolean;
  nativePromise?: <T>(
    pluginName: string,
    methodName: string,
    options?: unknown,
  ) => Promise<T>;
}

let installPromise: Promise<string | null> | null = null;

// Resolves to the notification sound file name once the alarm audio is
// present in Library/Sounds, or null when it cannot be installed (web
// platform, missing bridge, fetch/write failure) — callers then fall back to
// the short default iOS chime. Memoized so the copy happens at most once per
// session, but a failed attempt clears the memo so a later schedule retries.
export function getAlarmSoundInstallation(): Promise<string | null> {
  if (!installPromise) {
    installPromise = installAlarmSound().catch((error) => {
      console.warn("[alarm-sound] install failed", error);
      installPromise = null;
      return null;
    });
  }

  return installPromise;
}

async function installAlarmSound(): Promise<string | null> {
  const bridge = Capacitor as unknown as CapacitorNativeBridge;

  if (!isNativePlatform(bridge) || typeof bridge.nativePromise !== "function") {
    return null;
  }

  const nativePromise = bridge.nativePromise.bind(bridge);

  try {
    await withNativeTimeout(
      nativePromise("Filesystem", "stat", {
        path: ALARM_SOUND_LIBRARY_PATH,
        directory: "LIBRARY",
      }),
      "Filesystem.stat(alarm sound)",
      FILESYSTEM_CALL_TIMEOUT_MS,
    );
    return ALARM_SOUND_FILE;
  } catch {
    // stat rejects when the file does not exist yet; install it below.
  }

  const response = await fetch(ALARM_SOUND_ASSET_PATH);

  if (!response.ok) {
    throw new Error(`alarm sound asset fetch failed with ${response.status}`);
  }

  await withNativeTimeout(
    nativePromise("Filesystem", "writeFile", {
      path: ALARM_SOUND_LIBRARY_PATH,
      directory: "LIBRARY",
      data: arrayBufferToBase64(await response.arrayBuffer()),
      recursive: true,
    }),
    "Filesystem.writeFile(alarm sound)",
    FILESYSTEM_CALL_TIMEOUT_MS,
  );

  return ALARM_SOUND_FILE;
}

function isNativePlatform(bridge: CapacitorNativeBridge): boolean {
  if (typeof bridge.isNativePlatform === "function") {
    try {
      return bridge.isNativePlatform();
    } catch {
      // Fall through to the platform string, matching notifications.ts.
    }
  }

  try {
    return (bridge.getPlatform?.() ?? "web") !== "web";
  } catch {
    return false;
  }
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";

  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }

  return btoa(binary);
}
