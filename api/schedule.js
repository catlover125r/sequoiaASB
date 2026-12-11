// Schedule finder API (/schedulefinder).
//   GET /api/schedule?id=822362  -> one student's name, grade and period-by-period schedule
//
// Exact 6-digit ID only. There is no name or partial search, so a schedule is only shown
// to someone who already has the student's full ID.
//
// Schedules live in Redis under sf:s:<id> (loaded from the roster CSV by
// "Backt to school night/scripts/load_redis.mjs"). The roster never goes in this repo.

const { Redis } = require('@upstash/redis');

const RATE_LIMIT_PER_MIN = 30;

let client = null;
function redis() {
  if (client) return client;
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('redis not configured');
  client = new Redis({ url, token, automaticDeserialization: false });
  return client;
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.headers['x-real-ip'] || 'unknown';
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');

  if (req.method !== 'GET') return res.status(405).json({ error: 'method_not_allowed' });

  const id = String((req.query && req.query.id) || '');
  if (!/^\d{6}$/.test(id)) return res.status(404).json({ error: 'not_found' });

  try {
    const r = redis();
    const key = `sf:rl:${clientIp(req)}:${Math.floor(Date.now() / 60000)}`;
    const hits = await r.incr(key);
    if (hits === 1) await r.expire(key, 70);
    if (hits > RATE_LIMIT_PER_MIN) return res.status(429).json({ error: 'too_many_requests' });

    const raw = await r.get(`sf:s:${id}`);
    if (!raw) return res.status(404).json({ error: 'not_found' });
    return res.status(200).json(JSON.parse(raw));
  } catch (err) {
    console.error('schedule error', err.message);
    return res.status(500).json({ error: 'server_error' });
  }
};
