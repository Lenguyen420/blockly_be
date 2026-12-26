import { z } from "zod";
import { virtualPin } from "./datastream.js";

const isoDate = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value));
const value = z.union([z.number(), z.boolean(), z.string().max(300)]);
const reading = z.strictObject({ virtualPin, value });
const envelope = z.strictObject({
  messageId: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/),
  timestamp: isoDate.optional(),
  // Compatibility field accepted from devices. Never used to route data.
  deviceId: z.unknown().optional(),
});
const packet = z.union([
  envelope
    .extend({ virtualPin, value })
    .transform(({ virtualPin, value, ...meta }) => ({
      ...meta,
      values: [{ virtualPin, value }],
    })),
  envelope.extend({ values: z.array(reading).min(1).max(256) }),
]);
const decoder = new TextDecoder("utf-8", { fatal: true });

export function parseTelemetry(payload, limits) {
  if (payload.length > limits.maxBytes) return null;
  try {
    const parsed = packet.safeParse(JSON.parse(decoder.decode(payload)));
    if (!parsed.success || parsed.data.values.length > limits.maxPins)
      return null;
    const { messageId, timestamp, values } = parsed.data;
    if (new Set(values.map((entry) => entry.virtualPin)).size !== values.length)
      return null;
    return { messageId, timestamp, values };
  } catch {
    return null;
  }
}

export const historyQuery = z
  .strictObject({
    virtualPin: virtualPin.optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
    limit: z
      .string()
      .regex(/^\d+$/)
      .transform(Number)
      .pipe(z.int().min(1).max(100))
      .default(20),
    offset: z
      .string()
      .regex(/^\d+$/)
      .transform(Number)
      .pipe(z.int().min(0).max(100000))
      .default(0),
  })
  .refine(({ from, to }) => !from || !to || from <= to, {
    path: ["to"],
    message: "to must not be earlier than from.",
  });
