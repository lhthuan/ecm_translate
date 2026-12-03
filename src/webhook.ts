import type { Env } from "./env.js";
import { sendMessage, sendChatAction, getCachedBotInfo } from "./lib/zalo.js";
import { translateText, translateForPair, type GeminiConfig } from "./lib/gemini.js";
import { getUserLang, setUserLang } from "./lib/userLang.js";
import { getChatPair, setChatPair } from "./lib/chatPair.js";
import { isSupportedLang, listSupportedLangs, LANGUAGES } from "./lib/languages.js";
import { logWebhookEvent } from "./lib/webhookLog.js";
import { markProcessedOnce, unmarkProcessed } from "./lib/dedupe.js";
import { isAdmin, buildAdminReport } from "./lib/admin.js";
import type { RedisConfig } from "./lib/redis.js";
import type { ZaloChat, ZaloWebhookBody } from "./lib/types.js";

const HELP_TEXT =
  "Xin chào! Gửi bất kỳ tin nhắn văn bản nào, mình sẽ dịch sang ngôn ngữ đích đã đặt.\n\n" +
  "/setlang <mã> - đặt ngôn ngữ đích cho tin nhắn của bạn, ví dụ: /setlang en\n\n" +
  "/pair <mã1> <mã2> - bật chế độ dịch 2 chiều cho chat này (dùng được cả nhóm lẫn chat riêng), ví dụ: /pair ko vi\n" +
  "  (ai nhắn tiếng Hàn sẽ tự dịch ra tiếng Việt, ai nhắn tiếng Việt sẽ tự dịch ra tiếng Hàn)\n" +
  "  Khi /pair đã bật cho chat này, nó được ưu tiên dùng thay cho /setlang.\n" +
  "  Trong nhóm, hãy @mention bot hoặc reply tin nhắn của bot để bot nhận được tin.\n\n" +
  "/status - xem cấu hình hiện tại (pair của chat này + ngôn ngữ đích cá nhân của bạn)\n\n" +
  "/help - hiển thị hướng dẫn này\n\n" +
  "Các mã ngôn ngữ hỗ trợ:\n" +
  listSupportedLangs();

function redisConfigFromEnv(env: Env): RedisConfig {
  return {
    url: env.KV_REST_API_URL ?? env.UPSTASH_REDIS_REST_URL,
    token: env.KV_REST_API_TOKEN ?? env.UPSTASH_REDIS_REST_TOKEN,
  };
}

function geminiConfigFromEnv(env: Env): GeminiConfig {
  return {
    apiKey: env.GEMINI_API_KEY,
    apiKeys: env.GEMINI_API_KEYS,
    model: env.GEMINI_MODEL,
    fallbackModels: env.GEMINI_FALLBACK_MODELS,
  };
}

