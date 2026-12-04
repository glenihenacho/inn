import { q } from './db.js';
import { HttpError, background } from './http.js';

/**
 * Fixed-window counter stored in Postgres. Throws 429 once `limit` hits within `windowSec`.
 */
export async function rateLimit(key, limit, windowSec, message) {
  const r = await q(
    `insert into rate_limits (key, window_start, count) values ($1, now(), 1)
     on conflict (key) do update set
       count = case when rate_limits.window_start < now() - make_interval(secs => $2::double precision)
                    then 1 else rate_limits.count + 1 end,
       window_start = case when rate_limits.window_start < now() - make_interval(secs => $2::double precision)
                           then now() else rate_limits.window_start end
     returning count`,
    [key.slice(0, 200), windowSec]
  );
  if (Math.random() < 0.01) background(q(`delete from rate_limits where window_start < now() - interval '2 days'`), 'rate limit cleanup');
  if (r.rows[0].count > limit) {
    throw new HttpError(429, 'rate_limited', message || 'Too many tries. Wait a few minutes and try again.');
  }
}
