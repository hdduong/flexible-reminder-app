import type { AppSettings, Reminder, ReminderEvent } from "../types";
import { Capacitor } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";
import { DEFAULT_SCHEMA_VERSION, createDefaultSettings } from "../types";
import { NativeTimeoutError, withNativeTimeout } from "./nativeTimeout";

export const STORAGE_KEYS = {
  settings: "settings:v1",
  reminders: "reminders:v1",
  events: "events:v1",
} as const;

interface PreferencesPlugin {
  get(options: { key: string }): Promise<{ value: string | null }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
}

const memoryStore = new Map<string, string>();
let preferencesDisabled = false;

export async function listRemindersFromStorage(): Promise<Reminder[]> {
  return readJson<Reminder[]>(STORAGE_KEYS.reminders, []);
}

export async function saveReminders(reminders: Reminder[]): Promise<void> {
  await writeJson(STORAGE_KEYS.reminders, reminders);
}

export async function listEventsFromStorage(): Promise<ReminderEvent[]> {
  return readJson<ReminderEvent[]>(STORAGE_KEYS.events, []);
}

export async function saveEvents(events: ReminderEvent[]): Promise<void> {
  await writeJson(STORAGE_KEYS.events, events);
}

export async function appendReminderEvent(event: ReminderEvent): Promise<void> {
  const events = await listEventsFromStorage();
  events.push(event);
  await saveEvents(events);
}

export async function getSettings(): Promise<AppSettings> {
  const storedSettings = await readJson<Partial<AppSettings> | null>(
    STORAGE_KEYS.settings,
    null,
  );

  if (!storedSettings) {
    return createDefaultSettings();
  }

  return {
    ...createDefaultSettings(new Date(storedSettings.updatedAt ?? Date.now())),
    ...storedSettings,
    schemaVersion: DEFAULT_SCHEMA_VERSION,
  };
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  await writeJson(STORAGE_KEYS.settings, settings);
}

export async function updateSettings(
  input: Partial<AppSettings>,
): Promise<AppSettings> {
  const current = await getSettings();
  const next: AppSettings = {
    ...current,
    ...input,
    schemaVersion: DEFAULT_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
  };

  await saveSettings(next);
  return next;
}

export async function readJson<T>(key: string, fallback: T): Promise<T> {
  const rawValue = await readRawValue(key);

  if (rawValue == null || rawValue === "") {
    return fallback;
  }

  try {
    return JSON.parse(rawValue) as T;
  } catch {
    return fallback;
  }
}

export async function writeJson<T>(key: string, value: T): Promise<void> {
  await writeRawValue(key, JSON.stringify(value));
}

export async function removeStoredValue(key: string): Promise<void> {
  const preferences = getPreferencesPlugin();

  if (preferences) {
    try {
      await withNativeTimeout(
        preferences.remove({ key }),
        `Preferences.remove(${formatStorageKey(key)})`,
      );
    } catch (error) {
      disablePreferencesAfterPermanentFailure(error);
    }
  }

  // Always clear the webview copies too — a leftover localStorage value would
  // be adopted back into Preferences by the next read.
  removeFallbackValue(key);
  memoryStore.delete(key);
}

async function readRawValue(key: string): Promise<string | null> {
  const preferences = getPreferencesPlugin();

  if (preferences) {
    try {
      const { value } = await withNativeTimeout(
        preferences.get({ key }),
        `Preferences.get(${formatStorageKey(key)})`,
      );

      if (value != null && value !== "") {
        return value;
      }

      return adoptLegacyFallbackValue(preferences, key);
    } catch (error) {
      disablePreferencesAfterPermanentFailure(error);
    }
  }

  if (hasLocalStorage()) {
    return globalThis.localStorage.getItem(key);
  }

  return memoryStore.get(key) ?? null;
}

async function writeRawValue(key: string, value: string): Promise<void> {
  const preferences = getPreferencesPlugin();

  if (preferences) {
    try {
      await withNativeTimeout(
        preferences.set({ key, value }),
        `Preferences.set(${formatStorageKey(key)})`,
      );
      mirrorFallbackValue(key, value);
      return;
    } catch (error) {
      disablePreferencesAfterPermanentFailure(error);
    }
  }

  if (hasLocalStorage()) {
    globalThis.localStorage.setItem(key, value);
    return;
  }

  memoryStore.set(key, value);
}

// Builds shipped before the native-storage fix silently wrote everything to
// WKWebView localStorage because each Preferences call timed out. After that
// fix, reads hit native Preferences first — which those builds never populated
// — so data saved by an old build looks deleted after an app update. When
// Preferences has no value for a key but localStorage does, adopt the legacy
// value into Preferences so it survives webview-storage eviction, and return
// it as the current value.
async function adoptLegacyFallbackValue(
  preferences: PreferencesPlugin,
  key: string,
): Promise<string | null> {
  const legacyValue = hasLocalStorage()
    ? globalThis.localStorage.getItem(key)
    : null;

  if (legacyValue == null || legacyValue === "") {
    return null;
  }

  try {
    await withNativeTimeout(
      preferences.set({ key, value: legacyValue }),
      `Preferences.set(${formatStorageKey(key)})`,
    );
  } catch (error) {
    disablePreferencesAfterPermanentFailure(error);
  }

  return legacyValue;
}

// Same best-effort contract as mirrorFallbackValue: clearing the webview copy
// must never fail the caller once the native removal has run. If removeItem
// throws, adoption reads (getItem) are almost certainly failing too, so the
// lingering copy cannot resurrect the deleted value.
function removeFallbackValue(key: string): void {
  if (!hasLocalStorage()) {
    return;
  }

  try {
    globalThis.localStorage.removeItem(key);
  } catch {
    // Best-effort; native Preferences no longer holds the value.
  }
}

// Keep the webview copy in sync with native Preferences: it is both the read
// fallback when a native call times out and the source legacy adoption reads
// from, so a stale copy here could resurrect deleted data.
function mirrorFallbackValue(key: string, value: string): void {
  if (!hasLocalStorage()) {
    return;
  }

  try {
    globalThis.localStorage.setItem(key, value);
  } catch {
    // Mirroring is best-effort; native Preferences already holds the value.
  }
}

// Deliberately synchronous — the returned proxy must never be awaited or used
// to resolve a Promise. Capacitor plugin objects are Proxies whose `get` trap
// turns ANY property, including `then`, into a native method call. Resolving a
// Promise with the proxy makes the JS engine adopt it as a thenable: it calls
// proxy.then(resolve, reject) over the bridge, native never invokes those
// callbacks, and the awaiting caller hangs until a timeout. That adoption hang
// is why every storage call used to pay a "Preferences plugin load" timeout on
// device and fall back to localStorage. Each native call above still has its
// own withNativeTimeout guard.
function getPreferencesPlugin(): PreferencesPlugin | null {
  if (preferencesDisabled || Capacitor.getPlatform() === "web") {
    return null;
  }

  // Statically imported so the native bridge is available immediately. A
  // dynamic import() here can hang in the iOS WKWebView when the lazy chunk
  // fails to load, which froze the app on the loading screen.
  return Preferences as unknown as PreferencesPlugin;
}

function hasLocalStorage(): boolean {
  try {
    return typeof globalThis.localStorage !== "undefined";
  } catch {
    return false;
  }
}

function formatStorageKey(key: string): string {
  return JSON.stringify(key);
}

function disablePreferencesAfterPermanentFailure(error: unknown): void {
  if (!(error instanceof NativeTimeoutError)) {
    preferencesDisabled = true;
  }
}
