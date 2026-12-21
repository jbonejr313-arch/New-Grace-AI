const { GoogleGenerativeAI } = require("@google/generative-ai");
const guard = require("../lib/guard");
const models = require("../lib/models");

// Must match the radio button values in study/builder.html
const ALLOWED_AUDIENCES = ["Personal study", "Small group (2-8 people)", "Youth group", "Adult Sunday school class"];
const ALLOWED_LENGTHS = ["3", "5", "7"];
const ALLOWED_DEPTHS = ["Introductory", "Intermediate", "Deep dive"];

exports.handler = async function(event) {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'POST, OPTIONS'
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers, body: "" };
  }

  if (event.httpMethod !== "POST") {
    return { statusCode: 405, headers, body: JSON.stringify({ error: "Method Not Allowed" }) };
  }

  let quotaUserId = null;

  try {
    // 1. Must be signed in
    const user = await guard.getUserFromEvent(event);
    if (!user) {
      return guard.json(401, headers, { error: "auth_required", message: "Please sign in to build a study." });
    }

    let body;
    try {
      body = JSON.parse(event.body || "{}");
    } catch (e) {
      return guard.json(400, headers, { error: "Invalid request" });
    }

    // 2. Validate inputs (only the options the form offers)
    const topic = typeof body.topic === "string" ? body.topic.trim() : "";
    if (!topic) {
      return guard.json(400, headers, { error: "No topic provided" });
    }
    if (topic.length > guard.MAX_TOPIC_CHARS) {
      return guard.json(413, headers, {
        error: "too_long",
        message: "Please keep your topic under " + guard.MAX_TOPIC_CHARS + " characters."
      });
    }
    const audience = ALLOWED_AUDIENCES.includes(body.audience) ? body.audience : ALLOWED_AUDIENCES[0];
    const length = ALLOWED_LENGTHS.includes(String(body.length)) ? String(body.length) : "3";
    const depth = ALLOWED_DEPTHS.includes(body.depth) ? body.depth : ALLOWED_DEPTHS[0];

    // 3. Daily limit (failed generations are refunded below)
    const quota = await guard.consumeQuota(user.id, "study");
    if (!quota.allowed) {
      return guard.json(429, headers, {
        error: "daily_limit",
        message: "You've reached today's limit of " + quota.limit + " studies. Your limit resets at midnight Central Time. Come back tomorrow!"
      });
    }
    quotaUserId = user.id;

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY is missing");
    }

    const genAI = new GoogleGenerativeAI(apiKey);

    const prompt = `Generate a ${length}-day Reformed Bible study on "${topic}" for ${audience} at ${depth} level.

Return ONLY a valid JSON object with this exact structure (no markdown, no code fences, just the JSON):
{
  "title": "Study title",
  "overview": "2-3 sentence description",
  "days": [
    {
      "day": 1,
      "title": "Day title",
      "passage": "Book Chapter:Verse-Verse",
      "observation_questions": ["q1", "q2", "q3"],
      "interpretation_questions": ["q1", "q2"],
      "application_prompts": ["prompt1", "prompt2"],
      "confessional_anchor": {
        "source": "WCF Chapter X or Heidelberg Q&A XX",
        "quote": "Relevant excerpt"
      },
      "theologian_quote": {
        "author": "Name",
        "source": "Book title",
        "quote": "Quote text"
      }
    }
  ]
}

Requirements:
- Every question must be grounded in the Reformed confessional tradition (Westminster Confession 1647, Three Forms of Unity)
- Observation questions should be inductive (what does the text say?)
- Interpretation questions should surface theological depth and doctrinal implications
- Application prompts should connect doctrine to everyday life for a young adult
- Confessional anchors should reference specific WCF chapters or Heidelberg Catechism Q&A numbers
- Theologian quotes should come from Calvin, Owen, Bavinck, Sproul, Lloyd-Jones, Beeke, or similar Reformed authors
- Use ESV translation references
- Each day must have 3-4 observation questions, 2-3 interpretation questions, and 1-2 application prompts`;

    // Picks the model (Flash only, adapts if Google retires one) — see Netlify/lib/models.js
    // A reply that isn't a valid study throws, so the next model gets a turn.
    const outcome = await models.generateWithFallback(apiKey, async function(modelName) {
      const model = genAI.getGenerativeModel({ model: modelName });
      const genResult = await model.generateContent(prompt);
      const text = genResult.response.text();

      // Extract JSON from response (handle potential markdown wrapping)
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      const study = JSON.parse(jsonMatch ? jsonMatch[0] : text);
      if (!study || !study.title || !Array.isArray(study.days)) {
        throw new Error("Study response missing title or days");
      }
      return study;
    });
    const result = outcome.result;
    console.log("Study generated with " + outcome.model);

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ study: result })
    };

  } catch (error) {
    console.error("Study generation error:", error);
    if (quotaUserId) await guard.refundQuota(quotaUserId, "study");
    return guard.json(500, headers, { error: "Failed to generate study" });
  }
};
