import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
const derive = promisify(scrypt);
const options = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const usernamePattern = /^[a-z0-9][a-z0-9._-]{2,39}$/;
export const normalizeUsername = value => String(value).trim().toLowerCase();
export const validPassword = value => typeof value === 'string' && value.length >= 6 && Buffer.byteLength(value, 'utf8') <= 256;
export const studentDefaultPassword = () => "Aa@123";
export const temporaryPassword = () => randomBytes(18).toString('base64url');
export const sessionToken = () => randomBytes(32).toString('base64url');
export const hashToken = value => createHash('sha256').update(value).digest('hex');
export async function hashPassword(password) {
  if (!validPassword(password)) throw new Error('Mật khẩu cần ít nhất 6 ký tự và tối đa 256 byte.');
  const salt = randomBytes(16);
  const key = await derive(password, salt, 64, options);
  return `scrypt-v1:${salt.toString('hex')}:${key.toString('hex')}`;
}
export async function verifyPassword(password, encoded) {
  if (typeof password !== 'string' || Buffer.byteLength(password, 'utf8') > 256) return false;
  const match = /^scrypt-v1:([a-f0-9]{32}):([a-f0-9]{128})$/.exec(encoded || '');
  if (!match) return false;
  const key = await derive(password, Buffer.from(match[1], 'hex'), 64, options);
  return timingSafeEqual(key, Buffer.from(match[2], 'hex'));
}
export const cookieName = 'robolab_session';
export function readToken(cookie = '') {
  const values = cookie.split(';').map(x => x.trim()).filter(x => x.startsWith(cookieName + '=')).map(x => x.slice(cookieName.length + 1));
  return values.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(values[0]) ? values[0] : null;
}
export const SESSION_MS = 8 * 60 * 60 * 1000;
export function sessionIsValid(session, user, now = Date.now()) {
  return !!(session && user && user.active && session.version === user.sessionVersion && String(session.userId) === String(user._id) && new Date(session.expiresAt).getTime() > now);
}
export function publicUser(user) {
  return { id: String(user._id), username: user.username, name: user.name, className: user.className || '', role: user.role, active: user.active, mustChangePassword: user.role === 'admin' && !!user.mustChangePassword };
}
