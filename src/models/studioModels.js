import { Schema } from "mongoose";

function studioModel(connection, name, collection, index) {
  const schema = new Schema(
    {
      _id: { type: String, required: true },
      revision: { type: String, required: true },
      record: { type: Schema.Types.Mixed, required: true },
      state: Schema.Types.Mixed,
    },
    { collection, minimize: false, versionKey: false },
  );
  if (index) schema.index(index);
  return connection.model(name, schema);
}

export function createStudioModels(connection) {
  return {
    projects: studioModel(connection, "StudioProject", "studio_projects", {
      "record.updatedAt": -1,
      _id: 1,
    }),
    devices: studioModel(connection, "StudioDevice", "studio_devices"),
    dashboards: studioModel(connection, "StudioDashboard", "studio_dashboards"),
  };
}
