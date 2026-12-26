import { z } from "zod";
import { createDatastream } from "../validation/datastream.js";
import { createDevice } from "../validation/device.js";
import { HttpError } from "../utils/httpError.js";
import { canBindDatastreamWidget, datastreamConfigIssues } from "./virtualPinService.js";

const widgetType = z.enum(["switch", "button", "slider", "gauge", "value", "line-chart", "led", "terminal", "text-input"]);
const name = z.string().trim().min(1).max(90);
const source = z.union([
  z.strictObject({ deviceId: z.string().regex(/^ichi-[0-9a-f-]{36}$/) }),
  z.strictObject({ boardType: createDevice.shape.boardType }),
]);
const fields = { name, source };
export const quickSetupInput = z.discriminatedUnion("template", [
  z.strictObject({ ...fields, template: z.enum(["led", "smart-home", "weather", "irrigation", "robot", "ichi-led-gpio25", "ichi-dht20"]) }),
  z.strictObject({ ...fields, template: z.literal("custom"), custom: createDatastream.extend({ widget: widgetType }) }),
  z.strictObject({ ...fields, template: z.literal("workspace"), channels: z.array(createDatastream.extend({ widget: widgetType }))
    .min(1).max(60).refine(rows => new Set(rows.map(row => row.virtualPin)).size === rows.length, "Duplicate Virtual Pin.") }),
]);

const toggle = (name) => ({ name, widget: "switch", dataType: "boolean", direction: "bidirectional" });
const measure = (name, unit, widget = "gauge") => ({ name, unit, widget, dataType: "float", direction: "input" });
const templates = {
  led: [toggle("Đèn LED")],
  "ichi-led-gpio25": [{ ...toggle("Đèn LED GPIO25"), direction: "output" }],
  "ichi-dht20": [measure("Nhiệt độ", "°C", "line-chart"), measure("Độ ẩm", "%", "line-chart")],
  "smart-home": [toggle("Đèn"), measure("Nhiệt độ", "°C"), measure("Độ ẩm", "%"),
    { name: "Cửa", widget: "led", dataType: "boolean", direction: "input" }],
  weather: [measure("Nhiệt độ", "°C", "line-chart"), measure("Độ ẩm", "%"), measure("Áp suất", "hPa")],
  irrigation: [measure("Độ ẩm đất", "%", "line-chart"), toggle("Máy bơm")],
  robot: [toggle("Bật động cơ"), { name: "Tốc độ", widget: "slider", dataType: "integer", direction: "bidirectional", min: 0, max: 100 },
    { name: "Trạng thái", widget: "terminal", dataType: "string", direction: "input" }],
};

export function planQuickSetup(input, existing) {
  const rows = input.template === "workspace" ? input.channels : input.template === "custom" ? [input.custom] :
    templates[input.template].map((row, index) => ({ ...row, virtualPin: `V${index}` }));
  const byPin = new Map(existing.map((row) => [row.virtualPin, row]));
  const reserved = new Set([...byPin.keys(), ...rows.map(({ virtualPin }) => virtualPin)]);
  const free = Array.from({ length: 256 }, (_, index) => `V${index}`).filter((pin) => !reserved.has(pin));
  return rows.map(({ widget, ...stream }) => {
    const issues = datastreamConfigIssues(stream);
    if (issues.length) throw new HttpError(400, issues[0][1]);
    if (!canBindDatastreamWidget(widget, stream)) throw new HttpError(400, "Datastream type or direction is incompatible with this widget.");
    const current = byPin.get(stream.virtualPin);
    const reuse = current && current.dataType === stream.dataType && current.direction === stream.direction &&
      (stream.min === undefined || current.min === stream.min) && (stream.max === undefined || current.max === stream.max) &&
      (stream.unit === undefined || current.unit === stream.unit) &&
      (stream.defaultValue === undefined || current.defaultValue === stream.defaultValue);
    if (reuse) return { widget, stream: { ...stream, name: current.name }, reuse: true };
    if (current) {
      if (input.template === "custom" || input.template === "workspace") throw new HttpError(409, "Selected Virtual Pin is already in use by an incompatible Datastream.");
      if (input.template === "ichi-led-gpio25" || input.template === "ichi-dht20") {
        throw new HttpError(409, "A required sample Virtual Pin is already in use by an incompatible Datastream.");
      }
      const virtualPin = free.shift();
      if (!virtualPin) throw new HttpError(409, "There are not enough free Virtual Pins on this device.");
      return { widget, stream: { ...stream, virtualPin }, reuse: false };
    }
    return { widget, stream, reuse: false };
  });
}
