import { z } from "zod";
import {
  datastreamDirections,
  datastreamTypes,
  virtualPinPattern,
} from "../services/virtualPinService.js";

export const virtualPin = z
  .string()
  .regex(virtualPinPattern, "Use a Virtual Pin from V0 to V255.");
const dataType = z.enum(datastreamTypes);
const direction = z.enum(datastreamDirections);
const unit = z.string().trim().max(24);
const bound = z.number();
const value = z.union([z.number(), z.boolean(), z.string().max(300)]);
const fields = z.strictObject({
  name: z.string().trim().min(1).max(100),
  dataType,
  direction,
  unit: unit.optional(),
  min: bound.optional(),
  max: bound.optional(),
  defaultValue: value.optional(),
});

export const createDatastream = fields.extend({ virtualPin });
export const patchDatastream = fields
  .partial()
  .extend({
    unit: unit.nullable().optional(),
    min: bound.nullable().optional(),
    max: bound.nullable().optional(),
    defaultValue: value.nullable().optional(),
  })
  .refine(
    (input) => Object.keys(input).length > 0,
    "Specify at least one datastream field to update.",
  );

export const listDatastreams = z.strictObject({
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
  dataType: dataType.optional(),
  direction: direction.optional(),
  virtualPin: virtualPin.optional(),
});
