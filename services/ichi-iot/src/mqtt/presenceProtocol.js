import { createHash } from "node:crypto";
import { z } from "zod";

const time = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value));
const session = z.strictObject({
  sessionId: z.uuid(),
  startedAt: time,
  credentialVersion: z.string().regex(/^[0-9a-f]{64}$/),
});
const activity = session.extend({ sequence: z.int().min(0), sentAt: time });
const payload = z.discriminatedUnion("status", [
  activity.extend({ status: z.literal("online") }),
  activity.extend({ status: z.literal("heartbeat") }),
  session.extend({ status: z.literal("offline") }),
]);
const decoder = new TextDecoder("utf-8", { fatal: true });

// This identifier scopes buffered status packets to one token generation.
// The broker authenticates the device with the actual token.
export function presenceCredentialVersion(tokenHash) {
  return createHash("sha256")
    .update(`ichi-presence:${tokenHash}`)
    .digest("hex");
}

export function parsePresence(body) {
  if (body.length > 1024) return null;
  try {
    const result = payload.safeParse(JSON.parse(decoder.decode(body)));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
