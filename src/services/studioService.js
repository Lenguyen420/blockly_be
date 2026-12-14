import { randomUUID } from "node:crypto";
import { HttpError } from "../utils/httpError.js";
import { starterWorkspace } from "../config/studioCatalog.js";

export class StudioService {
  constructor(
    model,
    { label, defaults, update, sort = { _id: 1 }, listFields = "record" },
  ) {
    this.model = model;
    this.label = label;
    this.defaults = defaults;
    this.update = update;
    this.sort = sort;
    this.listFields = listFields;
  }

  missing() {
    return new HttpError(404, `Không tìm thấy ${this.label}.`);
  }

  view(document) {
    return document.record;
  }

  async list({ limit, offset }) {
    const rows = await this.model
      .find()
      .select(this.listFields)
      .sort(this.sort)
      .skip(offset)
      .limit(limit + 1)
      .lean();
    return {
      data: rows.slice(0, limit).map((row) => this.view(row)),
      pagination: { limit, offset, hasMore: rows.length > limit },
    };
  }

  async get(id) {
    const document = await this.model
      .findById(id)
      .select("record revision state.directionExpiresAt")
      .lean();
    if (!document) throw this.missing();
    return { data: this.view(document), revision: document.revision };
  }

  async create(input) {
    const record = this.defaults({ id: randomUUID(), ...input });
    await this.model.create({ _id: record.id, revision: randomUUID(), record });
    return record;
  }

  async patch(id, input, revision) {
    return this.mutate(
      id,
      (document) => {
        const next = this.update
          ? this.update(document.record, input)
          : { ...document.record, ...input };
        return { record: next, result: next };
      },
      revision,
    );
  }

  async remove(id) {
    if (!(await this.model.deleteOne({ _id: id })).deletedCount)
      throw this.missing();
  }

  async mutate(id, change, revision) {
    // Match the version we read so concurrent changes are applied to the latest state.
    for (let attempt = 0; attempt < 8; attempt++) {
      const document = await this.model.findById(id).lean();
      if (!document) throw this.missing();
      if (revision && revision !== document.revision) {
        throw new HttpError(412, "Dữ liệu vừa thay đổi. Vui lòng tải lại.");
      }
      const { result, ...next } = change(document);
      if (!Object.keys(next).length) return result;
      const updated = await this.model.updateOne(
        { _id: id, revision: document.revision },
        { $set: { ...next, revision: randomUUID() } },
      );
      if (updated.matchedCount) return result;
    }
    throw new HttpError(409, "Dữ liệu vừa thay đổi. Vui lòng thử lại.");
  }
}

function validateProjectSize(record) {
  if (Buffer.byteLength(JSON.stringify(record)) > 4 * 1024 * 1024) {
    throw new HttpError(413, "Dự án vượt quá dung lượng 4 MiB.");
  }
  return record;
}

function projectRecord(input) {
  const now = new Date().toISOString();
  const record = {
    description: "",
    language: "blocks",
    workspace: starterWorkspace(input.boardId),
    schemaVersion: 1,
    generatedCode: {},
    editedCode: {},
    components: [],
    createdAt: now,
    updatedAt: now,
    ...input,
  };
  if (record.deviceId === null) delete record.deviceId;
  return validateProjectSize(record);
}

export function createProjectService(model) {
  return new StudioService(model, {
    label: "dự án",
    defaults: projectRecord,
    sort: { "record.updatedAt": -1, _id: 1 },
    listFields:
      "record.id record.name record.description record.boardId record.language record.schemaVersion record.deviceId record.createdAt record.updatedAt",
    update(current, input) {
      const record = {
        ...current,
        ...input,
        updatedAt: new Date().toISOString(),
      };
      if (record.deviceId === null) delete record.deviceId;
      return validateProjectSize(record);
    },
  });
}

export function createDashboardService(model) {
  return new StudioService(model, {
    label: "bảng điều khiển",
    defaults: (input) => ({ widgets: [], layouts: {}, ...input }),
  });
}
