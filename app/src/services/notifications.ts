import type {
  AppSettings,
  Reminder,
  ReminderOccurrence,
  NotificationPermissionStatus,
} from "../types";
import { Capacitor } from "@capacitor/core";
import { LocalNotifications } from "@capacitor/local-notifications";
import { getAlarmSoundInstallation } from "./alarmSound";
import { getSettings, listRemindersFromStorage, updateSettings } from "./storage";
import {
  addDays,
  generateOccurrencesForReminder,
} from "./schedule";
import { withNativeTimeout } from "./nativeTimeout";

const APP_NOTIFICATION_MARKER = "flexible-reminder";
const REMINDER_ACTION_TYPE_ID = "reminder-actions";
const NOTIFICATION_LOOKAHEAD_DAYS = 14;
// A single iOS notification cannot ring longer than its sound file, and iOS
// caps notification sounds at 30 seconds. To keep ringing until the user
// reacts, every occurrence schedules a burst: the first ring plus
// ALARM_REPEAT_COUNT re-alerts spaced ALARM_REPEAT_INTERVAL_MS apart (just
// past the ~28s alarm sound, so the ringing is near-continuous). Tapping or
// dismissing any ring — or opening the app — cancels the rest of the burst.
const ALARM_REPEAT_COUNT = 3;
const ALARM_REPEAT_INTERVAL_MS = 30_000;
// iOS keeps only the 64 soonest pending notifications per app, and each
// occurrence now consumes (1 + ALARM_REPEAT_COUNT) of those slots.
const MAX_NOTIFICATION_SLOTS_PER_REMINDER = 32;
const MAX_OCCURRENCES_PER_REMINDER = Math.max(
  1,
  Math.floor(MAX_NOTIFICATION_SLOTS_PER_REMINDER / (1 + ALARM_REPEAT_COUNT)),
);
// iOS rejects a whole schedule batch if any trigger date reaches native code
// at or before "now"; a small lead avoids bridge-delay failures.
const MIN_NOTIFICATION_LEAD_MS = 5_000;
const TEST_NOTIFICATION_LEAD_MS = 10_000;
const DEFAULT_NOTIFICATION_SOUND = "default";
const NOTIFICATION_NATIVE_CALL_TIMEOUT_MS = 10_000;
const NOTIFICATION_PLUGIN_LOAD_TIMEOUT_MS = 5_000;

type PermissionResponse = Record<string, string | undefined>;

interface LocalNotificationDescriptor {
  id: number;
  title: string;
  body: string;
  sound?: string;
  silent?: boolean;
  schedule?: {
    at: Date | string;
    allowWhileIdle?: boolean;
  };
  extra?: Record<string, unknown>;
  actionTypeId?: string;
}

interface LocalNotificationsPlugin {
  checkPermissions?: () => Promise<PermissionResponse>;
  requestPermissions?: () => Promise<PermissionResponse>;
  registerActionTypes?: (options: {
    types: Array<{
      id: string;
      iosCustomDismissAction?: boolean;
      actions: Array<{ id: string; title: string; foreground?: boolean }>;
    }>;
  }) => Promise<void>;
  schedule(options: {
    notifications: LocalNotificationDescriptor[];
  }): Promise<void>;
  cancel(options: { notifications: Array<{ id: number }> }): Promise<void>;
  getPending?: () => Promise<{
    notifications: Array<LocalNotificationDescriptor>;
  }>;
  getDeliveredNotifications?: () => Promise<{
    notifications: Array<LocalNotificationDescriptor>;
  }>;
  removeDeliveredNotifications?: (options: {
    notifications: Array<{ id: number }>;
  }) => Promise<void>;
  areEnabled?: () => Promise<{ value: boolean }>;
}

export interface NotificationRuntimeDiagnostics {
  platform: string;
  nativePlatform: boolean;
  pluginAvailable: boolean;
  nativeBridgeAvailable: boolean;
  pluginMode: "web" | "direct-bridge" | "unavailable";
  lastError: string | null;
}

export interface NotificationDiagnostics {
  available: boolean;
  enabled: boolean | null;
  pending: number;
  delivered: number;
  nextAt: string | null;
  runtime: NotificationRuntimeDiagnostics;
}

