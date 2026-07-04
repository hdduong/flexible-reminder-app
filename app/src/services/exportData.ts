import type { AppSettings, Reminder, ReminderEvent } from "../types";
import { Capacitor } from "@capacitor/core";
import { DEFAULT_SCHEMA_VERSION } from "../types";
import {
  getSettings,
  listEventsFromStorage,
  listRemindersFromStorage,
} from "./storage";
import { withNativeTimeout } from "./nativeTimeout";

const EXPORT_WRITE_TIMEOUT_MS = 10_000;

export interface ExportPayload {
  app: "flexible-reminder";
  exportedAt: string;
  schemaVersion: number;
  settings: AppSettings;
  reminders: Reminder[];
  events: ReminderEvent[];
}

export type ExportResult = "saved" | "downloaded" | "canceled";

interface CapacitorNativeBridge {
  getPlatform?: () => string;
  isNativePlatform?: () => boolean;
  nativePromise?: <T>(
    pluginName: string,
    methodName: string,
    options?: unknown,
  ) => Promise<T>;
}

export function exportFileName(now: Date): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `flexible-reminder-export-${year}-${month}-${day}.json`;
}

export async function buildExportPayload(now: Date): Promise<ExportPayload> {
  const [settings, reminders, events] = await Promise.all([
    getSettings(),
    listRemindersFromStorage(),
    listEventsFromStorage(),
  ]);

  return {
    app: "flexible-reminder",
    exportedAt: now.toISOString(),
    schemaVersion: DEFAULT_SCHEMA_VERSION,
    settings,
    reminders,
    events,
  };
}

// The "Save As" flow. On iOS the export is written to the app's cache
// directory and handed to the system share sheet, where "Save to Files" is
// the save-as dialog (AirDrop/Mail/etc. come free). In a browser it falls
// back to a plain file download.
export async function exportAllData(now = new Date()): Promise<ExportResult> {
  const payload = await buildExportPayload(now);
  const json = JSON.stringify(payload, null, 2);
  const fileName = exportFileName(now);
  const bridge = Capacitor as unknown as CapacitorNativeBridge;

  if (isNativePlatform(bridge) && typeof bridge.nativePromise === "function") {
    const nativePromise = bridge.nativePromise.bind(bridge);

    const { uri } = await withNativeTimeout(
      nativePromise<{ uri: string }>("Filesystem", "writeFile", {
        path: fileName,
        data: json,
        directory: "CACHE",
        encoding: "utf8",
        recursive: true,
      }),
      "Filesystem.writeFile(export)",
      EXPORT_WRITE_TIMEOUT_MS,
    );

    try {
      // Deliberately NOT wrapped in withNativeTimeout: this resolves only
      // after the user closes the share sheet, however long they browse.
      await nativePromise<void>("Share", "share", {
        title: "Flexible Reminder export",
        url: uri,
        dialogTitle: "Save your reminder data",
      });
    } catch (error) {
      if (isShareCanceled(error)) {
        return "canceled";
      }
      throw error;
    }

    return "saved";
  }

  downloadInBrowser(fileName, json);
  return "downloaded";
}

// The iOS Share plugin rejects when the user closes the sheet without
// picking a destination; that is a normal outcome, not a failure.
function isShareCanceled(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof (error as { message?: unknown })?.message === "string"
        ? ((error as { message: string }).message)
        : String(error);

  return message.toLowerCase().includes("cancel");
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

function downloadInBrowser(fileName: string, json: string): void {
  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Some browsers only start reading the blob URL after the click handler
  // returns; revoking synchronously can truncate the download to 0 bytes.
  // The revoke function is captured so the deferred call is unaffected by
  // later changes to the URL global.
  const revokeObjectURL = URL.revokeObjectURL.bind(URL);
  setTimeout(() => revokeObjectURL(url), 10_000);
}
