import { z } from "zod";
import { virtualPin } from "./datastream.js";
import { historyQuery } from "./telemetry.js";

const value = z.union([z.number(), z.boolean(), z.string().max(300)]);
const expiry = z.iso
  .datetime({ offset: true })
  .transform((time) => new Date(time));
export const commandId = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9_-]+$/);
export const createCommand = z
  .strictObject({
    virtualPin,
    value,
    ttlMs: z.int().min(1).max(120000).optional(),
    expiresAt: expiry.optional(),
  })
  .refine(
    ({ ttlMs, expiresAt }) => ttlMs === undefined || expiresAt === undefined,
    {
      path: ["expiresAt"],
      message: "Specify either ttlMs or expiresAt.",
    },
  );

export const commandHistory = historyQuery.safeExtend({
  status: z
    .enum(["pending", "sent", "acknowledged", "failed", "expired"])
    .optional(),
});

const envelope = z.strictObject({
  commandId,
  virtualPin: virtualPin.optional(),
  deviceId: z.unknown().optional(),
});
const ackSchema = z.discriminatedUnion("status", [
  envelope.extend({ status: z.literal("acknowledged"), value }),
  envelope.extend({
    status: z.literal("failed"),
    error: z.string().trim().min(1).max(500),
  }),
]);
const decoder = new TextDecoder("utf-8", { fatal: true });

export function parseCommandAck(payload) {
  if (payload.length > 2048) return null;
  try {
    const result = ackSchema.safeParse(JSON.parse(decoder.decode(payload)));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
