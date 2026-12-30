import { Schema } from 'mongoose';
const cache = new WeakMap();
export function authModels(connection) {
  if (cache.has(connection)) return cache.get(connection);
  const users = new Schema({
    username: { type: String, required: true, unique: true },
    name: { type: String, required: true }, className: { type: String, default: '' },
    role: { type: String, enum: ['admin', 'student'], required: true },
    passwordHash: { type: String, required: true, select: false },
    active: { type: Boolean, default: true }, mustChangePassword: { type: Boolean, default: true },
    sessionVersion: { type: Number, default: 0, required: true },
  }, { timestamps: true, collection: 'robolab_users' });
  const sessions = new Schema({
    tokenHash: { type: String, required: true, unique: true },
    userId: { type: Schema.Types.ObjectId, required: true, index: true },
    version: { type: Number, required: true },
    expiresAt: { type: Date, required: true },
  }, { timestamps: true, collection: 'robolab_sessions' });
  sessions.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  const result = { User: connection.model('RoboLabUser', users), Session: connection.model('RoboLabSession', sessions) };
  cache.set(connection, result); return result;
}
const ready = new WeakMap();
export async function readyAuthModels(connection) {
  if (!ready.has(connection)) {
    const models = authModels(connection);
    ready.set(connection, Promise.all([models.User.init(), models.Session.init()]).then(() => models).catch(e => {ready.delete(connection); throw e;}));
  }
  return ready.get(connection);
}
