import { MemoryStore, rateLimit } from "express-rate-limit";
import { integerSetting } from "../resilience/config.js";

class BoundedStore extends MemoryStore {
  maxKeys = integerSetting("RATE_LIMIT_MAX_KEYS", 20000, 100, 200000);

  async increment(key) {
    if (
      !this.current.has(key) &&
      !this.previous.has(key) &&
      this.current.size + this.previous.size >= this.maxKeys
    ) {
      return {
        totalHits: Number.MAX_SAFE_INTEGER,
        resetTime: new Date(Date.now() + this.windowMs),
      };
    }
    return super.increment(key);
  }
}

export const createRateLimiter = (limit) =>
  rateLimit({
    windowMs: 60000,
    limit,
    store: new BoundedStore(),
    standardHeaders: "draft-7",
    legacyHeaders: false,
    validate: { forwardedHeader: false },
    message: {
      statusCode: 429,
      message: "Quá nhiều yêu cầu. Vui lòng thử lại sau.",
    },
  });

export const createApiRateLimiter = () =>
  createRateLimiter(
    integerSetting("API_RATE_LIMIT_PER_MINUTE", 120, 1, 1000000),
  );
