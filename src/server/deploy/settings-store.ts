import { z } from "zod";
import { gitReference, healthPathSchema } from "@/lib/deployment";
import { deployHooksSchema } from "@/server/deploy/hooks";
import { jsonStore } from "@/server/storage/json-store";

export const deploymentSettingsSchema = z
  .object({
    branch: z.union([gitReference, z.literal("")]).default(""),
    healthPath: healthPathSchema.default("/"),
    automationEnabled: z.boolean().default(false),
    hooks: deployHooksSchema,
  })
  .strict();
export type DeploymentSettings = z.infer<typeof deploymentSettingsSchema>;
export type StoredDeploymentSettings = Omit<DeploymentSettings, "hooks"> & {
  siteId: string;
};

const store = jsonStore<{ sites: Record<string, StoredDeploymentSettings> }>(
  "deployment-settings.json",
  () => ({ sites: {} }),
  (value) =>
    z
      .object({
        sites: z.record(
          deploymentSettingsSchema
            .omit({ hooks: true })
            .extend({ siteId: z.string() }),
        ),
      })
      .parse(value),
  true,
);

/** The settings of this exact website, not of an earlier one with its domain. */
export async function getStoredDeploymentSettings(
  domain: string,
  siteId: string,
) {
  const value = (await store.load()).sites[domain.toLowerCase()];
  return value?.siteId === siteId ? value : undefined;
}

export async function setStoredDeploymentSettings(
  domain: string,
  settings: StoredDeploymentSettings,
  also?: () => Promise<unknown>,
) {
  await store.mutate(async (value) => {
    value.sites[domain.toLowerCase()] = settings;
    await also?.();
  });
}

export async function removeStoredDeploymentSettings(domain: string) {
  await store.mutate((value) => {
    delete value.sites[domain.toLowerCase()];
  });
}