export async function handleWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ message: "Method not allowed" }, { status: 405 });
  }

  // Zalo's setWebhook/testWebhook verification ping doesn't appear to
  // include X-Bot-Api-Secret-Token, so it always used to hit this branch.
  // (Turned out the actual 2026-08-19 outage cause was unrelated — Cloudflare's
  // zone-level "Browser Integrity Check" blocking Zalo's non-browser HTTP
  // client before requests even reached this code, see MAINTENANCE.md
  // section 5.4 — but answering unauthenticated pings with 200 instead of
  // 403 is harmless and one less variable, so it stays.) Real deliveries
  // do carry the header per Zalo's docs, so real requests are unaffected.
  const secretToken = request.headers.get("x-bot-api-secret-token");
  if (secretToken !== env.ZALO_WEBHOOK_SECRET_TOKEN) {
    console.log("[webhook] request without a valid secret token — acknowledging without processing");
    return Response.json({ message: "Success" }, { status: 200 });
  }

  const body = (await request.json()) as ZaloWebhookBody;
  const message = body?.message;
  const eventName = body?.event_name;

  const redisConfig = redisConfigFromEnv(env);
  const geminiConfig = geminiConfigFromEnv(env);

  let ok = true;
  let error: string | undefined;
  let translated: string | undefined;
  let sendResult: unknown;

  console.log(`[webhook] received: event=${eventName} chat=${message?.chat?.id} message_id=${message?.message_id}`);

  // Links embedded in an ordinary text message still arrive as normal
  // message.text (translateText/translateForPair preserve the URL as-is —
  // see src/lib/gemini.ts). Photos/stickers sent WITH a caption carry the
  // caption text separately (message.caption) even though we can't do
  // anything with the image/sticker itself — translate that caption the
  // same way as a text message. Only a message with truly no text/caption
  // at all (bare link previews, stickers, voice, message.unsupported.received
  // — Zalo's webhook payload carries zero content fields for those, verified
  // 2026-08-19) has nothing for us to translate.
  const contentText = message?.text ?? message?.caption;

  if (contentText) {
    // Dedupe and the chat config lookups are independent Redis round trips: run them together.
    // (The lookups fill the per-isolate cache that handleTextMessage reads right after.)
    const [isNew] = await Promise.all([
      message?.message_id ? markProcessedOnce(redisConfig, message.message_id) : Promise.resolve(true),
      message
        ? Promise.all([
            getChatPair(redisConfig, message.chat.id),
            getUserLang(redisConfig, message.from.id),
          ]).catch(() => undefined)
        : undefined,
    ]);
    if (!isNew) {
      console.log(`[webhook] duplicate delivery for message_id=${message?.message_id}, skipping`);
    } else if (message) {
      try {
        const startedAt = Date.now();
        const stepResult = await handleTextMessage(env, redisConfig, geminiConfig, message.chat, message.from.id, contentText);
        translated = stepResult.translated;
        sendResult = stepResult.sendResult;
        console.log(`[webhook] handled in ${Date.now() - startedAt}ms (translate + send)`);
      } catch (err) {
        ok = false;
        error = err instanceof Error ? err.message : String(err);
        console.error("[webhook] failed to handle message:", err);
        if (message.message_id) {
          await unmarkProcessed(redisConfig, message.message_id);
        }
        try {
          await sendMessage(
            env.ZALO_BOT_TOKEN,
            message.chat.id,
            "Xin lỗi, hệ thống dịch đang gặp sự cố tạm thời Vui lòng thử lại sau ít phút."
          );
        } catch (sendErr) {
          console.error("[webhook] also failed to send error notice:", sendErr);
        }
      }
    }
  } else {
    console.log("[webhook] ignored: no text/caption content", eventName);
    // Previously this branch did nothing at all, which looked exactly like
    // the bot being dead (2026-08-19: confirmed via raw webhook logs that
    // several "silence" reports coincided with message.unsupported.received
    // events carrying no content, not a real outage). In a private chat,
    // tell the user why instead of staying silent; skip it in groups to
    // avoid replying to every sticker/image other people send.
    if (message && message.chat.chat_type !== "GROUP") {
      try {
        await sendMessage(
          env.ZALO_BOT_TOKEN,
          message.chat.id,
          "Xin lỗi, mình chỉ dịch được tin nhắn văn bản thuần (link kèm trong tin nhắn hoặc caption ảnh vẫn dịch được) — ảnh/sticker/voice không kèm chữ thì chưa hỗ trợ."
        );
      } catch (sendErr) {
        console.error("[webhook] failed to send unsupported-message notice:", sendErr);
      }
    }
  }

  await logWebhookEvent(redisConfig, {
    eventName,
    chatId: message?.chat?.id,
    userId: message?.from?.id,
    text: message?.text,
    translated,
    sendResult,
    ok,
    error,
    rawBody: { event_name: eventName, message_id: message?.message_id },
  });

  return Response.json({ message: "Success" }, { status: 200 });
}

async function stripMention(env: Env, chat: ZaloChat, text: string): Promise<string> {
  if (chat.chat_type !== "GROUP") {
    return text.trim();
  }
  const trimmed = text.trim();
  try {
    const bot = await getCachedBotInfo(env.ZALO_BOT_TOKEN);
    const mentionNames = [bot.display_name, bot.account_name].filter((n): n is string => Boolean(n));
    for (const name of mentionNames) {
      const prefix = `@${name}`;
      if (trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
        return trimmed.slice(prefix.length).trim();
      }
    }
  } catch (err) {
    console.error("[webhook] failed to fetch bot info for mention stripping:", err);
  }
  return trimmed;
}

