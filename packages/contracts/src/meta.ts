import { z } from "zod";

/** GET /api/v1/meta — версия сервера и его время (клиент считает по нему смещение своих часов). */
export const MetaResponse = z.object({
  apiVersion: z.literal("v1"),
  build: z.object({
    version: z.string(),
    gitSha: z.string().nullable(),
  }),
  instanceId: z.string(),
  serverTime: z.iso.datetime(),
});
export type MetaResponse = z.infer<typeof MetaResponse>;
