// Shared protection for the AI functions: sign-in check + daily limits.
// Lives outside Netlify/Functions so Netlify doesn't deploy it as its own endpoint.
const { createClient } = require("@supabase/supabase-js");

const DAILY_LIMITS = {
  chat: 30,   // chat messages per user per day
  study: 5    // study generations per user per day
};

const MAX_MESSAGE_CHARS = 4000;        // one chat message
const MAX_HISTORY_MESSAGES = 10;       // past messages sent along for context
const MAX_HISTORY_ITEM_CHARS = 6000;   // each past message (AI replies can be long)
const MAX_TOPIC_CHARS = 300;           // study builder topic

let adminClient = null;

function getAdmin() {
  if (adminClient) return adminClient;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) throw new Error("Supabase server credentials not configured");
  adminClient = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  return adminClient;
}

// Returns the signed-in Supabase user for this request, or null.
async function getUserFromEvent(event) {
  const h = event.headers || {};
  const auth = h.authorization || h.Authorization || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  try {
    const { data, error } = await getAdmin().auth.getUser(match[1]);
    if (error || !data || !data.user) return null;
    return data.user;
  } catch (e) {
    console.log("Auth check failed:", e.message);
    return null;
  }
}

// Atomically uses one unit of today's allowance.
// Returns { allowed, used, limit }.
async function consumeQuota(userId, kind) {
  const limit = DAILY_LIMITS[kind];
  const { data, error } = await getAdmin().rpc("consume_ai_quota", {
    p_user_id: userId,
    p_kind: kind,
    p_limit: limit
  });
  if (error) throw new Error("Quota check failed: " + error.message);
  if (data === -1) return { allowed: false, used: limit, limit };
  return { allowed: true, used: data, limit };
}

// Gives back one unit when the AI call failed, so errors don't cost the user.
async function refundQuota(userId, kind) {
  try {
    await getAdmin().rpc("refund_ai_quota", { p_user_id: userId, p_kind: kind });
  } catch (e) {
    console.log("Quota refund failed:", e.message);
  }
}

function json(statusCode, headers, body) {
  return { statusCode, headers, body: JSON.stringify(body) };
}

module.exports = {
  DAILY_LIMITS,
  MAX_MESSAGE_CHARS,
  MAX_HISTORY_MESSAGES,
  MAX_HISTORY_ITEM_CHARS,
  MAX_TOPIC_CHARS,
  getUserFromEvent,
  consumeQuota,
  refundQuota,
  json
};
