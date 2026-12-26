import { z } from "zod";
import { ichiBoardTypes } from "../config/boards.js";

const identifier = z.string().trim().min(1).max(100);
const boardType = z.enum(ichiBoardTypes);
const projectId = identifier.nullable();
const status = z.enum(["online", "offline"]);
const fields = z.strictObject({
  name: z.string().trim().min(1).max(100),
  boardType,
  projectId: projectId.optional(),
  status: status.optional(),
  firmwareVersion: z.string().trim().max(64).optional(),
  lastSeen: z.iso
    .datetime({ offset: true })
    .transform((value) => new Date(value))
    .nullable()
    .optional(),
});

export const deviceId = identifier;
export const createDevice = fields;
export const patchDevice = fields
  .partial()
  .refine((input) => Object.keys(input).length > 0, {
    message: "Specify at least one device field to update.",
  });

export const listDevices = z.strictObject({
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
  search: z.string().trim().min(1).max(100).optional(),
  boardType: boardType.optional(),
  projectId: identifier.optional(),
  status: status.optional(),
});
