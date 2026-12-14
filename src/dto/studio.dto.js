import { z } from "zod";
import { boardIds, virtualBoardIds } from "../config/studioCatalog.js";

const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);
export const recordId = z
  .string()
  .min(1)
  .max(100)
  .refine((value) => !forbiddenKeys.has(value) && value.trim() === value);
const name = z.string().trim().min(1).max(100);
const isoTime = z.iso.datetime();
const code = z.strictObject({
  javascript: z.string().max(250000).optional(),
  python: z.string().max(250000).optional(),
  cpp: z.string().max(250000).optional(),
});

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isJsonObject(root) {
  if (!isObject(root)) return false;
  const pending = [[root, 0]];
  while (pending.length) {
    const [value, depth] = pending.pop();
    if (depth > 80) return false;
    if (Array.isArray(value)) {
      for (const child of value) pending.push([child, depth + 1]);
    } else if (isObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (forbiddenKeys.has(key) || key.includes("\u0000")) return false;
        pending.push([child, depth + 1]);
      }
    } else if (
      value !== null &&
      typeof value !== "boolean" &&
      typeof value !== "string" &&
      !Number.isFinite(value)
    ) {
      return false;
    }
  }
  return true;
}

function isWorkspace(workspace) {
  if (!Object.keys(workspace).length) return true;
  const root = workspace.blocks;
  if (
    !isObject(root) ||
    root.languageVersion !== 0 ||
    !Array.isArray(root.blocks)
  )
    return false;

  const pending = [...root.blocks];
  const ids = new Set();
  let count = 0;
  while (pending.length) {
    const block = pending.pop();
    if (
      ++count > 1800 ||
      !isObject(block) ||
      typeof block.type !== "string" ||
      !block.type
    )
      return false;
    if (block.id !== undefined) {
      if (
        typeof block.id !== "string" ||
        !block.id.length ||
        block.id.length > 100 ||
        ids.has(block.id)
      )
        return false;
      ids.add(block.id);
    }
    if (block.fields !== undefined && !isObject(block.fields)) return false;
    if (block.next !== undefined) {
      if (!isObject(block.next) || !isObject(block.next.block)) return false;
      pending.push(block.next.block);
    }
    if (block.inputs !== undefined) {
      if (!isObject(block.inputs)) return false;
      for (const input of Object.values(block.inputs)) {
        if (!isObject(input)) return false;
        if (input.block !== undefined) pending.push(input.block);
        if (input.shadow !== undefined) pending.push(input.shadow);
      }
    }
  }
  return true;
}

const jsonObject = z.custom(
  isJsonObject,
  "Dữ liệu JSON không hợp lệ hoặc lồng quá sâu.",
);
const projectFields = z.strictObject({
  name,
  description: z.string().max(1000).optional(),
  boardId: z.enum(boardIds),
  language: z.enum(["blocks", "javascript", "python", "cpp"]).optional(),
  workspace: jsonObject
    .refine(isWorkspace, "Workspace Blockly không hợp lệ.")
    .optional(),
  schemaVersion: z.literal(1).optional(),
  generatedCode: code.optional(),
  editedCode: code.optional(),
  components: z.array(jsonObject).max(100).optional(),
  deviceId: recordId.nullable().optional(),
});
export const projectCreate = projectFields.extend({
  id: z.uuid().optional(),
  createdAt: isoTime.optional(),
  updatedAt: isoTime.optional(),
});
export const projectPatch = projectFields.partial();

export const channelValue = z.union([
  z.number(),
  z.boolean(),
  z.string().max(300),
]);
const channelBase = {
  id: recordId,
  name,
  access: z.enum(["read", "write", "read-write"]),
};
const channel = z
  .discriminatedUnion("type", [
    z.strictObject({
      ...channelBase,
      type: z.literal("boolean"),
      value: z.boolean(),
    }),
    z.strictObject({
      ...channelBase,
      type: z.literal("string"),
      value: z.string().max(300),
    }),
    z.strictObject({
      ...channelBase,
      type: z.literal("number"),
      value: z.number(),
      min: z.number().optional(),
      max: z.number().optional(),
      unit: z.string().max(24).optional(),
    }),
  ])
  .refine(
    (item) =>
      item.type !== "number" ||
      ((item.min ?? -Infinity) <= item.value &&
        item.value <= (item.max ?? Infinity)),
    "Giá trị phải nằm trong khoảng của kênh.",
  );

const uniqueIds = (items) =>
  new Set(items.map(({ id }) => id)).size === items.length;
const deviceFields = z.strictObject({
  name,
  boardId: z.enum(virtualBoardIds),
  status: z.enum(["online", "offline"]).optional(),
  lastSeen: isoTime.nullable().optional(),
  firmwareVersion: z.string().max(40).optional(),
  channels: z
    .array(channel)
    .max(50)
    .refine(uniqueIds, "Mã kênh bị trùng.")
    .optional(),
});
export const deviceCreate = deviceFields.extend({ id: recordId.optional() });
export const devicePatch = deviceFields.partial();

const layout = z.strictObject({
  x: z.number().int().min(0).max(11),
  y: z.number().int().min(0).max(2400),
  w: z.number().int().min(1).max(12),
  h: z.number().int().min(2).max(12),
});
const widget = z.strictObject({
  id: recordId,
  type: z.enum([
    "switch",
    "button",
    "slider",
    "gauge",
    "value",
    "line-chart",
    "led",
    "terminal",
  ]),
  deviceId: recordId,
  channelId: recordId,
  config: z.strictObject({ title: z.string().trim().min(1).max(90) }),
  layout,
});
const breakpointLayout = z
  .record(recordId, layout)
  .refine((value) => Object.keys(value).length <= 60);
const dashboardFields = z.strictObject({
  name,
  deviceId: recordId,
  widgets: z
    .array(widget)
    .max(60)
    .refine(uniqueIds, "Mã tiện ích bị trùng.")
    .optional(),
  layouts: z
    .partialRecord(z.enum(["lg", "md", "sm"]), breakpointLayout)
    .optional(),
});
export const dashboardCreate = dashboardFields.extend({
  id: recordId.optional(),
});
export const dashboardPatch = dashboardFields.partial();

export const telemetryInput = z.strictObject({
  id: z.uuid().optional(),
  deviceId: recordId.optional(),
  channelId: recordId,
  value: channelValue,
  timestamp: isoTime.optional(),
});
export const commandInput = z.strictObject({
  commandId: z.uuid().optional(),
  deviceId: recordId.optional(),
  channelId: recordId,
  value: channelValue,
  issuedAt: isoTime.optional(),
  ttlMs: z.number().int().min(1).max(10000).optional(),
});

export const pagingQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100000).default(0),
});
export const extensionsQuery = z.strictObject({
  boardId: z.enum(boardIds).optional(),
});
