// Picks which Gemini model answers a request, and adapts when Google retires one.
//
// 1. Try the preferred models in order (cheap Flash models only, never Pro).
//    Override without a code change by setting GEMINI_MODELS in Netlify,
//    e.g. "gemini-3-flash,gemini-2.5-flash".
// 2. If a model no longer exists (404), remember that and ask Google which
//    models this key can use, then fall back to the newest Flash model it offers.
// 3. Stop right away on account problems (no credit, bad key): every model
//    would fail the same way, so retrying only wastes time.

const DEFAULT_MODELS = ["gemini-2.5-flash", "gemini-2.0-flash"];
const MAX_ATTEMPTS = 3;                       // models tried per request
const DISCOVERY_TTL_MS = 6 * 60 * 60 * 1000;  // re-check Google's model list every 6 hours

// Never use these, even if Google offers them (cost, or not a text-chat model)
const EXCLUDED = /pro|ultra|image|tts|audio|live|embed|vision|native|thinking|learnlm|robotics|computer|aqa|gemma|exp/i;

// Remembered while the function stays warm (Netlify reuses instances between requests)
const retired = new Set();
let discovered = null;
let discoveredAt = 0;

function preferredModels() {
  const fromEnv = (process.env.GEMINI_MODELS || "")
    .split(",")
    .map(function(s) { return s.trim(); })
    .filter(function(s) { return s && !EXCLUDED.test(s); });
  return fromEnv.length ? fromEnv : DEFAULT_MODELS;
}

function statusOf(err) {
  if (err && typeof err.status === "number") return err.status;
  const m = /\[(\d{3})[ \]]/.exec((err && err.message) || "");
  return m ? Number(m[1]) : 0;
}

// Highest version first: "gemini-3-flash" > "gemini-2.5-flash" > "gemini-2.0-flash"
function versionOf(name) {
  const m = /gemini-(\d+)(?:\.(\d+))?/.exec(name);
  return m ? Number(m[1]) * 100 + Number(m[2] || 0) : 0;
}

// Rank: stable full Flash, then stable Flash-Lite, then previews; newest first within each
function rank(name) {
  const preview = /preview|latest/.test(name) ? 2 : 0;
  const lite = /lite/.test(name) ? 1 : 0;
  return (preview + lite) * 10000 - versionOf(name);
}

// Asks Google which models this API key can use for text generation.
async function discoverModels(apiKey) {
  if (discovered && Date.now() - discoveredAt < DISCOVERY_TTL_MS) return discovered;
  try {
    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=" + encodeURIComponent(apiKey));
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    discovered = (data.models || [])
      .filter(function(m) { return (m.supportedGenerationMethods || []).includes("generateContent"); })
      .map(function(m) { return String(m.name || "").replace(/^models\//, ""); })
      .filter(function(name) { return /^gemini-/.test(name) && /flash/.test(name) && !EXCLUDED.test(name); })
      .sort(function(a, b) { return rank(a) - rank(b); });
    discoveredAt = Date.now();
    console.log("Discovered Gemini models:", discovered.join(", ") || "(none)");
  } catch (e) {
    console.log("Model discovery failed:", e.message);
    discovered = discovered || [];
  }
  return discovered;
}

// Runs attempt(modelName) on one model after another until one succeeds.
// attempt should return the finished result, or throw to move on to the next model.
// Returns { result, model }.
async function generateWithFallback(apiKey, attempt) {
  const tried = new Set();
  let queue = preferredModels().filter(function(m) { return !retired.has(m); });
  let discoveredYet = false;
  let lastError = null;

  // If every preferred model is known to be retired, go straight to discovery
  if (queue.length === 0) {
    queue = (await discoverModels(apiKey)).slice();
    discoveredYet = true;
  }

  while (tried.size < MAX_ATTEMPTS) {
    const model = queue.shift();
    if (!model) {
      if (discoveredYet) break;
      discoveredYet = true;
      queue = (await discoverModels(apiKey)).filter(function(m) { return !tried.has(m) && !retired.has(m); });
      continue;
    }
    if (tried.has(model)) continue;
    tried.add(model);

    try {
      console.log("Trying model:", model);
      const result = await attempt(model);
      return { result: result, model: model };
    } catch (err) {
      lastError = err;
      const status = statusOf(err);
      console.log("Model " + model + " failed (" + (status || "no status") + "):", err.message);

      // Account-level problems: every model fails the same way, so stop now
      if (status === 401 || status === 402 || status === 403) break;

      // Model retired or renamed: remember it, and look up what Google offers now
      if (status === 404) {
        retired.add(model);
        if (!discoveredYet) {
          discoveredYet = true;
          const fresh = (await discoverModels(apiKey)).filter(function(m) { return !tried.has(m) && !retired.has(m); });
          queue = queue.concat(fresh.filter(function(m) { return !queue.includes(m); }));
        }
      }
      // Anything else (overloaded, rate limited, bad output): just try the next model
    }
  }

  throw lastError || new Error("No Gemini model available");
}

module.exports = { generateWithFallback, DEFAULT_MODELS };