interface CapacitorNativeBridge {
  getPlatform?: () => string;
  isNativePlatform?: () => boolean;
  isPluginAvailable?: (name: string) => boolean;
  nativePromise?: <T>(
    pluginName: string,
    methodName: string,
    options?: unknown,
  ) => Promise<T>;
}

let localNotificationsPromise: Promise<LocalNotificationsPlugin | null> | null =
  null;
let actionTypesRegistered = false;
let notificationPluginMode: NotificationRuntimeDiagnostics["pluginMode"] =
  "unavailable";
let lastNotificationPluginError: string | null = null;

// Local notifications only exist inside the native Capacitor shell. When the
// app is opened in Safari or as a Home Screen web app, getPlatform() is "web",
// no native plugin is reachable, and no iOS permission prompt or Settings
// entry can ever appear — the UI uses this to say so explicitly instead of
// letting a web session masquerade as a broken native app. Deliberately the
// same predicate as loadLocalNotificationsPlugin, so the notice appears
// exactly when the plugin is unreachable.
export function isNativeNotificationPlatform(): boolean {
  const bridge = getCapacitorBridge();

  if (typeof bridge.isNativePlatform === "function") {
    try {
      return bridge.isNativePlatform();
    } catch {
      // Fall through to the platform string; partially initialized bridges can
      // still expose getPlatform even when isNativePlatform is not callable yet.
    }
  }

  return getCapacitorPlatform() !== "web";
}

export function getNotificationRuntimeDiagnostics(): NotificationRuntimeDiagnostics {
  const bridge = getCapacitorBridge();

  return {
    platform: getCapacitorPlatform(),
    nativePlatform: isNativeNotificationPlatform(),
    pluginAvailable: isLocalNotificationsPluginAvailable(),
    nativeBridgeAvailable: typeof bridge.nativePromise === "function",
    pluginMode: notificationPluginMode,
    lastError: lastNotificationPluginError,
  };
}

// The exact reason the most recent native notification call failed, verbatim
// ("not implemented", "…timed out after 10000ms", a plugin exception, …).
// Settings shows it next to the failure message so an on-device screenshot
// pinpoints the broken layer instead of requiring a tethered debugger.
let lastNativeNotificationError: string | null = null;

export function getLastNativeNotificationError(): string | null {
  return lastNativeNotificationError;
}

// Called at the start of each user-facing attempt (Enable / Send Test) so the
// detail shown in Settings is scoped to that attempt — a stale failure never
// decorates a fresh, genuine OS denial. Deliberately NOT cleared inside every
// native call: background reconciles run checkPermissions/getPending
// constantly and would race the message composition in Settings.
export function clearLastNativeNotificationError(): void {
  lastNativeNotificationError = null;
  lastNotificationPluginError = null;
}

function recordNativeNotificationError(label: string, error: unknown): void {
  const detail = formatNativeError(error);
  lastNativeNotificationError = `${label}: ${detail}`;
  lastNotificationPluginError = lastNativeNotificationError;
}

export async function requestNotificationPermission(): Promise<
  "granted" | "denied"
> {
  clearLastNativeNotificationError();
  const plugin = await getLocalNotificationsPlugin();

  if (!plugin?.requestPermissions) {
    await updateSettings({ notificationPermissionStatus: "denied" });
    return "denied";
  }

  let permissionStatus: "granted" | "denied" = "denied";

  try {
    // This shows the interactive iOS permission prompt and resolves only after
    // the user taps a choice. Wrapping it in a short native timeout can record
    // "denied" while the user is still deciding, which leaves reminders saved
    // but never scheduled.
    const response = await plugin.requestPermissions();
    const status = normalizePermissionStatus(response);
    permissionStatus = status === "granted" ? "granted" : "denied";
  } catch (error) {
    recordNativeNotificationError("requestPermissions", error);
    resetLocalNotificationsPlugin();
  }

  await updateSettings({ notificationPermissionStatus: permissionStatus });
  return permissionStatus;
}

export async function getNotificationPermissionStatus(): Promise<
  NotificationPermissionStatus
