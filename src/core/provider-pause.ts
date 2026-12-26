import type { ProviderResponse } from '@earendil-works/pi-ai';
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

export class ProviderPause extends Error {
  constructor(message: string, readonly kind: 'rate' | 'blocked', readonly until?: number) {
    super(message);
    this.name = 'ProviderPause';
  }
}

function future(at: number | undefined, now: number) {
  return at !== undefined && at > now && at <= 8.64e15 ? at : undefined;
}

function headerReset(headers: Headers, now: number) {
  const retry = headers.get('retry-after');
  if (retry) {
    const at = future(Number.isFinite(Number(retry)) ? now + Number(retry) * 1000 : Date.parse(retry), now);
    if (at) return at;
  }
  const prefix = 'anthropic-ratelimit-unified-';
  const reset = (key: string) => future(Number(headers.get(`${prefix}${key}reset`)) * 1000, now);
  const windows = ['5h-', '7d-', 'overage-'].flatMap(key => {
    const at = reset(key);
    return at ? [{ at, status: headers.get(`${prefix}${key}status`) }] : [];
  });
  // Only a window this response says is rejected explains the 429; an allowed one's reset may be days away.
  const rejected = windows.filter(w => w.status === 'rejected');
  if (rejected.length) return Math.max(...rejected.map(w => w.at));
  return headers.get(`${prefix}status`) === 'rejected' ? reset('') : undefined;
}

/** SDK failures may arrive as thrown HTTP errors, or flattened into a pi-ai error message. */
export function providerPause(error: unknown, response?: ProviderResponse) {
  if (error instanceof ProviderPause) return error;
  const obj = record(error) ? error : {}, detail = record(obj.error) ? obj.error : {};
  const message = String(obj.errorMessage ?? obj.message ?? detail.message ?? error);
  const text = [message, obj.code, obj.type, detail.code, detail.type].join(' ');
  const status = Number(obj.status ?? obj.statusCode ?? response?.status);
  // A spend limit can come as a 429, but waiting does not lift it.
  if (status === 401 || status === 403 || /(?<![a-z0-9])(?:401|403)(?![a-z0-9])|authentication_error|permission_error|enforced_spend_limit_reached/i.test(text))
    return new ProviderPause(message, 'blocked');
  if (status !== 429 && !/(?<![a-z0-9])429(?![a-z0-9])|rate_limit_error|usage[ _]limit|Claude accounts cooling down/i.test(text)) return;
  const headers = new Headers(response?.headers);
  if (obj.headers instanceof Headers || record(obj.headers)) {
    for (const [key, value] of new Headers(obj.headers as HeadersInit)) headers.set(key, value);
  }
  const now = Date.now();
  // Codex says when in its text: pi-ai's "Try again in ~N min.", or the body's resets_at in seconds.
  const minutes = /try again in ~?(\d+(?:\.\d+)?) ?min/i.exec(message)?.[1], resetsAt = /"resets_at"\s*:\s*(\d+)/.exec(message)?.[1];
  const said = future(minutes ? now + Number(minutes) * 60_000 : Number(resetsAt) * 1000, now);
  // Nothing else is trusted: limits.json may be another model's or account's bucket, so memory's short backoff applies.
  return new ProviderPause(message, 'rate', headerReset(headers, now) ?? said);
}
