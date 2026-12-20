export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  CONTACT_TO: string;
  CONTACT_FROM: string;
  TURNSTILE_SECRET_KEY: string;
  RESEND_API_KEY: string;
}

export interface Deps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  now: () => Date;
}

const MAX_BODY_BYTES = 64 * 1024;
const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const RESEND_URL = 'https://api.resend.com/emails';
// 外部サービスが応答しないとき、送信中のまま待たせ続けないための上限
const OUTBOUND_TIMEOUT_MS = 10_000;

// contact.astro の select の value と表示名
export const CATEGORIES: Record<string, string> = {
  service: 'サービスについて',
  estimate: 'お見積もり依頼',
  partnership: '協業のご相談',
  other: 'その他',
};

interface ContactInput {
  company: string;
  name: string;
  email: string;
  phone: string;
  category: string;
  message: string;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function field(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

// 全角文字などは Resend が受け付けず送信失敗になるため、表示できる ASCII 文字だけを通す
const EMAIL_PATTERN = /^(?=[\x21-\x7e]+$)[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

export function validateContact(
  form: FormData,
): { ok: true; value: ContactInput } | { ok: false; fields: string[] } {
  const value: ContactInput = {
    company: field(form, 'company'),
    name: field(form, 'name'),
    email: field(form, 'email'),
    phone: field(form, 'phone'),
    category: field(form, 'subject'),
    message: field(form, 'message'),
  };
  const fields: string[] = [];
  if (!value.name || value.name.length > 100) fields.push('name');
  if (!value.email || value.email.length > 254 || !EMAIL_PATTERN.test(value.email)) fields.push('email');
  if (value.company.length > 100) fields.push('company');
  if (value.phone.length > 30) fields.push('phone');
  if (!Object.hasOwn(CATEGORIES, value.category)) fields.push('subject');
  if (!value.message || value.message.length > 5000) fields.push('message');
  return fields.length > 0 ? { ok: false, fields } : { ok: true, value };
}

function formatJst(date: Date): string {
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

export function buildMail(input: ContactInput, now: Date): { subject: string; text: string } {
  const categoryLabel = CATEGORIES[input.category] ?? input.category;
  const who = (input.company || input.name).replace(/[\r\n]+/g, ' ');
  const subject = `【お問い合わせ】${categoryLabel} - ${who}`;
  const text = [
    `会社名: ${input.company || '(未入力)'}`,
    `お名前: ${input.name}`,
    `メールアドレス: ${input.email}`,
    `電話番号: ${input.phone || '(未入力)'}`,
    `お問い合わせ種別: ${categoryLabel}`,
    '',
    'お問い合わせ内容:',
    input.message,
    '',
    `送信日時 (JST): ${formatJst(now)}`,
  ].join('\n');
  return { subject, text };
}

async function verifyTurnstile(form: FormData, request: Request, env: Env, deps: Deps): Promise<boolean> {
  const token = field(form, 'cf-turnstile-response');
  if (!token) return false;
  const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token });
  const ip = request.headers.get('CF-Connecting-IP');
  if (ip) body.set('remoteip', ip);
  try {
    const res = await deps.fetch(TURNSTILE_URL, {
      method: 'POST',
      body,
      signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error('turnstile_http_error', res.status);
      return false;
    }
    const data: unknown = await res.json();
    return typeof data === 'object' && data !== null && 'success' in data && data.success === true;
  } catch {
    console.error('turnstile_request_failed');
    return false;
  }
}

// 上限を超えた時点で読み込みを打ち切り null を返す
async function readLimited(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function handleContact(request: Request, env: Env, deps: Deps): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
  }
  const length = Number(request.headers.get('Content-Length') ?? '0');
  if (length > MAX_BODY_BYTES) return json({ ok: false, error: 'payload_too_large' }, 413);

  // Content-Length が無い・偽られた場合に備え、読み込んだバイト数で上限を判定する
  const bytes = await readLimited(request.body, MAX_BODY_BYTES);
  if (bytes === null) return json({ ok: false, error: 'payload_too_large' }, 413);

  let form: FormData;
  try {
    form = await new Response(bytes, {
      headers: { 'content-type': request.headers.get('content-type') ?? '' },
    }).formData();
  } catch {
    return json({ ok: false, error: 'invalid_input', fields: [] }, 400);
  }

  const parsed = validateContact(form);
  if (!parsed.ok) return json({ ok: false, error: 'invalid_input', fields: parsed.fields }, 400);

  // secret の登録漏れは利用者には直せないので、入力の誤りや確認失敗と区別してログに残す
  if (!env.TURNSTILE_SECRET_KEY || !env.RESEND_API_KEY) {
    console.error('missing_secret');
    return json({ ok: false, error: 'send_failed' }, 502);
  }

  if (!(await verifyTurnstile(form, request, env, deps))) {
    return json({ ok: false, error: 'turnstile_failed' }, 403);
  }

  const { subject, text } = buildMail(parsed.value, deps.now());
  try {
    const res = await deps.fetch(RESEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.CONTACT_FROM,
        to: [env.CONTACT_TO],
        reply_to: parsed.value.email,
        subject,
        text,
      }),
      signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error('resend_http_error', res.status);
      return json({ ok: false, error: 'send_failed' }, 502);
    }
  } catch {
    console.error('resend_request_failed');
    return json({ ok: false, error: 'send_failed' }, 502);
  }
  return json({ ok: true }, 200);
}

// Safari は動画を範囲指定で取りに来て、206 が返らないと再生しない。静的アセット配信は範囲指定に
// 対応せず常に全体を返すため、ここで切り出す。複数範囲や不正な指定は無視して全体を返す（RFC 9110）。
export async function serveVideoRange(request: Request, asset: Response): Promise<Response> {
  if (asset.status !== 200 || !asset.headers.get('Content-Type')?.startsWith('video/')) return asset;
  const headers = new Headers(asset.headers);
  headers.set('Accept-Ranges', 'bytes');
  const full = () => new Response(asset.body, { status: 200, headers });

  const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range')?.trim() ?? '');
  if (request.method !== 'GET' || !match || (!match[1] && !match[2])) return full();
  // 途中まで取得したあとに動画が差し替わっていたら、継ぎ足さずに全体を返す
  const ifRange = request.headers.get('If-Range');
  if (ifRange && (ifRange.startsWith('W/') || ifRange !== asset.headers.get('ETag'))) return full();
  if (match[1] && match[2] && Number(match[1]) > Number(match[2])) return full();

  const bytes = await asset.arrayBuffer();
  const size = bytes.byteLength;
  // 「bytes=-500」は末尾の 500 バイト
  const start = match[1] ? Number(match[1]) : Math.max(size - Number(match[2]), 0);
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start >= size) {
    headers.delete('Content-Length');
    headers.set('Content-Range', `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  headers.set('Content-Length', String(end - start + 1));
  return new Response(bytes.slice(start, end + 1), { status: 206, headers });
}

export async function handleRequest(request: Request, env: Env, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  if (url.hostname === 'www.xiknot.com') {
    return Response.redirect(`https://xiknot.com${url.pathname}${url.search}`, 301);
  }
  if (url.pathname === '/api/contact') return handleContact(request, env, deps);
  return serveVideoRange(request, await env.ASSETS.fetch(request));
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env, {
      fetch: (input, init) => fetch(input, init),
      now: () => new Date(),
    });
  },
};
