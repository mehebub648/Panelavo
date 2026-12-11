import { z } from "zod";
import { encryptedJsonStore } from "@/server/storage/encrypted-json-store";
import { AppError } from "@/server/cloudpanel/errors";
import { NOTIFICATION_TOPIC_IDS } from "@/lib/notification-topics";

export const notificationSettingsSchema = z
  .object({
    smtp: z
      .object({
        enabled: z.boolean(),
        host: z.string().trim().max(253),
        port: z.number().int().min(1).max(65535),
        secure: z.boolean(),
        username: z.string().max(256),
        password: z.string().max(512),
        from: z.union([z.string().email().max(254), z.literal("")]),
        to: z.union([z.string().email().max(254), z.literal("")]),
      })
      .strict(),
    webhook: z
      .object({
        enabled: z.boolean(),
        url: z.union([
          z.string().url().max(1000).refine((value) => value.startsWith("https://"), {
            message: "The webhook must use HTTPS.",
          }),
          z.literal(""),
        ]),
      })
      .strict(),
    /** Alert topics that send nothing. Missing means every topic is on. */
    mutedTopics: z
      .array(z.enum(NOTIFICATION_TOPIC_IDS))
      .max(NOTIFICATION_TOPIC_IDS.length)
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.smtp.enabled && (!value.smtp.host || !value.smtp.from || !value.smtp.to))
      context.addIssue({ code: "custom", path: ["smtp"], message: "Complete the enabled SMTP channel." });
    if (value.webhook.enabled && !value.webhook.url)
      context.addIssue({ code: "custom", path: ["webhook", "url"], message: "Enter the enabled webhook URL." });
  });

export type NotificationSettings = z.infer<typeof notificationSettingsSchema>;
type Store = { settings?: NotificationSettings };
const store = encryptedJsonStore<Store>("notification-settings.enc", () => ({}));

export async function getNotificationSettings() {
  return (await store.load()).settings;
}

export async function getPublicNotificationSettings() {
  const settings = await getNotificationSettings();
  if (!settings) return null;
  return {
    smtp: {
      ...settings.smtp,
      password: "",
      hasPassword: Boolean(settings.smtp.password),
    },
    webhook: { ...settings.webhook, url: settings.webhook.url },
    mutedTopics: settings.mutedTopics ?? [],
  };
}

export async function saveNotificationSettings(input: NotificationSettings) {
  await store.mutate((state) => {
    const password = input.smtp.password || state.settings?.smtp.password;
    if (input.smtp.enabled && !password)
      throw new AppError("INVALID_REQUEST", "Enter the SMTP password.", 400);
    state.settings = {
      ...input,
      smtp: { ...input.smtp, password: password ?? "" },
      // A caller that does not send the field, such as the administration
      // API, keeps the stored choice.
      mutedTopics: [
        ...new Set(input.mutedTopics ?? state.settings?.mutedTopics ?? []),
      ],
    };
  });
  return getPublicNotificationSettings();
}
