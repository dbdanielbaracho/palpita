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

// Cliente que guarda todos os cookies (sessão, etapa do código e aparelho confiável)
function jar() {
  const ck = {};
  const call = async (path, method = 'GET', body) => {
    const cookie = Object.entries(ck).map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(BASE + path, { method, redirect: 'manual',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    for (const sc of res.headers.getSetCookie()) {
      const [kv] = sc.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (!v || /Expires=Thu, 01 Jan 1970/i.test(sc)) delete ck[k]; else ck[k] = v;
    }
    const data = await res.json().catch(() => ({}));
    return { status: res.status, ...data };
  };
  call.cookies = ck;
  return call;
}
async function verifiedAccount() {
  const c = jar(), email = `m${Date.now()}${Math.floor(Math.random() * 1e4)}@t.com`;
  const r = await c('/register', 'POST', { name: 'Mfa', email, password: '123456' });
  await c('/email/verify', 'POST', { code: r.devCode });
  await c('/logout', 'POST');
  return email;
}

test('login com senha pede o código enviado ao e-mail (como na Kalshi)', async () => {
  const email = await verifiedAccount(), c = jar();
  const r = await c('/login', 'POST', { email, password: '123456' });
  assert.equal(r.mfa, true); assert.match(r.devCode, /^\d{6}$/); assert.match(r.email, /\*/);
  assert.equal((await c('/me')).user, null);                               // ainda não entrou
  assert.equal((await c('/login/code', 'POST', { code: r.devCode === '000000' ? '111111' : '000000' })).status, 400);
  assert.equal((await c('/login/code/resend', 'POST')).status, 429);       // reenvio só depois de 1 minuto
  assert.equal((await c('/login/code', 'POST', { code: r.devCode })).ok, true);
  assert.equal((await c('/me')).user.email, email);
  assert.equal((await c('/login/code', 'POST', { code: r.devCode })).status, 401); // o código não serve duas vezes
});

test('senha errada não envia código; sem a etapa da senha o código é recusado', async () => {
  const email = await verifiedAccount(), c = jar();
  const bad = await c('/login', 'POST', { email, password: 'errada1' });
  assert.equal(bad.status, 401); assert.equal(bad.mfa, undefined);
  assert.equal((await jar()('/login/code', 'POST', { code: '123456' })).status, 401);
});

test('"confiar neste aparelho" pula o código por 30 dias', async () => {
  const email = await verifiedAccount(), c = jar();
  const r = await c('/login', 'POST', { email, password: '123456' });
  await c('/login/code', 'POST', { code: r.devCode, remember: true });
  assert.ok(c.cookies.trusted);
  await c('/logout', 'POST');
  const again = await c('/login', 'POST', { email, password: '123456' });
  assert.equal(again.mfa, undefined); assert.equal(again.ok, true);
  assert.equal((await c('/me')).user.email, email);
});

test('Apple: sem credenciais o botão fica desligado', async () => {
  const p = await client()('/auth/providers');
  assert.equal(p.apple, false);
  const r = await client()('/auth/apple');
  assert.equal(r.status, 302); assert.match(r.location, /erro=apple_off/);
});
