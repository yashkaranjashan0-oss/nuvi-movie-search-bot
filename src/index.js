const CHANNELS = [
  "NUVIFLICKHUB_KDRAMA",
  "AllMoviesDownloadMultiAudio",
  "ThePremiumAppsFree",
  "Hindi_Dub_Anime_Series_Download"
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET") {
      return new Response("NUVI MOVIE SEARCH BOT RUNNING");
    }

    if (request.method !== "POST" || url.pathname !== "/webhook") {
      return new Response("Not Found", { status: 404 });
    }

    const secret = request.headers.get(
      "X-Telegram-Bot-Api-Secret-Token"
    );

    if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }

    if (!env.BOT_TOKEN || !env.DB) {
      return new Response("Missing configuration", { status: 500 });
    }

    try {
      const update = await request.json();
      await handleUpdate(update, env);
      return new Response("OK");
    } catch (error) {
      console.error("Webhook error:", error);
      return new Response("Internal Error", { status: 500 });
    }
  }
};

function cleanText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getTitle(text) {
  return String(text || "")
    .split("\n")
    .map(line => line.trim())
    .find(line => line.length > 0) || "Untitled";
}

function getContentType(message) {
  if (message.photo) return "photo";
  if (message.video) return "video";
  if (message.document) return "document";
  if (message.animation) return "animation";
  if (message.audio) return "audio";
  if (message.voice) return "voice";
  if (message.video_note) return "video_note";
  if (message.sticker) return "sticker";
  return "text";
}

async function handleUpdate(update, env) {
  const message =
    update.channel_post ||
    update.edited_channel_post ||
    update.message ||
    update.edited_message;

  if (!message || !message.chat) return;

  // Save new channel posts
  if (message.chat.type === "channel") {
    await saveChannelPost(message, env);
    return;
  }

  // Search only in groups
  if (
    message.chat.type !== "group" &&
    message.chat.type !== "supergroup"
  ) {
    return;
  }

  // Ignore messages sent by bots
  if (message.from?.is_bot) return;

  const query = message.text || message.caption || "";

  if (!query.trim()) return;
  if (query.startsWith("/")) return;

  await searchMovie(query, message.chat.id, env);
}

async function saveChannelPost(message, env) {
  const username = message.chat.username || "";

  if (!CHANNELS.includes(username)) return;

  const text = message.text || "";
  const caption = message.caption || "";
  const combined = [text, caption].filter(Boolean).join(" ");

  const title = getTitle(combined);
  const searchText = cleanText(
    `${title} ${combined} ${username}`
  );

  await env.DB.prepare(`
    INSERT INTO channel_posts (
      chat_id,
      message_id,
      channel_username,
      title,
      content,
      caption,
      search_text,
      content_type
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chat_id, message_id)
    DO UPDATE SET
      channel_username = excluded.channel_username,
      title = excluded.title,
      content = excluded.content,
      caption = excluded.caption,
      search_text = excluded.search_text,
      content_type = excluded.content_type
  `).bind(
    String(message.chat.id),
    message.message_id,
    username,
    title,
    text,
    caption,
    searchText,
    getContentType(message)
  ).run();

  console.log("Channel post saved:", username, message.message_id);
}

async function telegram(method, data, env) {
  const response = await fetch(
    `https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(data)
    }
  );

  const result = await response.json();

  if (!result.ok) {
    console.error("Telegram API error:", result);
  }

  return result;
}

async function searchMovie(query, groupId, env) {
  const normalized = cleanText(query);

  if (normalized.length < 2) return;

  const searchPattern = `%${normalized}%`;

  const results = await env.DB.prepare(`
    SELECT
      chat_id,
      message_id,
      channel_username,
      title,
      search_text
    FROM channel_posts
    WHERE search_text LIKE ?
       OR LOWER(title) LIKE ?
    ORDER BY
      CASE
        WHEN LOWER(title) = ? THEN 0
        WHEN LOWER(title) LIKE ? THEN 1
        ELSE 2
      END,
      id DESC
    LIMIT 1
  `).bind(
    searchPattern,
    searchPattern,
    normalized,
    searchPattern
  ).all();

  const post = results.results?.[0];

  if (!post) {
    await telegram("sendMessage", {
      chat_id: groupId,
      text: `❌ No matching post found for: ${query}\n\nPlease try another movie or app name.`
    }, env);
    return;
  }

  await telegram("sendMessage", {
    chat_id: groupId,
    text: `🎬 Found: ${post.title}\n📢 Channel: @${post.channel_username}\n\n📥 Original post is below.`
  }, env);

  await telegram("forwardMessage", {
    chat_id: groupId,
    from_chat_id: post.chat_id,
    message_id: post.message_id
  }, env);
}