> {
  const plugin = await getLocalNotificationsPlugin();

  if (!plugin?.checkPermissions) {
    return "unknown";
  }

  try {
    return normalizePermissionStatus(
      await withNativeTimeout(
        plugin.checkPermissions(),
        "LocalNotifications.checkPermissions",
        NOTIFICATION_NATIVE_CALL_TIMEOUT_MS,
      ),
    );
  } catch (error) {
    recordNativeNotificationError("checkPermissions", error);
    resetLocalNotificationsPlugin();
    return "unknown";
  }
}

export async function getNotificationDiagnostics(): Promise<NotificationDiagnostics> {
  const plugin = await getLocalNotificationsPlugin();

  if (!plugin) {
    return {
      available: false,
      enabled: null,
      pending: 0,
      delivered: 0,
      nextAt: null,
      runtime: getNotificationRuntimeDiagnostics(),
    };
  }

  const [enabled, pending, delivered] = await Promise.all([
    getNotificationsEnabled(plugin),
    getPendingNotifications(plugin, { resetOnFailure: false }),
    getDeliveredNotifications(plugin),
  ]);
  const appPending = (pending?.notifications ?? []).filter(isAppNotification);
  const appDelivered = (delivered?.notifications ?? []).filter(isAppNotification);
  const times = appPending
    .map((notification) => getNotificationScheduleTime(notification))
    .filter((time) => Number.isFinite(time))
    .sort((left, right) => left - right);

  return {
    available: enabled !== null || pending !== null || delivered !== null,
    enabled,
    pending: appPending.length,
    delivered: appDelivered.length,
    nextAt: times.length > 0 ? new Date(times[0]).toISOString() : null,
    runtime: getNotificationRuntimeDiagnostics(),
  };
}

export async function sendTestNotification(): Promise<
  "scheduled" | "denied" | "unavailable"
> {
  clearLastNativeNotificationError();
  const plugin = await getLocalNotificationsPlugin();

  if (!plugin) {
    return "unavailable";
  }

  const status = await getNotificationPermissionStatus();
  if (status === "unknown") {
    return "unavailable";
  }

  if (status !== "granted") {
    return "denied";
  }

  await ensureActionTypesRegistered(plugin);

  const at = new Date(Date.now() + TEST_NOTIFICATION_LEAD_MS);
  const occurrenceKey = `test:${at.getTime()}`;
  const notifications = buildAlarmBurst({
    occurrenceKey,
    title: "Test reminder",
    body: "If you can see this, notifications are working.",
    firstAt: at.getTime(),
    sound: await resolveNotificationSound(),
    extra: {
      app: APP_NOTIFICATION_MARKER,
      test: true,
      occurrenceId: occurrenceKey,
      scheduledFor: at.toISOString(),
    },
  });
  let scheduled = false;

  await enqueueReconcile("schedule test notification", async () => {
    try {
      await withNativeTimeout(
        plugin.schedule({ notifications }),
        "LocalNotifications.schedule (test)",
        NOTIFICATION_NATIVE_CALL_TIMEOUT_MS,
      );
      scheduled = true;
    } catch (error) {
      recordNativeNotificationError("schedule", error);
      resetLocalNotificationsPlugin();
      throw error;
    }
  });

  if (scheduled) {
    lastNotificationPluginError = null;
  }

  return scheduled ? "scheduled" : "unavailable";
}

// Every native-queue mutation runs through this single FIFO so they never
// overlap or reorder: a late "cancel" can no longer wipe a freshly scheduled
// reminder, and two reschedules can't clobber each other. Each step logs its
// outcome + duration so scheduling is observable on-device instead of silent.
let reconcileTail: Promise<void> = Promise.resolve();

function enqueueReconcile(
  label: string,
  work: () => Promise<void>,
): Promise<void> {
  const run = reconcileTail.then(async () => {
    const startedAt = Date.now();
    try {
      await work();
      console.info(`[notifications] ${label}: ok (${Date.now() - startedAt}ms)`);
    } catch (error) {
      console.error(
        `[notifications] ${label}: failed (${Date.now() - startedAt}ms)`,
        error,
      );
    }
  });
  // The wrapper above swallows + logs, so the chain never rejects and stays alive.
  reconcileTail = run;
  return run;
}

