import { redisClient, type RedisConfig } from "./redis.js";
import { DEFAULT_TARGET_LANG } from "./languages.js";

const keyFor = (userId: string) => `lang:${userId}`;

// Short per-isolate cache, same reasoning as chatPair.ts.
const CACHE_TTL_MS = 10_000;
const cache = new Map<string, { value: string; expires: number }>();

export async function getUserLang(config: RedisConfig, userId: string): Promise<string> {
  const hit = cache.get(userId);
  if (hit && hit.expires > Date.now()) {
    return hit.value;
  }
  const lang = (await redisClient(config).get<string>(keyFor(userId))) ?? DEFAULT_TARGET_LANG;
  cache.set(userId, { value: lang, expires: Date.now() + CACHE_TTL_MS });
  return lang;
}

export async function setUserLang(config: RedisConfig, userId: string, langCode: string): Promise<void> {
  await redisClient(config).set(keyFor(userId), langCode);
  cache.set(userId, { value: langCode, expires: Date.now() + CACHE_TTL_MS });
}

export async function pingRedis(config: RedisConfig): Promise<string> {
  const key = "healthcheck:ping";
  const value = `ping-${Date.now()}`;
  const client = redisClient(config);
  await client.set(key, value);
  const readBack = await client.get<string>(key);
  if (readBack !== value) {
    throw new Error(`Redis round-trip mismatch: wrote ${value}, read ${readBack}`);
  }
  return "set/get round-trip ok";
}
