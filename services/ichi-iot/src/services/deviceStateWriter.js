const durable = { writeConcern: { w: "majority" } };

function statePipeline(fields) {
  const { timestamp, receivedAt, messageId } = fields;
  const previousTimestamp = { $ifNull: ["$timestamp", null] };
  const previousReceiptTime = { $ifNull: ["$receivedAt", null] };
  const newer = {
    $or: [
      { $eq: [previousTimestamp, null] },
      { $gt: [timestamp, previousTimestamp] },
      {
        $and: [
          { $eq: [timestamp, previousTimestamp] },
          {
            $or: [
              { $gt: [receivedAt, previousReceiptTime] },
              {
                $and: [
                  { $eq: [receivedAt, previousReceiptTime] },
                  {
                    $gt: [
                      { $literal: messageId },
                      { $ifNull: ["$messageId", ""] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
  // One atomic update per pin, preserving literal values such as "$temperature".
  const next = Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      { $cond: [newer, { $literal: value }, `$${key}`] },
    ]),
  );
  return [{ $set: next }];
}

export async function writeDeviceState(DeviceState, identity, fields) {
  await DeviceState.updateOne(identity, statePipeline(fields), {
    upsert: true,
    updatePipeline: true,
    ...durable,
  });
}

export async function writeDeviceStates(DeviceState, rows, batchSize) {
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    if (batch.length === 1) {
      const [{ meta, ...reading }] = batch;
      await writeDeviceState(DeviceState, meta, reading);
      continue;
    }
    // One message has distinct pins. Replaying a partially committed bulk
    // uses the same monotonic pipeline and is safe for every pin independently.
    await DeviceState.bulkWrite(
      batch.map(({ meta, ...reading }) => ({
        updateOne: {
          filter: meta,
          update: statePipeline(reading),
          upsert: true,
        },
      })),
      { ordered: true, ...durable },
    );
  }
}