// Serialized entry point for the reminder write path (create/update/delete):
// schedule when the reminder should be active, otherwise cancel. Because the
// queue preserves submission order, a disable-then-enable sequence ends up
// scheduled (not cancelled), fixing the "saved but never arrives" race.
export function reconcileReminderNotifications(
  reminderId: string,
  enabled: boolean,
): Promise<void> {
  return enqueueReconcile(
    `${enabled ? "schedule" : "cancel"} ${reminderId}`,
    () =>
      enabled
        ? scheduleReminderNotifications(reminderId)
        : cancelReminderNotifications(reminderId),
  );
}

let pendingReschedule: Promise<void> | null = null;

export function rescheduleAllNotifications(): Promise<void> {
  // Coalesce: reuse an already queued/running full reschedule instead of piling
  // up duplicates. It runs on the shared queue, so it never overlaps a
  // per-reminder reconcile.
  if (pendingReschedule) {
    return pendingReschedule;
  }

  pendingReschedule = enqueueReconcile(
    "reschedule-all",
    runRescheduleAllNotifications,
  );
  void pendingReschedule.finally(() => {
    pendingReschedule = null;
  });

  return pendingReschedule;
}

export function rescheduleAllNotificationsInBackground(): void {
  void rescheduleAllNotifications().catch((error) => {
    console.warn("[notifications] background reschedule failed", error);
  });
}

async function runRescheduleAllNotifications(): Promise<void> {
  const reminders = await listRemindersFromStorage();

  await cancelAllAppNotifications();

  for (const reminder of reminders) {
    if (reminder.enabled && !reminder.deletedAt) {
      await scheduleReminderNotifications(reminder.id, { skipCancel: true });
    }
  }
}

export async function scheduleReminderNotifications(
  reminderId: string,
  options: { skipCancel?: boolean } = {},
): Promise<void> {
  const plugin = await getLocalNotificationsPlugin();

  if (!plugin) {
    return;
  }

  if (!options.skipCancel) {
    await cancelReminderNotifications(reminderId);
  }

  const reminders = await listRemindersFromStorage();
  const reminder = reminders.find(
    (candidate) => candidate.id === reminderId && !candidate.deletedAt,
  );

  if (!reminder?.enabled) {
    return;
  }

  if ((await getNotificationPermissionStatus()) !== "granted") {
    return;
  }

  const now = new Date();
  const occurrences = generateOccurrencesForReminder(reminder, {
    from: now,
    through: addDays(now, NOTIFICATION_LOOKAHEAD_DAYS),
    limit: MAX_OCCURRENCES_PER_REMINDER,
  });

  await scheduleOccurrenceNotifications(reminder, occurrences);
}

export async function cancelReminderNotifications(
  reminderId: string,
): Promise<void> {
  const plugin = await getLocalNotificationsPlugin();

  if (!plugin?.getPending) {
    return;
  }

  const pending = await getPendingNotifications(plugin);

  if (!pending) {
    return;
  }

  const ids = pending.notifications
    .filter((notification) => notification.extra?.reminderId === reminderId)
    .filter(isAppNotification)
    .map((notification) => ({ id: notification.id }));

  await cancelNotifications(plugin, ids);
}

export async function cancelOccurrenceNotification(
  occurrenceId: string,
): Promise<void> {
  const plugin = await getLocalNotificationsPlugin();

  if (!plugin?.getPending) {
    return;
  }

  const pending = await getPendingNotifications(plugin);

  if (!pending) {
    return;
  }

  const ids = pending.notifications
    .filter((notification) => notification.extra?.occurrenceId === occurrenceId)
    .filter(isAppNotification)
    .map((notification) => ({ id: notification.id }));

  await cancelNotifications(plugin, ids);
}

// Stops the alarm burst for one occurrence: cancels the not-yet-fired
// re-alerts and clears the already-delivered rings from Notification Center
// so a stack of duplicates doesn't linger after the user reacts.
export async function stopAlarmForOccurrence(
  occurrenceId: string,
): Promise<void> {
  await cancelOccurrenceNotification(occurrenceId);
  await removeDeliveredNotificationsForOccurrence(occurrenceId);
}