async function handleTextMessage(
  env: Env,
  redisConfig: RedisConfig,
  geminiConfig: GeminiConfig,
  chat: ZaloChat,
  userId: string,
  rawText: string
): Promise<{ translated?: string; sendResult: unknown }> {
  const chatId = chat.id;
  const trimmed = await stripMention(env, chat, rawText);
  const command = trimmed.split(/\s+/)[0]?.toLowerCase();

  if (command === "/start" || command === "/help") {
    const sendResult = await sendMessage(env.ZALO_BOT_TOKEN, chatId, HELP_TEXT);
    return { sendResult };
  }

  if (command === "/pair") {
    const [codeA, codeB] = trimmed.split(/\s+/).slice(1).map((c) => c.toLowerCase());
    if (!codeA || !codeB || !isSupportedLang(codeA) || !isSupportedLang(codeB) || codeA === codeB) {
      const sendResult = await sendMessage(
        env.ZALO_BOT_TOKEN,
        chatId,
        `Cú pháp: /pair <mã1> <mã2>, ví dụ: /pair ko vi\nCác mã hỗ trợ:\n${listSupportedLangs()}`
      );
      return { sendResult };
    }
    await setChatPair(redisConfig, chatId, codeA, codeB);
    const sendResult = await sendMessage(
      env.ZALO_BOT_TOKEN,
      chatId,
      `Đã bật dịch 2 chiều cho chat này: ${LANGUAGES[codeA].display} <-> ${LANGUAGES[codeB].display}.\n` +
        (chat.chat_type === "GROUP"
          ? `Từ giờ hãy @mention bot hoặc reply tin bot khi nhắn để được dịch.`
          : `Từ giờ mọi tin bạn nhắn sẽ tự dịch qua lại giữa 2 ngôn ngữ này.`)
    );
    return { sendResult };
  }

  if (command === "/setlang") {
    const code = trimmed.split(/\s+/)[1]?.toLowerCase();
    if (!code || !isSupportedLang(code)) {
      const sendResult = await sendMessage(
        env.ZALO_BOT_TOKEN,
        chatId,
        `Ngôn ngữ không hợp lệ. Dùng: /setlang <mã>\nCác mã hỗ trợ:\n${listSupportedLangs()}`
      );
      return { sendResult };
    }
    await setUserLang(redisConfig, userId, code);
    const sendResult = await sendMessage(env.ZALO_BOT_TOKEN, chatId, `Đã đặt ngôn ngữ đích: ${LANGUAGES[code].display}`);
    return { sendResult };
  }

  if (command === "/status") {
    const [pair, personalLang] = await Promise.all([getChatPair(redisConfig, chatId), getUserLang(redisConfig, userId)]);
    const statusText =
      `Trạng thái cấu hình:\n` +
      `- Chat này (/pair): ${
        pair ? `đã bật, ${LANGUAGES[pair.langA].display} <-> ${LANGUAGES[pair.langB].display}` : "chưa bật"
      }\n` +
      `- Ngôn ngữ đích cá nhân của bạn (/setlang): ${LANGUAGES[personalLang].display}` +
      (pair ? " (đang không dùng vì /pair của chat này được ưu tiên)" : "");
    const sendResult = await sendMessage(env.ZALO_BOT_TOKEN, chatId, statusText);
    return { sendResult };
  }

  if (command === "/admin") {
    if (!isAdmin(env, userId)) {
      // Silently fall through to normal translation rather than revealing
      // that a hidden admin command exists to non-admins.
    } else {
      const sendResult = await sendMessage(env.ZALO_BOT_TOKEN, chatId, await buildAdminReport(env, redisConfig, geminiConfig));
      return { sendResult };
    }
  }

  const pair = await getChatPair(redisConfig, chatId);
  if (pair) {
    sendChatAction(env.ZALO_BOT_TOKEN, chatId, "typing").catch((err) =>
      console.error("[webhook] typing indicator failed:", err)
    );
    console.log(`[webhook] pair-translating in chat ${chatId} (${pair.langA}<->${pair.langB}), ${trimmed.length} chars`);
    const translated = await translateForPair(geminiConfig, trimmed, pair.langA, pair.langB);
    const sendResult = await sendMessage(env.ZALO_BOT_TOKEN, chatId, translated);
    return { translated, sendResult };
  }

  sendChatAction(env.ZALO_BOT_TOKEN, chatId, "typing").catch((err) =>
    console.error("[webhook] typing indicator failed:", err)
  );
  const targetLang = await getUserLang(redisConfig, userId);
  console.log(`[webhook] translating for user ${userId} to ${targetLang}, ${trimmed.length} chars`);
  const translated = await translateText(geminiConfig, trimmed, targetLang);

  const sendResult = await sendMessage(env.ZALO_BOT_TOKEN, chatId, translated);

  return { translated, sendResult };
}
