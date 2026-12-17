import { z } from "zod";

export const loginSchema = z
  .object({
    username: z.string().trim().min(1, "Enter your user name.").max(190),
    password: z.string().min(1, "Enter your password.").max(1024),
  })
  .strict();

const passkeyField = (limit: number) => z.string().min(1).max(limit);

export const passkeySignInSchema = z.discriminatedUnion("step", [
  z.object({ step: z.literal("options") }).strict(),
  z
    .object({
      step: z.literal("finish"),
      response: z
        .object({
          id: passkeyField(1400),
          clientDataJSON: passkeyField(4096),
          authenticatorData: passkeyField(4096),
          signature: passkeyField(4096),
        })
        .strict(),
    })
    .strict(),
]);

export const passkeyRegistrationSchema = z.discriminatedUnion("step", [
  z
    .object({
      step: z.literal("options"),
      currentPassword: z.string().min(1, "Enter your current password.").max(1024),
      code: z.string().trim().max(16).optional(),
    })
    .strict(),
  z
    .object({
      step: z.literal("finish"),
      name: z.string().max(200),
      response: z
        .object({
          id: passkeyField(1400),
          clientDataJSON: passkeyField(4096),
          authenticatorData: passkeyField(4096),
          publicKey: passkeyField(4096),
          algorithm: z.number().int(),
          transports: z.array(z.string().max(32)).max(16).optional(),
        })
        .strict(),
    })
    .strict(),
]);

export const twoFactorSchema = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, "Enter the 6-digit verification code."),
  })
  .strict();