let notificationActionHandlersRegistered = false;

// Wires the "stop ringing" half of the alarm behavior. Tapping a ring, using
// an action button, or swiping it away fires localNotificationActionPerformed;
// a ring arriving while the app is open and visible fires
// localNotificationReceived. Either way the user has seen the reminder, so
// the occurrence's remaining re-alerts are cancelled.
export function registerNotificationActionHandlers(): void {
  if (
    notificationActionHandlersRegistered ||
    !isNativeNotificationPlatform()
  ) {
    return;
  }

  notificationActionHandlersRegistered = true;

  // LocalNotifications is a Capacitor plugin Proxy: calling methods on it is
  // fine, but it must never be awaited or used to settle a Promise (its `get`
  // trap turns `then` into a native call that never answers — see
  // getPreferencesPlugin in storage.ts). addListener is one of the few props
  // the Proxy special-cases, and the returned listener-handle promise is a
  // plain object, so awaiting *that* is safe.
  void LocalNotifications.addListener(
    "localNotificationActionPerformed",
    (event) => {
      stopAlarmFromNotificationExtra(event?.notification?.extra);
    },
  ).catch((error) => {
    recordNotificationPluginError("LocalNotifications.addListener", error);
  });

  void LocalNotifications.addListener(
    "localNotificationReceived",
    (notification) => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "visible"
      ) {
        stopAlarmFromNotificationExtra(notification?.extra);
      }
    },
  ).catch((error) => {
    recordNotificationPluginError("LocalNotifications.addListener", error);
  });
}

function stopAlarmFromNotificationExtra(extra: unknown): void {
  if (typeof extra !== "object" || extra === null) {
    return;
  }

  const { occurrenceId } = extra as { occurrenceId?: unknown };

  if (typeof occurrenceId !== "string" || occurrenceId.length === 0) {
    return;
  }

  void enqueueReconcile(`stop alarm ${occurrenceId}`, () =>
    stopAlarmForOccurrence(occurrenceId),
  );
}

async function removeDeliveredNotificationsForOccurrence(
  occurrenceId: string,
): Promise<void> {
  const plugin = await getLocalNotificationsPlugin();

  if (!plugin?.removeDeliveredNotifications) {
    return;
  }

  const delivered = await getDeliveredNotifications(plugin);

  if (!delivered) {
    return;
  }

  const notifications = delivered.notifications
    .filter(isAppNotification)
    .filter((notification) => notification.extra?.occurrenceId === occurrenceId)
    .map((notification) => ({ id: notification.id }));

  if (notifications.length === 0) {
    return;
  }

  try {
    await withNativeTimeout(
      plugin.removeDeliveredNotifications({ notifications }),
      "LocalNotifications.removeDeliveredNotifications",
      NOTIFICATION_NATIVE_CALL_TIMEOUT_MS,
    );
  } catch (error) {
    recordNotificationPluginError(
      "LocalNotifications.removeDeliveredNotifications",
      error,
    );
  }
}

export async function scheduleOccurrenceNotification(
  reminder: Reminder,
  occurrence: ReminderOccurrence,
  settings?: AppSettings,
): Promise<void> {
  await scheduleOccurrenceNotifications(reminder, [occurrence], settings);
}

export async function scheduleOccurrenceNotifications(
  reminder: Reminder,
  occurrences: ReminderOccurrence[],
  settings?: AppSettings,
): Promise<void> {
  const plugin = await getLocalNotificationsPlugin();

  if (!plugin || occurrences.length === 0) {
    return;
  }

  if ((await getNotificationPermissionStatus()) !== "granted") {
    return;
  }

  await ensureActionTypesRegistered(plugin);

  const appSettings = settings ?? (await getSettings());
  const sound = await resolveNotificationSound();
  const earliestScheduledAt = Date.now() + MIN_NOTIFICATION_LEAD_MS;
  const notifications = occurrences
    .filter(
      (occurrence) =>
        new Date(occurrence.scheduledFor).getTime() >= earliestScheduledAt,
    )
    .flatMap((occurrence) =>
      toAlarmNotifications(reminder, occurrence, appSettings, sound),
    );

  if (notifications.length > 0) {
    try {
      await withNativeTimeout(
        plugin.schedule({ notifications }),
        "LocalNotifications.schedule",
        NOTIFICATION_NATIVE_CALL_TIMEOUT_MS,
      );
    } catch (error) {
      // The reminder write path is the most common scheduling failure; record
      // it so Settings can surface the reason, same as the test-notification
      // path.
      recordNativeNotificationError("schedule", error);
      resetLocalNotificationsPlugin();
    }
  }
}

