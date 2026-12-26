import { commandSchema } from "./command.js";
import { datastreamSchema } from "./datastream.js";
import { deviceSchema } from "./device.js";
import { deviceStateSchema } from "./deviceState.js";
import { telemetrySchema, telemetryTimeSeries } from "./telemetry.js";
import { telemetryReceiptSchema } from "./telemetryReceipt.js";

function timeSeriesUnavailable(error) {
  const message = error.message ?? "";
  return (
    error.code === 115 ||
    (/time[\s-]*series/i.test(message) &&
      /unknown field|not supported|not enabled|not available|feature compatibility/i.test(
        message,
      ))
  );
}

async function ensureTelemetryCollection(db, name, expireAfterSeconds) {
  const readCollection = () => db.listCollections({ name }).next();
  let info = await readCollection();

  if (!info) {
    try {
      await db.createCollection(name, {
        timeseries: telemetryTimeSeries,
        expireAfterSeconds,
      });
    } catch (error) {
      if (error.code !== 48) {
        if (!timeSeriesUnavailable(error)) throw error;
        try {
          await db.createCollection(name);
        } catch (createError) {
          // Another instance can create the collection between the two commands.
          if (createError.code !== 48) throw createError;
        }
      }
    }
    info = await readCollection();
  }

  if (info?.type === "collection") return "collection";
  if (
    info?.type !== "timeseries" ||
    info.options?.timeseries?.timeField !== telemetryTimeSeries.timeField ||
    info.options?.timeseries?.metaField !== telemetryTimeSeries.metaField
  ) {
    throw new Error(`${name} has an incompatible collection definition.`);
  }

  if (info.options.expireAfterSeconds !== expireAfterSeconds) {
    await db.command({ collMod: name, expireAfterSeconds });
  }
  return "timeseries";
}

async function ensureTtlIndex(db, name, field, expireAfterSeconds) {
  const collection = db.collection(name);
  const index = (await collection.indexes()).find(
    ({ key }) => Object.keys(key).length === 1 && key[field] === 1,
  );

  if (!index) {
    await collection.createIndex({ [field]: 1 }, { expireAfterSeconds });
  } else if (index.expireAfterSeconds !== expireAfterSeconds) {
    await db.command({
      collMod: name,
      index: { name: index.name, expireAfterSeconds },
    });
  }
}

async function removeLegacyDeviceTokenIndex(collection) {
  const legacy = (await collection.indexes()).find(
    ({ name, key, unique, partialFilterExpression, sparse }) =>
      name === "tokenHash_1" &&
      unique &&
      !partialFilterExpression &&
      !sparse &&
      Object.keys(key).length === 1 &&
      key.tokenHash === 1,
  );
  if (!legacy) return;

  // The partial unique index is in place before removing the phase 3 index.
  try {
    await collection.dropIndex(legacy.name);
  } catch (error) {
    if (error.code !== 27) throw error;
  }
}

export async function initializeModels(connection, retention) {
  const { db } = connection;
  const model = (name, schema) =>
    connection.models[name] ?? connection.model(name, schema);
  const models = {
    Device: model("IchiDevice", deviceSchema),
    Datastream: model("IchiDatastream", datastreamSchema),
    DeviceState: model("IchiDeviceState", deviceStateSchema),
    Telemetry: model("IchiTelemetry", telemetrySchema),
    TelemetryReceipt: model("IchiTelemetryReceipt", telemetryReceiptSchema),
    Command: model("IchiCommand", commandSchema),
  };
  const telemetry = models.Telemetry.collection.name;
  const commands = models.Command.collection.name;
  const telemetryStorage = await ensureTelemetryCollection(
    db,
    telemetry,
    retention.telemetrySeconds,
  );

  await Promise.all(
    Object.values(models).map((entry) => entry.createIndexes()),
  );
  await removeLegacyDeviceTokenIndex(models.Device.collection);
  await ensureTtlIndex(db, commands, "expiresAt", retention.commandSeconds);
  if (telemetryStorage === "collection") {
    await ensureTtlIndex(
      db,
      telemetry,
      "timestamp",
      retention.telemetrySeconds,
    );
  }

  return { models, telemetryStorage };
}
