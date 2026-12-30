import { z } from "zod";
export const roboticsHealth = z.strictObject({
  status: z.enum(["ok", "unavailable"]),
  service: z.literal("robolab"),
  database: z.enum(["connected", "unavailable"]),
});