export function notificationIdForOccurrence(occurrenceId: string): number {
  let hash = 0x811c9dc5;

  for (let index = 0; index < occurrenceId.length; index += 1) {
    hash ^= occurrenceId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }

  return ((hash >>> 0) % 2147483646) + 1;
}

export function getNotificationText(
  reminder: Reminder,
  settings: AppSettings,
): { title: string; body: string } {
  if (settings.privacyMode) {
    return {
      title:
        reminder.privateNotificationText?.trim() ||
        settings.privacyFallbackText ||
        "Reminder",
      body: "",
    };
  }

  return {
    title: "Reminder",
    body: reminder.text,
  };
}

async function cancelAllAppNotifications(): Promise<void> {
  const plugin = await getLocalNotificationsPlugin();

  if (!plugin?.getPending) {
    return;
  }

  const pending = await getPendingNotifications(plugin);

  if (!pending) {
    return;
  }

  const ids = pending.notifications
    .filter(isAppNotification)
    .map((notification) => ({ id: notification.id }));

  await cancelNotifications(plugin, ids);
}

function toAlarmNotifications(
  reminder: Reminder,
  occurrence: ReminderOccurrence,
  settings: AppSettings,
  sound: string,
): LocalNotificationDescriptor[] {
  const text = getNotificationText(reminder, settings);

  return buildAlarmBurst({
    occurrenceKey: occurrence.id,
    title: text.title,
    body: text.body,
    firstAt: new Date(occurrence.scheduledFor).getTime(),
    sound,
    extra: {
      app: APP_NOTIFICATION_MARKER,
      reminderId: reminder.id,
      occurrenceId: occurrence.id,
      scheduledFor: occurrence.scheduledFor,
      source: occurrence.source,
    },
  });
}

// All rings of a burst share the occurrence's extra payload (and therefore
// its occurrenceId), so cancelOccurrenceNotification and
// cancelReminderNotifications sweep up re-alerts without knowing about them.
function buildAlarmBurst(options: {
  occurrenceKey: string;
  title: string;
  body: string;
  firstAt: number;
  sound: string;
  extra: Record<string, unknown>;
}): LocalNotificationDescriptor[] {
  const notifications: LocalNotificationDescriptor[] = [];

  for (let ring = 0; ring <= ALARM_REPEAT_COUNT; ring += 1) {
    notifications.push({
      id: notificationIdForOccurrence(
        ring === 0 ? options.occurrenceKey : `${options.occurrenceKey}#ring-${ring}`,
      ),
      title: options.title,
      body: options.body,
      sound: options.sound,
      silent: false,
      schedule: {
        at: new Date(options.firstAt + ring * ALARM_REPEAT_INTERVAL_MS),
        allowWhileIdle: true,
      },
      extra: { ...options.extra, ring },
      actionTypeId: REMINDER_ACTION_TYPE_ID,
    });
  }

  return notifications;
}

async function resolveNotificationSound(): Promise<string> {
  return (await getAlarmSoundInstallation()) ?? DEFAULT_NOTIFICATION_SOUND;
}

