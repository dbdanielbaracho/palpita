// Testes da v4.5: formadores designados, prêmio por ordens no livro, indicação, API no formato da Kalshi e WebSocket.
// Rodar com um servidor próprio, banco novo:
//   PUBLIC_SITE=true BOT_ENABLED=false ADMIN_EMAIL=adm@v45.com SCHEDULER_MS=1000 PORT=3994 node server.js
//   V45_BASE=http://localhost:3994 node --test test/v45.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const WebSocket = require('ws');
const ROOT = process.env.V45_BASE || 'http://localhost:3994';
const BASE = ROOT + '/api';

function client() {
  let cookie = '';
  return async function call(path, method = 'GET', body) {
    const res = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc && sc.startsWith('session=')) cookie = sc.split(';')[0];
    const data = await res.json().catch(() => ({}));
    return { status: res.status, ...data, _data: data };
  };
}
const ADM = client(), U = client(), M = client(), T = client(), N = client();
const bal = async c => (await c('/me')).user.balance;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const week = () => new Date(Date.now() + 7 * 864e5).toISOString();
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const stamp = Date.now();
const EM = { m: `m${stamp}@v.com`, n: `novo${stamp}@v.com` };
let MK, MK2, KEY, KEY_ED;

async function newMarket() {
  const r = await ADM('/admin/events', 'POST', { title: 'Teste v4.5 ' + Math.random().toString(36).slice(2, 8), category: 'Economia',
    close_at: week(), source: 'Teste', taker_fee_rate: 0.07, maker_fee_rate: 0, initial_price: 50 });
  assert.equal(r.ok, true, JSON.stringify(r));
  return (await ADM(`/events/${r.id}`)).markets[0].id;
}
const order = (c, b) => c('/orders', 'POST', { type: 'limit', action: 'BUY', ...b });

