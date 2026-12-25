const CHANNELS = [
  "nuviflickhub_kdrama",
  "allmoviesdownloadmultiaudio",
  "thepremiumappsfree",
  "hindi_dub_anime_series_download"
];

const MAX_SEARCH_TOKENS = 8;
const MAX_CANDIDATES = 100;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET") {
      return new Response("NUVI MOVIE SEARCH BOT RUNNING", {
        status: 200
      });
    }

    if (request.method !== "POST" || url.pathname !== "/webhook") {
      return new Response("Not Found", { status: 404 });
    }

    if (!env.BOT_TOKEN || !env.DB || !env.WEBHOOK_SECRET) {
      console.error("Missing required configuration");
      return new Response("Missing configuration", { status: 500 });
    }

    const secret = request.headers.get(
      "X-Telegram-Bot-Api-Secret-Token"
    );

    if (secret !== env.WEBHOOK_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }

    try {
      const update = await request.json();
      await handleUpdate(update, env);

      return new Response("OK", { status: 200 });
    } catch (error) {
      console.error("Webhook error:", error);

      return new Response("Internal Error", {
        status: 500
      });
    }
  }
};

// Normalize search text
function cleanText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Extract first non-empty line as title
function getTitle(text) {
  return String(text || "")
    .split("\n")
    .map(line => line.trim())
    .find(line => line.length > 0) || "Untitled";
}

// Detect Telegram content type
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

// Main update handler
async function handleUpdate(update, env) {
  const message =
    update.channel_post ||
    update.edited_channel_post ||
    update.message ||
    update.edited_message;

  if (!message || !message.chat) return;

  // Channel posts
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

  // Ignore bot messages
  if (message.from?.is_bot) return;

  const query = message.text || message.caption || "";

  if (!query.trim()) return;
  if (query.startsWith("/")) return;

  await searchMovie(query, message.chat.id, env);
}

// Save channel post in D1
async function saveChannelPost(message, env) {
  const username = String(message.chat.username || "")
    .replace(/^@/, "")
    .toLowerCase();

  if (!CHANNELS.includes(username)) return;

  const text = message.text || "";
  const caption = message.caption || "";

  const combined = [text, caption]
    .filter(Boolean)
    .join(" ");

  const title = getTitle(combined);

  const searchText = cleanText(
    `${title} ${combined}`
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

  console.log(
    "Channel post saved:",
    username,
    message.message_id
  );
}

// Telegram API helper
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

  if (!response.ok || !result.ok) {
    console.error("Telegram API error:", result);

    throw new Error(
      result.description || `Telegram API error: ${method}`
    );
  }

  return result;
}

// Calculate search relevance
function calculateScore(query, post) {
  const title = cleanText(post.title);
  const searchText = cleanText(post.search_text);

  const queryTokens = query.split(" ");
  const titleTokens = title.split(" ").filter(Boolean);

  let score = 0;

  // Exact title match
  if (title === query) {
    score += 10000;
  }

  // Full query inside title
  else if (title.includes(query)) {
    score += 5000;
  }

  // Title inside query
  else if (query.includes(title) && title.length > 2) {
    score += 2500;
  }

  let titleMatches = 0;
  let searchMatches = 0;

  for (const token of queryTokens) {
    if (titleTokens.includes(token)) {
      titleMatches++;
    }

    if (searchText.includes(token)) {
      searchMatches++;
    }
  }

  score += titleMatches * 200;
  score += searchMatches * 30;

  // Reward complete title token matching
  if (
    titleTokens.length > 0 &&
    titleMatches === titleTokens.length
  ) {
    score += 300;
  }

  // Reward matching most query words
  if (queryTokens.length > 0) {
    score += Math.round(
      (searchMatches / queryTokens.length) * 200
    );
  }

  return score;
}

// Search movie or app
async function searchMovie(query, groupId, env) {
  const normalized = cleanText(query);

  if (normalized.length < 2) return;

  const tokens = [
    ...new Set(normalized.split(" "))
  ]
    .filter(token => token.length > 1)
    .slice(0, MAX_SEARCH_TOKENS);

  if (!tokens.length) return;

  const conditions = tokens
    .map(() => "search_text LIKE ?")
    .join(" OR ");

  const sql = `
    SELECT
      id,
      chat_id,
      message_id,
      channel_username,
      title,
      search_text
    FROM channel_posts
    WHERE ${conditions}
    ORDER BY id DESC
    LIMIT ${MAX_CANDIDATES}
  `;

  const bindings = tokens.map(
    token => `%${token}%`
  );

  const results = await env.DB.prepare(sql)
    .bind(...bindings)
    .all();

  const candidates = results.results || [];

  if (!candidates.length) {
    await telegram("sendMessage", {
      chat_id: groupId,
      text:
        `❌ No matching post found!\n\n` +
        `🔎 Search: ${query}\n\n` +
        `Please check the spelling and try again.`
    }, env);

    return;
  }

  // Find the best matching post
  const ranked = candidates
    .map(post => ({
      post,
      score: calculateScore(normalized, post)
    }))
    .sort((a, b) => {
      return b.score - a.score ||
        b.post.id - a.post.id;
    });

  const best = ranked[0];

  // Reject very weak matches
  if (best.score < 100) {
    await telegram("sendMessage", {
      chat_id: groupId,
      text:
        `❌ No strong match found for: ${query}\n\n` +
        `Try using the complete movie or app name.`
    }, env);

    return;
  }

  const post = best.post;

  // Send result information
  await telegram("sendMessage", {
    chat_id: groupId,
    text:
      `🎬 MATCH FOUND!\n\n` +
      `📌 Title: ${post.title}\n` +
      `📢 Channel: @${post.channel_username}\n\n` +
      `📥 Original post is being forwarded below.`
  }, env);

  // Forward original channel post
  try {
    await telegram("forwardMessage", {
      chat_id: groupId,
      from_chat_id: post.chat_id,
      message_id: post.message_id
    }, env);

  } catch (error) {
    console.error("Forward failed:", error);

    await telegram("sendMessage", {
      chat_id: groupId,
      text:
        `⚠️ Match found, but the original post ` +
        `could not be forwarded.\n\n` +
        `Please check the bot's channel access.`
    }, env);
  }
}
