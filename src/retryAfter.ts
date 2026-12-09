/**
 * Parse an HTTP `Retry-After` header value into a delay in milliseconds.
 *
 * Both forms from RFC 9110 §10.2.3 are accepted:
 *  - delay-seconds: a non-negative integer, e.g. `120`
 *  - HTTP-date:     e.g. `Wed, 21 Oct 2026 07:28:00 GMT`
 *
 * Returns null when the value is absent or unparseable, so the caller falls
 * back to its own policy. A date in the past yields 0.
 */
export function parseRetryAfter(
  value: string | null | undefined,
  now: number = Date.now(),
): number | null {
  if (value == null) return null;
  const v = value.trim();
  if (v === '') return null;

  if (/^\d+$/.test(v)) {
    const seconds = Number(v);
    return Number.isFinite(seconds) ? seconds * 1000 : null;
  }

  // Only attempt a date for something that looks like one: `Date.parse` is
  // lenient enough to turn "1.5" or "-3" into a timestamp.
  if (!/[a-z]/i.test(v)) return null;
  const at = Date.parse(v);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}
