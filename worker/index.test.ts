import { describe, expect, it, vi } from 'vitest';
import { handleRequest, serveVideoRange, type Deps, type Env } from './index';

const NOW = new Date('2026-10-11T03:04:05Z'); // JST 12:04:05

function setup(opts: { turnstileOk?: boolean; resendStatus?: number } = {}) {
  const { turnstileOk = true, resendStatus = 200 } = opts;
  const calls: { url: string; init?: RequestInit }[] = [];
  const deps: Deps = {
    now: () => NOW,
    fetch: vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('turnstile')) return Response.json({ success: turnstileOk });
      return new Response('{}', { status: resendStatus });
    }),
  };
  const assets = vi.fn(async () => new Response('asset'));
  const env: Env = {
    ASSETS: { fetch: assets },
    CONTACT_TO: 'to@example.com',
    CONTACT_FROM: 'XiKnot <form@example.com>',
    TURNSTILE_SECRET_KEY: 'secret',
    RESEND_API_KEY: 'resend-key',
  };
  const resendCalls = () => calls.filter((c) => c.url.includes('resend'));
  return { deps, env, assets, calls, resendCalls };
}

function post(fields: Record<string, string>) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return new Request('https://xiknot.com/api/contact', { method: 'POST', body: form });
}

const valid = {
  company: '株式会社テスト',
  name: '山田 太郎',
  email: 'taro@example.com',
  phone: '03-1234-5678',
  subject: 'estimate',
  message: 'お見積もりをお願いします',
  'cf-turnstile-response': 'token',
};

describe('ルーティング', () => {
  it('www は apex へ path と query を保って 301 で移る', async () => {
    const { deps, env } = setup();
    const res = await handleRequest(new Request('https://www.xiknot.com/about?x=1'), env, deps);
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('https://xiknot.com/about?x=1');
  });

  it('静的パスは ASSETS に渡す', async () => {
    const { deps, env, assets } = setup();
    const res = await handleRequest(new Request('https://xiknot.com/contact'), env, deps);
    expect(await res.text()).toBe('asset');
    expect(assets).toHaveBeenCalledOnce();
  });

  it('GET /api/contact は 405', async () => {
    const { deps, env } = setup();
    const res = await handleRequest(new Request('https://xiknot.com/api/contact'), env, deps);
    expect(res.status).toBe(405);
  });
});

