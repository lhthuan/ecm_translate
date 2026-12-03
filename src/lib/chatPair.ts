import { redisClient, type RedisConfig } from "./redis.js";

export interface ChatPair {
  langA: string;
  langB: string;
}

const keyFor = (chatId: string) => `pair:${chatId}`;

// Config rarely changes, so a short per-isolate cache saves a Redis round trip on every
// message. Kept brief because another isolate may have handled a /pair change.
const CACHE_TTL_MS = 10_000;
const cache = new Map<string, { value: ChatPair | null; expires: number }>();

export async function getChatPair(config: RedisConfig, chatId: string): Promise<ChatPair | null> {
  const hit = cache.get(chatId);
  if (hit && hit.expires > Date.now()) {
    return hit.value;
  }
  const pair = (await redisClient(config).get<ChatPair>(keyFor(chatId))) ?? null;
  cache.set(chatId, { value: pair, expires: Date.now() + CACHE_TTL_MS });
  return pair;
}

export async function setChatPair(config: RedisConfig, chatId: string, langA: string, langB: string): Promise<void> {
  await redisClient(config).set(keyFor(chatId), { langA, langB });
  cache.set(chatId, { value: { langA, langB }, expires: Date.now() + CACHE_TTL_MS });
}