async function ensureActionTypesRegistered(
  plugin: LocalNotificationsPlugin,
): Promise<void> {
  if (actionTypesRegistered || !plugin.registerActionTypes) {
    return;
  }

  try {
    await withNativeTimeout(
      plugin.registerActionTypes({
        types: [
          {
            // iosCustomDismissAction makes swiping a notification away fire
            // localNotificationActionPerformed with actionId "dismiss", so
            // dismissing one ring also stops the rest of the alarm burst.
            id: REMINDER_ACTION_TYPE_ID,
            iosCustomDismissAction: true,
            actions: [
              { id: "done", title: "Done", foreground: false },
              { id: "later10", title: "Later 10m", foreground: false },
              { id: "skip", title: "Skip", foreground: false },
            ],
          },
        ],
      }),
      "LocalNotifications.registerActionTypes",
      NOTIFICATION_NATIVE_CALL_TIMEOUT_MS,
    );
    actionTypesRegistered = true;
  } catch (error) {
    recordNotificationPluginError("LocalNotifications.registerActionTypes", error);
    actionTypesRegistered = true;
  }
}

async function getLocalNotificationsPlugin(): Promise<LocalNotificationsPlugin | null> {
  if (!localNotificationsPromise) {
    localNotificationsPromise = loadLocalNotificationsPlugin();
  }

  try {
    return await withNativeTimeout(
      localNotificationsPromise,
      "LocalNotifications plugin load",
      NOTIFICATION_PLUGIN_LOAD_TIMEOUT_MS,
    );
  } catch (error) {
    recordNativeNotificationError("plugin load", error);
    resetLocalNotificationsPlugin();
    return null;
  }
}

async function getPendingNotifications(
  plugin: LocalNotificationsPlugin,
  options: { resetOnFailure?: boolean } = {},
): Promise<{ notifications: LocalNotificationDescriptor[] } | null> {
  if (!plugin.getPending) {
    return null;
  }

  try {
    return await withNativeTimeout(
      plugin.getPending(),
      "LocalNotifications.getPending",
      NOTIFICATION_NATIVE_CALL_TIMEOUT_MS,
    );
  } catch (error) {
    if (options.resetOnFailure !== false) {
      resetLocalNotificationsPlugin(error);
    } else {
      recordNotificationPluginError("LocalNotifications.getPending", error);
    }
    return null;
  }
}

async function getDeliveredNotifications(
  plugin: LocalNotificationsPlugin,
): Promise<{ notifications: LocalNotificationDescriptor[] } | null> {
  if (!plugin.getDeliveredNotifications) {
    return null;
  }

  try {
    return await withNativeTimeout(
      plugin.getDeliveredNotifications(),
      "LocalNotifications.getDeliveredNotifications",
      NOTIFICATION_NATIVE_CALL_TIMEOUT_MS,
    );
  } catch (error) {
    recordNotificationPluginError(
      "LocalNotifications.getDeliveredNotifications",
      error,
    );
    return null;
  }
}

async function getNotificationsEnabled(
  plugin: LocalNotificationsPlugin,
): Promise<boolean | null> {
  if (!plugin.areEnabled) {
    return null;
  }

  try {
    return (
      await withNativeTimeout(
        plugin.areEnabled(),
        "LocalNotifications.areEnabled",
        NOTIFICATION_NATIVE_CALL_TIMEOUT_MS,
      )
    ).value;
  } catch (error) {
    recordNotificationPluginError("LocalNotifications.areEnabled", error);
    return null;
  }
}

async function cancelNotifications(
  plugin: LocalNotificationsPlugin,
  notifications: Array<{ id: number }>,
): Promise<void> {
  if (notifications.length === 0) {
    return;
  }

  try {
    await withNativeTimeout(
      plugin.cancel({ notifications }),
      "LocalNotifications.cancel",
      NOTIFICATION_NATIVE_CALL_TIMEOUT_MS,
    );
  } catch (error) {
    resetLocalNotificationsPlugin(error);
  }
}

function isAppNotification(notification: LocalNotificationDescriptor): boolean {
  return notification.extra?.app === APP_NOTIFICATION_MARKER;
}

function getNotificationScheduleTime(
  notification: LocalNotificationDescriptor,
): number {
  const at = notification.schedule?.at;

  if (at instanceof Date) {
    return at.getTime();
  }

  if (typeof at === "string") {
    return new Date(at).getTime();
  }

  return Number.NaN;
}

