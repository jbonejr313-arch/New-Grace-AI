// netlify/functions/keep-awake.js
// Runs once a day (schedule in netlify.toml) and makes one tiny database read,
// so Supabase's free plan never sees a week of inactivity and pauses the project.
// Scheduled functions can't be triggered by visiting their URL on the live site.
const { createClient } = require("@supabase/supabase-js");

exports.handler = async function() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) {
    console.log("keep-awake: Supabase credentials not configured");
    return { statusCode: 500 };
  }

  const supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { count, error } = await supabase
    .from("profiles")
    .select("id", { count: "exact", head: true });

  if (error) {
    console.log("keep-awake: database read failed:", error.message);
    return { statusCode: 500 };
  }

  console.log("keep-awake: database reached, " + count + " profiles");
  return { statusCode: 200 };
};