describe('動画の範囲指定', () => {
  const video = () =>
    new Response('0123456789', { headers: { 'Content-Type': 'video/mp4', ETag: '"v1"', 'X-Frame-Options': 'SAMEORIGIN' } });
  const get = (headers: Record<string, string>, method = 'GET') =>
    new Request('https://xiknot.com/a.mp4', { method, headers });

  it.each([
    ['bytes=0-1', '01', 'bytes 0-1/10'],
    ['bytes=4-', '456789', 'bytes 4-9/10'],
    ['bytes=-3', '789', 'bytes 7-9/10'],
    ['bytes=-99', '0123456789', 'bytes 0-9/10'],
    ['bytes=8-99', '89', 'bytes 8-9/10'],
  ])('%s は 206 で該当部分を返す', async (range, body, contentRange) => {
    const res = await serveVideoRange(get({ Range: range }), video());
    expect(res.status).toBe(206);
    expect(res.headers.get('Content-Range')).toBe(contentRange);
    expect(res.headers.get('Content-Length')).toBe(String(body.length));
    expect(res.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
    expect(await res.text()).toBe(body);
  });

  it.each(['bytes=10-', 'bytes=-0'])('範囲外の %s は 416', async (range) => {
    const res = await serveVideoRange(get({ Range: range }), video());
    expect(res.status).toBe(416);
    expect(res.headers.get('Content-Range')).toBe('bytes */10');
  });

  it.each([
    ['指定なし', {}],
    ['複数範囲', { Range: 'bytes=0-1,3-4' }],
    ['始点が終点より後', { Range: 'bytes=5-2' }],
    ['不正な形式', { Range: 'bytes=-' }],
    ['If-Range が不一致', { Range: 'bytes=0-1', 'If-Range': '"old"' }],
  ])('%s は 200 で全体を返す', async (_label, headers: Record<string, string>) => {
    const res = await serveVideoRange(get(headers), video());
    expect(res.status).toBe(200);
    expect(res.headers.get('Accept-Ranges')).toBe('bytes');
    expect(await res.text()).toBe('0123456789');
  });

  it('If-Range が一致すれば 206', async () => {
    const res = await serveVideoRange(get({ Range: 'bytes=0-1', 'If-Range': '"v1"' }), video());
    expect(res.status).toBe(206);
  });

  it('HEAD と 304 と動画以外には範囲指定を適用しない', async () => {
    expect((await serveVideoRange(get({ Range: 'bytes=0-1' }, 'HEAD'), video())).status).toBe(200);
    const notModified = new Response(null, { status: 304 });
    expect(await serveVideoRange(get({ Range: 'bytes=0-1' }), notModified)).toBe(notModified);
    const html = new Response('html', { headers: { 'Content-Type': 'text/html' } });
    expect(await serveVideoRange(get({ Range: 'bytes=0-1' }), html)).toBe(html);
  });
});

describe('入力検証', () => {
  const cases: [string, Record<string, string>, string][] = [
    ['name 欠落', { ...valid, name: '' }, 'name'],
    ['空白だけの name は欠落扱い', { ...valid, name: '   ' }, 'name'],
    ['name が 101 字', { ...valid, name: 'あ'.repeat(101) }, 'name'],
    ['email 欠落', { ...valid, email: '' }, 'email'],
    ['不正な email', { ...valid, email: 'not-an-email' }, 'email'],
    ['email が 255 字', { ...valid, email: `${'a'.repeat(250)}@b.cc` }, 'email'],
    ['全角を含む email', { ...valid, email: 'たろう@example.com' }, 'email'],
    ['company が 101 字', { ...valid, company: 'a'.repeat(101) }, 'company'],
    ['phone が 31 字', { ...valid, phone: '1'.repeat(31) }, 'phone'],
    ['不正な category', { ...valid, subject: 'hack' }, 'subject'],
    ['空の category', { ...valid, subject: '' }, 'subject'],
    ['message 欠落', { ...valid, message: '' }, 'message'],
    ['message が 5001 字', { ...valid, message: 'a'.repeat(5001) }, 'message'],
  ];
  it.each(cases)('%s は 400 で外部を呼ばない', async (_label, fields, bad) => {
    const { deps, env, calls } = setup();
    const res = await handleRequest(post(fields), env, deps);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: 'invalid_input', fields: expect.arrayContaining([bad]) });
    expect(calls).toHaveLength(0);
  });

  it('Content-Length が 64KB 超なら 413', async () => {
    const { deps, env } = setup();
    const req = new Request('https://xiknot.com/api/contact', {
      method: 'POST',
      headers: { 'Content-Length': String(64 * 1024 + 1) },
      body: new FormData(),
    });
    const res = await handleRequest(req, env, deps);
    expect(res.status).toBe(413);
  });
});