// Chamada assinada no formato da Kalshi
async function k(key, method, path, body) {
  const ts = String(Date.now());
  const msg = ts + method + path.split('?')[0];
  const sig = key.kind === 'ed25519'
    ? crypto.sign(null, Buffer.from(msg), key.private_key)
    : crypto.sign('sha256', Buffer.from(msg), { key: key.private_key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST });
  const res = await fetch(ROOT + path, { method, headers: { 'Content-Type': 'application/json', 'KALSHI-ACCESS-KEY': key.id,
    'KALSHI-ACCESS-TIMESTAMP': ts, 'KALSHI-ACCESS-SIGNATURE': sig.toString('base64') }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}

test('preparação: contas e mercados', async () => {
  assert.equal((await ADM('/register', 'POST', { name: 'Adm', email: 'adm@v45.com', password: '123456' })).ok, true);
  assert.equal((await U('/register', 'POST', { name: 'Ulisses', email: `u${stamp}@v.com`, password: '123456' })).ok, true);
  assert.equal((await M('/register', 'POST', { name: 'Marta Formadora', email: EM.m, password: '123456' })).ok, true);
  assert.equal((await T('/register', 'POST', { name: 'Tais', email: `t${stamp}@v.com`, password: '123456' })).ok, true);
  MK = await newMarket(); MK2 = await newMarket();
});

test('padrão seguro: prêmios e indicação desligados', async () => {
  const s = (await ADM('/admin/settings')).settings || (await ADM('/admin/settings'))._data;
  const get = key => (Array.isArray(s) ? s.find(x => x.key === key) : s[key]);
  assert.equal(Number(get('lip_enabled').value), 0);
  assert.equal(Number(get('referral_enabled').value), 0);
  const r = await U('/me/rewards');
  assert.equal(r.lip_enabled, false); assert.equal(r.referral_enabled, false);
  assert.equal((await U('/invites', 'POST', { email: 'x@y.com' })).status, 400);
});

test('formador designado: só admin cadastra, e o desconto vale na taxa', async () => {
  assert.equal((await U('/admin/market-makers', 'POST', { email: EM.m, fee_discount: 0.5, max_spread: 6, min_qty: 10 })).status, 403);
  assert.equal((await ADM('/admin/market-makers', 'POST', { email: 'ninguem@x.com', fee_discount: 0.5, max_spread: 6, min_qty: 10 })).status, 404);
  assert.equal((await ADM('/admin/market-makers', 'POST', { email: EM.m, fee_discount: 2, max_spread: 6, min_qty: 10 })).status, 400);
  assert.equal((await ADM('/admin/market-makers', 'POST', { email: EM.m, fee_discount: 0.5, max_spread: 6, min_qty: 10 })).status, 201);
  // Ulisses deixa Sim a 50; Tais (sem desconto) compra Não a mercado: taxa cheia ceil(0,07 × 10 × 0,25 × 100) = 18
  assert.equal((await order(U, { marketId: MK, side: 'YES', price: 50, qty: 10 })).status, 'open');
  assert.equal((await T('/orders', 'POST', { marketId: MK, side: 'NO', action: 'BUY', type: 'market', qty: 10 })).fees, 18);
  // Marta (50% de desconto) faz o mesmo: ceil(8,75) = 9
  assert.equal((await order(U, { marketId: MK, side: 'YES', price: 50, qty: 10 })).status, 'open');
  assert.equal((await M('/orders', 'POST', { marketId: MK, side: 'NO', action: 'BUY', type: 'market', qty: 10 })).fees, 9);
  const me = await M('/me/rewards');
  assert.equal(me.market_maker.fee_discount, 0.5);
});

test('formador designado: a foto do livro mede se ele cumpriu (compra e venda perto, quantidade mínima)', async () => {
  // compra Sim a 47 e "vende" Sim a 51 (= compra Não a 49): spread 4 ≤ 6, 10 de cada lado
  assert.equal((await order(M, { marketId: MK2, side: 'YES', price: 47, qty: 10 })).status, 'open');
  assert.equal((await order(M, { marketId: MK2, side: 'NO', price: 49, qty: 10 })).status, 'open');
  await ADM('/admin/incentives/snapshot', 'POST', {});
  const list = await ADM('/admin/market-makers');
  const m = list._data.find(x => x.email === EM.m);
  assert.ok(m.presence_7d > 0, JSON.stringify(m));
  assert.ok(m.markets_avg_7d >= 1);
});

test('indicação: limite de convites, cadastro marca quem convidou', async () => {
  assert.equal((await ADM('/admin/settings', 'POST', { referral_enabled: 1, referral_invites: 1, referral_share_pct: 10 })).ok, true);
  assert.equal((await U('/invites', 'POST', { email: 'invalido' })).status, 400);
  assert.equal((await U('/invites', 'POST', { email: EM.m })).status, 409); // já tem conta
  assert.equal((await U('/invites', 'POST', { email: EM.n })).status, 201);
  assert.equal((await U('/invites', 'POST', { email: `outro${stamp}@v.com` })).status, 400); // acabaram os convites
  assert.equal((await N('/register', 'POST', { name: 'Nina', email: EM.n, password: '123456' })).ok, true);
  const r = await U('/me/rewards');
  assert.equal(r.invites.length, 1); assert.equal(r.invites[0].joined_name, 'Nina'); assert.equal(r.invites_left, 0);
  // Nina negocia e paga taxa: 18 Fichas-centavo
  assert.equal((await order(U, { marketId: MK, side: 'YES', price: 50, qty: 10 })).status, 'open');
  assert.equal((await N('/orders', 'POST', { marketId: MK, side: 'NO', action: 'BUY', type: 'market', qty: 10 })).fees, 18);
});

test('prêmio por ordens no livro: pontos por proximidade, formador e quem está longe ficam de fora', async () => {
  assert.equal((await ADM('/admin/settings', 'POST', { lip_enabled: 1, lip_share_pct: 20, lip_max_distance: 5 })).ok, true);
  // Ulisses: Sim a 48 (melhor do lado Sim é 48 → peso 1); Tais: Sim a 40 (8¢ longe → peso 0)
  assert.equal((await order(U, { marketId: MK2, side: 'YES', price: 48, qty: 20 })).status, 'open');
  assert.equal((await order(T, { marketId: MK2, side: 'YES', price: 40, qty: 20 })).status, 'open');
  await ADM('/admin/incentives/snapshot', 'POST', {});
  assert.ok((await U('/me/rewards')).lip_share_today > 0);
  assert.equal((await T('/me/rewards')).lip_share_today, 0);
  assert.equal((await M('/me/rewards')).lip_share_today, 0); // formador designado não entra
});

test('pagamento do dia: sai da receita de taxas, respeita a parte e o teto, e não paga duas vezes', async () => {
  const before = { u: await bal(U), m: await bal(M) };
  const r = await ADM('/admin/incentives/run', 'POST', { day: today() });
  assert.equal(r.already, undefined, JSON.stringify(r));
  assert.ok(r.revenue_day > 0);
  assert.ok(r.liquidity > 0 && r.liquidity <= Math.floor(0.2 * r.revenue_day), JSON.stringify(r));
  assert.equal(r.referral, Math.floor(0.1 * 18)); // 10% da taxa que a Nina pagou
  assert.equal(await bal(U), before.u + r.liquidity + r.referral); // Ulisses ganhou liquidez + indicação
  assert.equal(await bal(M), before.m); // formador não recebe prêmio de liquidez
  const again = await ADM('/admin/incentives/run', 'POST', { day: today() });
  assert.equal(again.already, true);
  const inc = await ADM('/admin/incentives');
  assert.equal(inc.paid, r.liquidity + r.referral);
  assert.ok(inc.paid <= inc.cap, JSON.stringify(inc));
  const rev = await ADM('/admin/revenue');
  assert.equal(rev.incentives_paid, inc.paid);
  assert.ok(rev.revenue - rev.incentives_paid >= 0); // a Palpita nunca paga mais do que recebeu
  const mine = await U('/me/rewards');
  assert.ok(mine.payouts.some(p => p.kind === 'liquidity')); assert.ok(mine.payouts.some(p => p.kind === 'referral'));
});

test('teto zero: nada é pago', async () => {
  assert.equal((await ADM('/admin/settings', 'POST', { incentive_cap_pct: 0 })).ok, true);
  const r = await ADM('/admin/incentives/run', 'POST', { day: '2020-01-01' });
  assert.equal(r.liquidity, 0); assert.equal(r.referral, 0);
  await ADM('/admin/settings', 'POST', { incentive_cap_pct: 30, lip_enabled: 0, referral_enabled: 0 });
});

test('API Kalshi: chave RSA e Ed25519, assinatura conferida', async () => {
  const r = await N('/kalshi-keys', 'POST', { name: 'robô' });
  assert.equal(r.status, 201); assert.match(r.private_key, /BEGIN PRIVATE KEY/);
  KEY = { id: r.id, kind: 'rsa', private_key: r.private_key };
  const e = await N('/kalshi-keys', 'POST', { name: 'ed', kind: 'ed25519' });
  KEY_ED = { id: e.id, kind: 'ed25519', private_key: e.private_key };
  const list = await N('/kalshi-keys');
  assert.equal(list._data.length, 2); assert.equal(list._data[0].private_key, undefined); // a privada não fica guardada
  const b = await k(KEY, 'GET', '/trade-api/v2/portfolio/balance');
  assert.equal(b.status, 200); assert.equal(b.balance, await bal(N));
  assert.equal((await k(KEY_ED, 'GET', '/trade-api/v2/portfolio/balance')).balance, await bal(N));
  // assinatura de outra chave → não identifica
  const fake = { ...KEY, private_key: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  assert.equal((await k(fake, 'GET', '/trade-api/v2/portfolio/balance')).status, 401);
});

test('API Kalshi: mercados, livro, ordem bid/ask, cancelar, execuções e posições', async () => {
  const m = await k(KEY, 'GET', `/trade-api/v2/markets/PAL-M${MK2}`);
  assert.equal(m.market.ticker, `PAL-M${MK2}`); assert.equal(m.market.status, 'active');
  assert.equal((await k(KEY, 'GET', '/trade-api/v2/markets/PAL-M999999')).status, 404);
  const ob = await k(KEY, 'GET', `/trade-api/v2/markets/PAL-M${MK2}/orderbook`);
  assert.ok(ob.orderbook_fp.yes_dollars.some(([p]) => p === '0.4800'));
  // bid (comprar Sim) a 0,45 fica no livro
  const o = await k(KEY, 'POST', '/trade-api/v2/portfolio/events/orders', { ticker: `PAL-M${MK2}`, side: 'bid', count: '5.00', price: '0.4500', time_in_force: 'good_till_canceled' });
  assert.equal(o.status, 201, JSON.stringify(o)); assert.equal(o.remaining_count, '5.00'); assert.equal(o.fill_count, '0.00');
  const rest = await k(KEY, 'GET', `/trade-api/v2/portfolio/orders?status=resting&ticker=PAL-M${MK2}`);
  assert.ok(rest.orders.some(x => x.order_id === o.order_id && x.book_side === 'bid' && x.yes_price_dollars === '0.4500'));
  const c = await k(KEY, 'DELETE', `/trade-api/v2/portfolio/events/orders/${o.order_id}`);
  assert.equal(c.order.status, 'canceled');
  // ask (vender Sim) a 0,40 tudo-ou-nada: encontra a compra de Sim a 0,48 de quem está no livro
  const a = await k(KEY, 'POST', '/trade-api/v2/portfolio/events/orders', { ticker: `PAL-M${MK2}`, side: 'ask', count: '2.00', price: '0.4000', time_in_force: 'fill_or_kill' });
  assert.equal(a.status, 201, JSON.stringify(a)); assert.equal(a.fill_count, '2.00');
  const f = await k(KEY, 'GET', `/trade-api/v2/portfolio/fills?ticker=PAL-M${MK2}`);
  assert.ok(f.fills.length >= 1); assert.equal(f.fills[0].outcome_side, 'no'); assert.equal(f.fills[0].is_taker, true);
  const p = await k(KEY, 'GET', `/trade-api/v2/portfolio/positions?ticker=PAL-M${MK2}`);
  assert.ok(p.market_positions.length >= 1);
  assert.equal((await k(KEY, 'POST', '/trade-api/v2/portfolio/events/orders', { ticker: `PAL-M${MK2}`, side: 'x', count: '1', price: '0.5', time_in_force: 'good_till_canceled' })).status, 400);
});

test('WebSocket Kalshi: foto do livro, mudanças e negócios ao vivo', async () => {
  const ws = new WebSocket(ROOT.replace('http', 'ws') + '/trade-api/ws/v2');
  const msgs = [];
  ws.on('message', d => msgs.push(JSON.parse(String(d))));
  await new Promise((ok, bad) => { ws.on('open', ok); ws.on('error', bad); });
  ws.send(JSON.stringify({ id: 1, cmd: 'subscribe', params: { channels: ['orderbook_delta', 'trade'], market_ticker: `PAL-M${MK2}` } }));
  const wait = async (fn, ms = 4000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const x = msgs.find(fn); if (x) return x; await sleep(50); } return null; };
  const snap = await wait(m => m.type === 'orderbook_snapshot');
  assert.ok(snap && snap.msg.market_ticker === `PAL-M${MK2}`);
  assert.ok(snap.msg.yes_dollars_fp.some(([p]) => p === '0.4800'));
  await order(T, { marketId: MK2, side: 'YES', price: 46, qty: 3 });
  const delta = await wait(m => m.type === 'orderbook_delta' && m.msg.price_dollars === '0.4600');
  assert.ok(delta, JSON.stringify(msgs.slice(-5))); assert.equal(delta.msg.delta_fp, '3.00'); assert.equal(delta.msg.side, 'yes');
  await T('/orders', 'POST', { marketId: MK2, side: 'NO', action: 'BUY', type: 'market', qty: 1 });
  const tr = await wait(m => m.type === 'trade');
  assert.ok(tr); assert.equal(tr.msg.ticker, `PAL-M${MK2}`); assert.equal(tr.msg.taker_side, 'no');
  ws.close();
});