function resetLocalNotificationsPlugin(error?: unknown): void {
  // Surface the failure instead of swallowing it silently, then drop the cached
  // plugin handle and action-type registration so the next call re-resolves
  // them. A transient native failure/timeout must not disable notifications for
  // the rest of the session — the foreground reschedule and later actions can
  // retry once the bridge is responsive again.
  if (error) {
    recordNotificationPluginError("native call failed or timed out", error);
  } else {
    console.warn(
      "[notifications] native call failed or timed out; plugin reset for retry",
    );
  }
  localNotificationsPromise = null;
  actionTypesRegistered = false;
  notificationPluginMode = "unavailable";
}

async function loadLocalNotificationsPlugin(): Promise<LocalNotificationsPlugin | null> {
  if (!isNativeNotificationPlatform()) {
    notificationPluginMode = "web";
    lastNotificationPluginError = null;
    return null;
  }

  const bridge = getCapacitorBridge();

  if (typeof bridge.nativePromise !== "function") {
    notificationPluginMode = "unavailable";
    lastNotificationPluginError =
      "Capacitor native bridge is missing; open the installed native app, not the web page.";
    return null;
  }

  notificationPluginMode = "direct-bridge";

  if (!isLocalNotificationsPluginAvailable()) {
    console.warn(
      "[notifications] LocalNotifications is not reported by Capacitor.isPluginAvailable; trying the direct native bridge.",
    );
  }

  return createNativeBridgeLocalNotificationsPlugin(bridge);
}

function createNativeBridgeLocalNotificationsPlugin(
  bridge: CapacitorNativeBridge,
): LocalNotificationsPlugin {
  if (typeof bridge.nativePromise !== "function") {
    throw new Error("Capacitor native bridge is missing nativePromise.");
  }

  const nativePromise = bridge.nativePromise.bind(bridge);
  const call = <T>(methodName: string, options?: unknown): Promise<T> =>
    nativePromise<T>("LocalNotifications", methodName, options);

  return {
    checkPermissions: () => call<PermissionResponse>("checkPermissions"),
    requestPermissions: () => call<PermissionResponse>("requestPermissions"),
    registerActionTypes: (options) => call<void>("registerActionTypes", options),
    schedule: (options) => call<void>("schedule", options),
    cancel: (options) => call<void>("cancel", options),
    getPending: () =>
      call<{ notifications: Array<LocalNotificationDescriptor> }>("getPending"),
    getDeliveredNotifications: () =>
      call<{ notifications: Array<LocalNotificationDescriptor> }>(
        "getDeliveredNotifications",
      ),
    removeDeliveredNotifications: (options) =>
      call<void>("removeDeliveredNotifications", options),
    areEnabled: () => call<{ value: boolean }>("areEnabled"),
  };
}

function getCapacitorBridge(): CapacitorNativeBridge {
  return Capacitor as unknown as CapacitorNativeBridge;
}

function getCapacitorPlatform(): string {
  try {
    return getCapacitorBridge().getPlatform?.() ?? "unknown";
  } catch {
    return "unknown";
  }
}

function isLocalNotificationsPluginAvailable(): boolean {
  try {
    return (
      getCapacitorBridge().isPluginAvailable?.("LocalNotifications") ?? false
    );
  } catch {
    return false;
  }
}

function recordNotificationPluginError(context: string, error: unknown): void {
  lastNotificationPluginError = `${context}: ${formatNativeError(error)}`;
  console.warn(`[notifications] ${lastNotificationPluginError}`, error);
}

function formatNativeError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }

  if (typeof error === "object" && error !== null) {
    const maybeError = error as { code?: unknown; message?: unknown };
    const message =
      typeof maybeError.message === "string" ? maybeError.message : null;
    const code = typeof maybeError.code === "string" ? maybeError.code : null;

    if (code && message) {
      return `${code}: ${message}`;
    }

    if (message) {
      return message;
    }
  }

  return String(error);
}

function normalizePermissionStatus(
  response: PermissionResponse,
): NotificationPermissionStatus {
  const display = response.display ?? response.receive ?? response.permission;

  if (display === "granted") {
    return "granted";
  }

  if (display === "denied") {
    return "denied";
  }

  return "unknown";
}
