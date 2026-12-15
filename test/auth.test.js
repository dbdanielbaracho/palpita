// Testes de cadastro com confirmação por código e de "entrar com Google".
// Rodar com um servidor em AUTH_BASE iniciado com NODE_ENV=test, RESEND_API_KEY e MAIL_FROM falsos (envio simulado).
const test = require('node:test');
const assert = require('node:assert/strict');
const BASE = (process.env.AUTH_BASE || 'http://localhost:3998') + '/api';

function client() {
  let cookie = '';
  return async (path, method = 'GET', body) => {
    const res = await fetch(BASE + path, { method, redirect: 'manual',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc && sc.startsWith('session=')) cookie = sc.split(';')[0];
    const data = await res.json().catch(() => ({}));
    return { status: res.status, location: res.headers.get('location'), ...data };
  };
}

test('cadastro por e-mail exige código antes de negociar (como na Kalshi)', async () => {
  const c = client();
  const r = await c('/register', 'POST', { name: 'Ver', email: `v${Date.now()}@t.com`, password: '123456' });
  assert.equal(r.verify, true); assert.match(r.devCode, /^\d{6}$/);
  assert.equal((await c('/me')).user.email_verified, false);
  const blocked = await c('/orders', 'POST', { marketId: 5, side: 'YES', action: 'BUY', type: 'limit', price: 10, qty: 1 });
  assert.equal(blocked.status, 403); assert.match(blocked.error, /Confirme seu e-mail/);
  assert.equal((await c('/bonus', 'POST')).status, 403);
  const wrong = await c('/email/verify', 'POST', { code: r.devCode === '000000' ? '111111' : '000000' });
  assert.equal(wrong.status, 400);
  assert.equal((await c('/email/verify', 'POST', { code: r.devCode })).ok, true);
  assert.equal((await c('/me')).user.email_verified, true);
  const ok = await c('/orders', 'POST', { marketId: 5, side: 'YES', action: 'BUY', type: 'limit', price: 10, qty: 1 });
  assert.equal(ok.status, 'open');
});

test('código: reenvio limitado a 1 por minuto e no máximo 5 tentativas', async () => {
  const c = client();
  const r = await c('/register', 'POST', { name: 'Lim', email: `l${Date.now()}@t.com`, password: '123456' });
  assert.equal((await c('/email/resend', 'POST')).status, 429);
  const bad = r.devCode === '999999' ? '888888' : '999999';
  for (let i = 0; i < 5; i++) await c('/email/verify', 'POST', { code: bad });
  assert.equal((await c('/email/verify', 'POST', { code: r.devCode })).status, 429);
});

test('Google: sem credenciais configuradas o botão fica desligado; estado inválido é recusado', async () => {
  const p = await client()('/auth/providers');
  assert.equal(p.google, false); assert.equal(p.email_code, true);
  const r = await client()('/auth/google');
  assert.equal(r.status, 302); assert.match(r.location, /erro=google_off/);
});