describe('本文サイズ上限', () => {
  const boundary = 'X';
  // 指定サイズちょうどの multipart 本文を作る（未使用の pad 項目で長さを調整）
  function multipartOfSize(size: number): Uint8Array {
    const build = (msg: string) => {
      const parts: Record<string, string> = { ...valid, pad: msg }; // 検証対象外の項目で長さを調整
      let t = '';
      for (const [k, v] of Object.entries(parts)) {
        t += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
      }
      return new TextEncoder().encode(`${t}--${boundary}--\r\n`);
    };
    const base = build('').byteLength;
    return build('a'.repeat(size - base));
  }
  function streamRequest(bytes: Uint8Array) {
    // Content-Length を付けないストリーム本文（チャンク送信相当）
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.byteLength; i += 8192) c.enqueue(bytes.slice(i, i + 8192));
        c.close();
      },
    });
    return new Request('https://xiknot.com/api/contact', {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: stream,
      duplex: 'half',
    } as RequestInit);
  }

  it('Content-Length 無しで 64KB 超のストリームは 413 で外部を呼ばない', async () => {
    const { deps, env, calls } = setup();
    const res = await handleRequest(streamRequest(multipartOfSize(64 * 1024 + 1)), env, deps);
    expect(res.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it('ちょうど 64KB の本文は受け付ける（境界値）', async () => {
    const { deps, env } = setup();
    const res = await handleRequest(streamRequest(multipartOfSize(64 * 1024)), env, deps);
    expect(res.status).toBe(200);
  });
});

describe('Turnstile と送信', () => {
  it('Turnstile トークン無しは 403 で Resend を呼ばない', async () => {
    const { deps, env, calls } = setup();
    const { 'cf-turnstile-response': _, ...rest } = valid;
    const res = await handleRequest(post(rest), env, deps);
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('Turnstile 検証失敗は 403 で Resend を呼ばない', async () => {
    const { deps, env, resendCalls } = setup({ turnstileOk: false });
    const res = await handleRequest(post(valid), env, deps);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, error: 'turnstile_failed' });
    expect(resendCalls()).toHaveLength(0);
  });

  it('Resend が 500 なら 502', async () => {
    const { deps, env } = setup({ resendStatus: 500 });
    const res = await handleRequest(post(valid), env, deps);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: 'send_failed' });
  });

  it.each(['RESEND_API_KEY', 'TURNSTILE_SECRET_KEY'] as const)('%s が未登録なら 502 で外部を呼ばない', async (key) => {
    const { deps, env, calls } = setup();
    const res = await handleRequest(post(valid), { ...env, [key]: '' }, deps);
    expect(res.status).toBe(502);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['turnstile', 403, 'turnstile_failed'],
    ['resend', 502, 'send_failed'],
  ])('%s への通信が時間切れでもエラーを返す', async (service, status, error) => {
    const { deps, env } = setup();
    const ok = deps.fetch;
    const res = await handleRequest(post(valid), env, {
      ...deps,
      fetch: async (url, init) => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        if (url.includes(service)) throw new DOMException('timeout', 'TimeoutError');
        return ok(url, init);
      },
    });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ ok: false, error });
  });

  it('正常系: Resend に from/to/reply_to/subject/text が渡る', async () => {
    const { deps, env, calls, resendCalls } = setup();
    const res = await handleRequest(post(valid), env, deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    // Turnstile には secret・response が渡る
    const ts = String(calls[0].init?.body);
    expect(ts).toContain('secret=secret');
    expect(ts).toContain('response=token');

    const [call] = resendCalls();
    expect(new Headers(call.init?.headers).get('Authorization')).toBe('Bearer resend-key');
    const mail = JSON.parse(String(call.init?.body));
    expect(mail.from).toBe('XiKnot <form@example.com>');
    expect(mail.to).toEqual(['to@example.com']);
    expect(mail.reply_to).toBe('taro@example.com');
    expect(mail.subject).toBe('【お問い合わせ】お見積もり依頼 - 株式会社テスト');
    expect(mail.text).toContain('お名前: 山田 太郎');
    expect(mail.text).toContain('お問い合わせ内容:\nお見積もりをお願いします');
    expect(mail.text).toContain('送信日時 (JST): 2026/10/11 12:04:05');
  });

  it('会社名が無ければ subject に氏名を使い、改行は除去する', async () => {
    const { deps, env, resendCalls } = setup();
    await handleRequest(post({ ...valid, company: '', name: '山田\r\nBcc: x@evil.com' }), env, deps);
    const mail = JSON.parse(String(resendCalls()[0].init?.body));
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.subject).toBe('【お問い合わせ】お見積もり依頼 - 山田 Bcc: x@evil.com');
  });
});
