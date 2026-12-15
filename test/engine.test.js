// Testes de ponta a ponta do motor de negociação (rodar com o servidor em BOT_ENABLED=false e banco novo):
//   BASE=http://localhost:3999 node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');
const BASE = (process.env.BASE || 'http://localhost:3999') + '/api';

function client() {
  let cookie = '';
  return async function call(path, method = 'GET', body, headers = {}) {
    const res = await fetch(BASE + path, {
      method, headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const data = await res.json().catch(() => ({}));
    return { status: res.status, ...data, _data: data };
  };
}
const A = client(), B = client(), C = client();
const bal = async c => (await c('/me')).user.balance;
// Como na Kalshi, o resultado só é definido depois do encerramento: encerra e então liquida.
const settle = async (id, body) => { await A(`/admin/markets/${id}/close`, 'POST'); return A(`/admin/markets/${id}/settle`, 'POST', { settlement_timer_seconds: 0, ...body }); };
const M = 5; // IPCA (mercado Sim/Não)

test('cadastro e saldo inicial', async () => {
  const s = Date.now();
  assert.equal((await A('/register', 'POST', { name: 'Admin', email: 'admin@teste.com', password: '123456' })).ok, true);
  // site fechado: só se cadastra quem a administração convidou
  assert.equal((await B('/register', 'POST', { name: 'Bruno', email: `b${s}@t.com`, password: '123456' })).status, 403);
  assert.equal((await A('/admin/allowlist', 'PUT', { emails: `b${s}@t.com, c${s}@t.com` })).emails.length, 2);
  assert.equal((await B('/register', 'POST', { name: 'Bruno', email: `b${s}@t.com`, password: '123456' })).ok, true);
  assert.equal((await C('/register', 'POST', { name: 'Carla', email: `c${s}@t.com`, password: '123456' })).ok, true);
  assert.equal(await bal(B), 100000);
  assert.equal((await A('/me')).user.is_admin, true);
  // v4.4: o formador automático de combos vem desligado (a Palpita só intermedia); os testes de combo usam ele ligado
  assert.equal((await A('/admin/settings', 'POST', { combo_bot_enabled: 1 })).changed, 1);
});

test('ordem limitada fica no livro com colateral travado', async () => {
  const r = await B('/orders', 'POST', { marketId: M, side: 'YES', action: 'BUY', type: 'limit', price: 40, qty: 10 });
  assert.equal(r.status, 'open'); assert.equal(r.resting, 10);
  assert.equal(await bal(B), 99600);
  const book = await B(`/markets/${M}/book`);
  assert.deepEqual(book.yes, [{ price: 40, qty: 10 }]);
});

test('ordem a mercado casa no preço do maker e paga taxa de taker', async () => {
  const r = await C('/orders', 'POST', { marketId: M, side: 'NO', action: 'BUY', type: 'market', qty: 4 });
  assert.equal(r.filled, 4); assert.equal(r.avgPrice, 60); assert.equal(r.fees, 7); // ceil(0.07*4*0.6*0.4*100)=7
  assert.equal(await bal(C), 100000 - 240 - 7);
  assert.equal(await bal(B), 99600); // maker: pago com a reserva, sem taxa
});

test('ordem limitada que cruza executa com preço melhor e o resto fica no livro', async () => {
  const r = await C('/orders', 'POST', { marketId: M, side: 'NO', action: 'BUY', type: 'limit', price: 65, qty: 10 });
  assert.equal(r.filled, 6); assert.equal(r.avgPrice, 60); assert.equal(r.fees, 11); assert.equal(r.resting, 4);
  assert.equal(await bal(C), 99753 - 360 - 11 - 260);
});

test('não pode vender mais do que tem', async () => {
  const r = await B('/orders', 'POST', { marketId: M, side: 'YES', action: 'SELL', type: 'limit', price: 30, qty: 11 });
  assert.equal(r.status, 400);
});

test('venda coberta pela posição não trava colateral', async () => {
  const r = await B('/orders', 'POST', { marketId: M, side: 'YES', action: 'SELL', type: 'limit', price: 30, qty: 4 });
  assert.equal(r.status, 'open');
  assert.equal(await bal(B), 99600);
});

test('netting: comprador leva a venda coberta e o vendedor recebe 100¢ por par fechado', async () => {
  const r = await A('/orders', 'POST', { marketId: M, side: 'YES', action: 'BUY', type: 'market', qty: 3 });
  assert.equal(r.filled, 3); assert.equal(r.avgPrice, 30); assert.equal(r.fees, 5);
  assert.equal(await bal(A), 100000 - 90 - 5);
  assert.equal(await bal(B), 99600 + 90);
  const pf = await B('/portfolio');
  assert.equal(pf.positions[0].qty, 7); assert.equal(pf.positions[0].side, 'YES');
});

test('cancelar ordem devolve o colateral', async () => {
  const before = await bal(B);
  const r = await B('/orders', 'POST', { marketId: M, side: 'YES', action: 'BUY', type: 'limit', price: 20, qty: 1 });
  assert.equal(r.filled, 0); assert.equal(r.status, 'open');
  assert.equal(await bal(B), before - 20);
  const del = await B(`/orders/${r.orderId}`, 'DELETE');
  assert.equal(del.ok, true);
  assert.equal(await bal(B), before);
});

test('saldo insuficiente é recusado', async () => {
  const r = await C('/orders', 'POST', { marketId: M, side: 'YES', action: 'BUY', type: 'limit', price: 90, qty: 5000 });
  assert.equal(r.status, 400); assert.match(r.error, /Saldo insuficiente/);
});

test('limite de posição = perda máxima de 25.000 Fichas (regra da Kalshi)', async () => {
  const r = await C('/orders', 'POST', { marketId: M, side: 'YES', action: 'BUY', type: 'limit', price: 3, qty: 900000 });
  assert.equal(r.status, 400); assert.match(r.error, /Limite de posição/);
});

test('ordem a mercado sem ofertas é recusada', async () => {
  const r = await C('/orders', 'POST', { marketId: 6, side: 'YES', action: 'BUY', type: 'market', qty: 1 });
  assert.equal(r.status, 400);
});

test('somente admin liquida; liquidação paga 100¢ por contrato vencedor e devolve colateral', async () => {
  assert.equal((await B(`/admin/markets/${M}/settle`, 'POST', { outcome: 'YES' })).status, 403);
  const r = await settle(M, { outcome: 'YES' });
  assert.equal(r.ok, true);
  assert.equal(await bal(B), 99690 + 700);
  assert.equal(await bal(A), 99905 + 300);
  assert.equal(await bal(C), 99122 + 260);
  // Soma zero menos taxas: 300000 − (7 + 11 + 5)
  assert.equal((await bal(A)) + (await bal(B)) + (await bal(C)), 300000 - 23);
});

test('mercado liquidado não aceita ordens', async () => {
  const r = await B('/orders', 'POST', { marketId: M, side: 'YES', action: 'BUY', type: 'limit', price: 50, qty: 1 });
  assert.equal(r.status, 400);
});

test('evento exclusivo: SIM em um resultado liquida os outros como NÃO', async () => {
  const ev = (await A('/events'))._data.find(e => e.title.includes('Brasileirão'));
  const fla = ev.markets.find(m => m.title === 'Flamengo');
  await B('/orders', 'POST', { marketId: fla.id, side: 'YES', action: 'BUY', type: 'limit', price: 30, qty: 2 });
  const r = await settle(fla.id, { outcome: 'YES' });
  assert.equal(r.cascaded, ev.markets.length - 1);
  const after = (await A(`/events/${ev.id}`))._data.markets;
  assert.ok(after.every(m => m.status === 'settled'));
  assert.equal(after.find(m => m.title === 'Flamengo').outcome, 'YES');
  assert.ok(after.filter(m => m.title !== 'Flamengo').every(m => m.outcome === 'NO'));
});

test('pausa bloqueia negociação', async () => {
  await A('/admin/markets/6/pause', 'POST', { paused: true });
  const r = await B('/orders', 'POST', { marketId: 6, side: 'YES', action: 'BUY', type: 'limit', price: 20, qty: 1 });
  assert.equal(r.status, 400); assert.match(r.error, /pausada/);
  await A('/admin/markets/6/pause', 'POST', { paused: false });
});

test('chave de API autentica', async () => {
  const { key } = await B('/keys', 'POST');
  assert.match(key, /^plp_/);
  const anon = client();
  const me = await anon('/me', 'GET', undefined, { Authorization: 'Bearer ' + key });
  assert.equal(me.user.name, 'Bruno');
  const bad = await anon('/me', 'GET', undefined, { Authorization: 'Bearer plp_errada' });
  assert.equal(bad.user, null);
});

test('admin cria evento com vários resultados e taxas próprias', async () => {
  const r = await A('/admin/events', 'POST', {
    title: 'Quem vence o festival de teste?', category: 'Música', close_at: new Date(Date.now() + 864e5).toISOString(),
    mutually_exclusive: true, maker_fee_rate: 0.0175, outcomes: [{ title: 'Banda A', price: 60 }, { title: 'Banda B', price: 40 }] });
  assert.equal(r.ok, true);
  const ev = (await A(`/events/${r.id}`))._data;
  assert.equal(ev.markets.length, 2); assert.equal(ev.markets[0].maker_fee_rate, 0.0175);
});

test('comentários e notificações', async () => {
  assert.equal((await B('/events/1/comments', 'POST', { body: 'Acho que o dólar sobe.' })).ok, true);
  const ev = (await B('/events/1'))._data;
  assert.equal(ev.comments[0].body, 'Acho que o dólar sobe.');
  const n = (await B('/notifications'))._data;
  assert.ok(n.some(x => /liquidado/.test(x.text)));
});

// ---------- v2.1 ----------
test('contrato escalar: paga proporcional ao valor apurado', async () => {
  const ev = (await A('/events'))._data.find(e => e.title.includes('Selic'));
  const sm = ev.markets[0];
  assert.equal(sm.kind, 'scalar'); assert.equal(sm.floor_value, 8); assert.equal(sm.cap_value, 16);
  const b0 = await bal(B), c0 = await bal(C);
  await B('/orders', 'POST', { marketId: sm.id, side: 'YES', action: 'BUY', type: 'limit', price: 50, qty: 10 });
  const r = await C('/orders', 'POST', { marketId: sm.id, side: 'NO', action: 'BUY', type: 'market', qty: 10 });
  assert.equal(r.filled, 10);
  // Selic final 11% → Sim paga (11−8)/(16−8) = 37,5% → 38¢; Não paga 62¢
  const s = await settle(sm.id, { value: 11 });
  assert.equal(s.yesPay, 38);
  assert.equal(await bal(B), b0 - 500 + 380);
  assert.equal(await bal(C), c0 - 500 - r.fees + 620);
  const m = (await A(`/markets/${sm.id}`))._data.market;
  assert.equal(m.status, 'settled'); assert.equal(m.settle_value, 11); assert.equal(m.chance, 38);
});

test('escalar: valor fora da faixa fica limitado entre 0¢ e 100¢', async () => {
  const r = await A('/admin/events', 'POST', { title: 'Quantos gols no clássico de teste?', category: 'Esportes', kind: 'scalar',
    floor_value: 0, cap_value: 4, unit: ' gols', close_at: new Date(Date.now() + 864e5).toISOString(), initial_price: 50 });
  const id = (await A(`/events/${r.id}`))._data.markets[0].id;
  const s = await settle(id, { value: 9 });
  assert.equal(s.yesPay, 100);
  const bad = await A('/admin/events', 'POST', { title: 'Escalar inválido de teste', category: 'Esportes', kind: 'scalar',
    floor_value: 5, cap_value: 5, close_at: new Date(Date.now() + 864e5).toISOString() });
  assert.equal(bad.status, 400);
});

test('bônus diário: uma vez por dia e não conta como lucro', async () => {
  const before = await bal(B);
  assert.equal((await B('/me')).user.bonus_available, true);
  const r = await B('/bonus', 'POST');
  assert.equal(r.amount, 5000);
  assert.equal(await bal(B), before + 5000);
  assert.equal((await B('/bonus', 'POST')).status, 400);
  assert.equal((await B('/me')).user.bonus_available, false);
  const pf = await B('/portfolio');
  assert.equal(pf.bonus, 5000);
  assert.equal(pf.pnl, pf.total - 100000 - 5000);
});

test('favoritos', async () => {
  assert.equal((await B('/watchlist/1', 'POST')).ok, true);
  assert.equal((await B('/events'))._data.find(e => e.id === 1).watched, true);
  assert.equal((await C('/events'))._data.find(e => e.id === 1).watched, false);
  await B('/watchlist/1', 'DELETE');
  assert.equal((await B('/events'))._data.find(e => e.id === 1).watched, false);
});

test('recuperação de senha pelo link do admin', async () => {
  const users = (await A('/admin/users?q=carla'))._data;
  assert.equal(users.length, 1);
  assert.equal((await B(`/admin/users/${users[0].id}/reset-link`, 'POST')).status, 403);
  const { link } = await A(`/admin/users/${users[0].id}/reset-link`, 'POST');
  const token = new URL(link.replace('/#/', '/')).searchParams.get('token');
  const anon = client();
  assert.equal((await anon('/password/reset', 'POST', { token, password: 'novaSenha1' })).ok, true);
  assert.equal((await anon('/me')).user.name, 'Carla');
  assert.equal((await client()('/password/reset', 'POST', { token, password: 'outra123' })).status, 400); // link só vale uma vez
  const email = users[0].email;
  assert.equal((await client()('/login', 'POST', { email, password: 'novaSenha1' })).ok, true);
  assert.equal((await client()('/password/forgot', 'POST', { email: 'naoexiste@x.com' })).ok, true); // não revela
});


// ---------- v3.0: regras completas da Kalshi ----------
const findMarket = async (pred) => (await A('/events'))._data.flatMap(e => e.markets.map(m => ({ ...m, ev: e }))).find(pred);
const freshMarket = async (title) => {
  const r = await A('/admin/events', 'POST', { title, category: 'Economia', close_at: new Date(Date.now() + 864e5).toISOString(), initial_price: 50 });
  return (await A(`/events/${r.id}`))._data.markets[0].id;
};

test('tudo ou nada (FOK): recusa se não houver contratos suficientes e não altera nada', async () => {
  const id = await freshMarket('Teste FOK do mercado 1?');
  await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 40, qty: 5 });
  const c0 = await bal(C);
  const r = await C('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'limit', price: 60, qty: 10, tif: 'fok' });
  assert.equal(r.status, 400); assert.match(r.error, /Tudo ou nada/);
  assert.equal(await bal(C), c0);
  const ok = await C('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'limit', price: 60, qty: 5, tif: 'fok' });
  assert.equal(ok.filled, 5); assert.equal(ok.status, 'filled');
});

test('imediata ou cancela (IOC): executa o possível e cancela o resto, sem ficar no livro', async () => {
  const id = await freshMarket('Teste IOC do mercado 2?');
  await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 45, qty: 3 });
  const r = await C('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'limit', price: 60, qty: 10, tif: 'ioc' });
  assert.equal(r.filled, 3); assert.equal(r.resting, 0); assert.equal(r.status, 'cancelled'); assert.equal(r.cancelReason, 'ioc');
  assert.deepEqual((await C(`/markets/${id}/book`)).no, []);
});

test('só maker (post_only): recusada se fosse executar na hora', async () => {
  const id = await freshMarket('Teste post only mercado 3?');
  await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 45, qty: 3 });
  const bad = await C('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'limit', price: 60, qty: 1, post_only: true });
  assert.equal(bad.status, 400); assert.match(bad.error, /só maker/);
  const ok = await C('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'limit', price: 50, qty: 1, post_only: true });
  assert.equal(ok.status, 'open');
});

test('custo máximo (buy_max_cost): vira tudo ou nada e respeita o teto com taxa', async () => {
  const id = await freshMarket('Teste custo maximo mercado 4?');
  await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 50, qty: 10 });
  // 10 a 50¢ = 500 + taxa ceil(0,07×10×0,25×100)=18 → 518
  assert.equal((await C('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'market', qty: 10, max_cost: 517 })).status, 400);
  const ok = await C('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'market', qty: 10, max_cost: 518 });
  assert.equal(ok.filled, 10); assert.equal(ok.cost + ok.fees, 518);
});

test('só reduzir (reduce_only): exige IOC e só reduz posição existente', async () => {
  const id = await freshMarket('Teste reduce only mercado 5?');
  assert.equal((await C('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'limit', price: 50, qty: 1, reduce_only: true })).status, 400);
  const r = await C('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'market', qty: 1, reduce_only: true });
  assert.equal(r.status, 400); assert.match(r.error, /reduzir/);
});

test('client_order_id não pode repetir', async () => {
  const id = await freshMarket('Teste client id mercado 6?');
  const a = await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 10, qty: 1, client_order_id: 'abc-1' });
  assert.equal(a.clientOrderId, 'abc-1');
  assert.equal((await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 10, qty: 1, client_order_id: 'abc-1' })).status, 409);
});

test('proteção contra autonegociação: taker_at_cross cancela quem chegou; maker cancela a ordem do livro', async () => {
  const id = await freshMarket('Teste autonegociacao mercado 7?');
  const rest = await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 40, qty: 5 });
  const t = await B('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'limit', price: 60, qty: 5 });
  assert.equal(t.filled, 0); assert.equal(t.status, 'cancelled'); assert.equal(t.cancelReason, 'self_trade');
  assert.deepEqual((await B(`/markets/${id}/book`)).yes, [{ price: 40, qty: 5 }]);
  const t2 = await B('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'limit', price: 60, qty: 5, stp: 'maker' });
  assert.equal(t2.status, 'open');
  const book = await B(`/markets/${id}/book`);
  assert.deepEqual(book.yes, []); assert.deepEqual(book.no, [{ price: 60, qty: 5 }]);
  const cancelled = (await B('/orders?status=cancelled'))._data.find(o => o.id === rest.orderId);
  assert.equal(cancelled.cancel_reason, 'self_trade');
});

test('alterar ordem: diminuir mantém a fila; mudar preço cria nova ordem', async () => {
  const id = await freshMarket('Teste alterar ordem mercado 8?');
  const o = await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 30, qty: 10 });
  const b0 = await bal(B);
  const d = await B(`/orders/${o.orderId}/amend`, 'POST', { qty: 4 });
  assert.equal(d.kept, true); assert.equal(d.orderId, o.orderId);
  assert.equal(await bal(B), b0 + 6 * 30);
  const n = await B(`/orders/${o.orderId}/amend`, 'POST', { price: 35 });
  assert.equal(n.kept, false); assert.notEqual(n.orderId, o.orderId);
  assert.deepEqual((await B(`/markets/${id}/book`)).yes, [{ price: 35, qty: 4 }]);
  assert.equal(await bal(B), b0 + 6 * 30 + 4 * 30 - 4 * 35);
});

test('vencimento (expiration): ordem vencida não executa', async () => {
  const id = await freshMarket('Teste vencimento mercado 9?');
  assert.equal((await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 40, qty: 2, tif: 'ioc',
    expires_at: new Date(Date.now() + 60000).toISOString() })).status, 400);
  const b0 = await bal(B);
  await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 40, qty: 2, expires_at: new Date(Date.now() + 1500).toISOString() });
  await new Promise(r => setTimeout(r, 2000));
  const r = await C('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'limit', price: 60, qty: 2 });
  assert.equal(r.filled, 0);
  assert.equal(await bal(B), b0); // garantia devolvida
});

test('taxa arredondada por ordem, somando todas as execuções', async () => {
  const r = await A('/admin/events', 'POST', { title: 'Teste taxa maker acumulada?', category: 'Economia', close_at: new Date(Date.now() + 864e5).toISOString(),
    initial_price: 50, maker_fee_rate: 0.0175 });
  const id = (await A(`/events/${r.id}`))._data.markets[0].id;
  const maker = await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 50, qty: 10 });
  for (let i = 0; i < 10; i++) await C('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'market', qty: 1 });
  const o = (await B('/orders?status=filled'))._data.find(x => x.id === maker.orderId);
  // 10 × 0,4375¢ = 4,375¢ → 5¢ no total (e não 10 × 1¢)
  assert.equal(Number(o.fee_charged), 5);
});

test('pausa: só cancela ordens marcadas "cancelar ao pausar"; negociação fica bloqueada', async () => {
  const id = await freshMarket('Teste pausa mercado 10?');
  const keep = await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 20, qty: 1 });
  const drop = await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 21, qty: 1, cancel_on_pause: true });
  await A(`/admin/markets/${id}/pause`, 'POST', { paused: true });
  const open = (await B('/orders?status=open'))._data.map(o => o.id);
  assert.ok(open.includes(keep.orderId)); assert.ok(!open.includes(drop.orderId));
  assert.equal((await C('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'market', qty: 1 })).status, 400);
  await A(`/admin/markets/${id}/pause`, 'POST', { paused: false });
});

test('combos: cotação, aceite, acerto de todas as pernas paga 100¢ por contrato', async () => {
  const l1 = await freshMarket('Combo perna um teste?'), l2 = await freshMarket('Combo perna dois teste?');
  const q = await B('/combos/quote', 'POST', { qty: 10, legs: [{ marketId: l1, side: 'YES' }, { marketId: l2, side: 'NO' }] });
  assert.ok(q.price >= 26 && q.price <= 30, 'preço perto de 25¢ + margem: ' + q.price);
  const b0 = await bal(B);
  const acc = await B('/combos/accept', 'POST', { quoteId: q.quoteId });
  assert.equal(acc.ok, true);
  assert.equal(await bal(B), b0 - q.cost);
  assert.equal((await B('/combos/accept', 'POST', { quoteId: q.quoteId })).status, 400); // cotação de uso único
  await settle(l1, { outcome: 'YES' });
  assert.equal((await B('/combos'))._data[0].status, 'open');
  await settle(l2, { outcome: 'NO' });
  const c = (await B('/combos'))._data.find(x => x.id === acc.comboId);
  assert.equal(c.status, 'won'); assert.equal(await bal(B), b0 - q.cost + 1000);
});

test('combos: uma perna errada perde o combo; venda de volta ao formador', async () => {
  const l1 = await freshMarket('Combo perde perna um?'), l2 = await freshMarket('Combo perde perna dois?');
  const q = await C('/combos/quote', 'POST', { qty: 5, legs: [{ marketId: l1, side: 'YES' }, { marketId: l2, side: 'YES' }] });
  const acc = await C('/combos/accept', 'POST', { quoteId: q.quoteId });
  await settle(l1, { outcome: 'NO' });
  assert.equal((await C('/combos'))._data.find(x => x.id === acc.comboId).status, 'lost');
  const l3 = await freshMarket('Combo venda perna um?'), l4 = await freshMarket('Combo venda perna dois?');
  const q2 = await C('/combos/quote', 'POST', { qty: 5, legs: [{ marketId: l3, side: 'YES' }, { marketId: l4, side: 'YES' }] });
  const a2 = await C('/combos/accept', 'POST', { quoteId: q2.quoteId });
  const sq = await C(`/combos/${a2.comboId}/sell-quote`, 'POST');
  assert.ok(sq.price < q2.price);
  const c0 = await bal(C);
  const sold = await C('/combos/accept', 'POST', { quoteId: sq.quoteId });
  assert.equal(await bal(C), c0 + sq.receive);
  assert.equal((await C('/combos'))._data.find(x => x.id === sold.comboId).status, 'sold');
  // pernas repetidas do mesmo evento são recusadas
  assert.equal((await C('/combos/quote', 'POST', { qty: 1, legs: [{ marketId: l3, side: 'YES' }, { marketId: l3, side: 'NO' }] })).status, 400);
});

test('rendimento (APY) vem desligado: nada acumula nem é pago até o admin ligar', async () => {
  assert.equal((await B('/config')).interest_enabled, false);
  assert.equal((await B('/portfolio')).interest_enabled, false);
  assert.equal((await A('/admin/interest/run', 'POST', { day: '2026-11-30' })).status, 400);
  assert.equal((await B('/portfolio')).interest_total, 0);
  assert.equal((await B('/admin/settings', 'POST', { interest_enabled: 1 })).status, 403); // só o admin liga
});

test('rendimento (APY) ligado pelo admin: acumula por dia e paga no fim do mês, fora do lucro do ranking', async () => {
  assert.equal((await A('/admin/settings', 'POST', { interest_enabled: 1 })).changed, 1);
  assert.equal((await B('/config')).interest_enabled, true);
  const b0 = await bal(B);
  const r = await A('/admin/interest/run', 'POST', { day: '2026-11-30' });
  assert.equal(r.day, '2026-11-30');
  const pf = await B('/portfolio');
  assert.ok(pf.interest_total > 0, 'recebeu rendimento');
  assert.equal(await bal(B), b0 + pf.interest_total);
  assert.equal(pf.pnl, pf.total - 100000 - pf.bonus - pf.interest_total);
  const again = await A('/admin/interest/run', 'POST', { day: '2026-11-30' });
  assert.equal(again.users, 0); // não acumula duas vezes o mesmo dia
  assert.equal((await B('/portfolio')).interest_total, pf.interest_total);
  // desligando de novo: o que já foi pago fica; nada novo acumula
  assert.equal((await A('/admin/settings', 'POST', { interest_enabled: 0 })).changed, 1);
  assert.equal((await A('/admin/interest/run', 'POST', { day: '2026-12-31' })).status, 400);
  assert.equal((await B('/portfolio')).interest_total, pf.interest_total);
});

// ---------- v3.1: regras alinhadas à Kalshi ----------
test('ciclo de vida: mercado aberto não pode ser liquidado antes de encerrar', async () => {
  const id = await freshMarket('Teste liquidar aberto v31?');
  const r = await A(`/admin/markets/${id}/settle`, 'POST', { outcome: 'YES' });
  assert.equal(r.status, 400); assert.match(r.error, /Encerre o mercado/);
  assert.equal((await settle(id, { outcome: 'YES' })).ok, true);
});

test('resultado em revisão suspende a negociação', async () => {
  const id = await freshMarket('Teste revisao v31?');
  await A(`/admin/markets/${id}/review`, 'POST', { under_review: true });
  const r = await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 40, qty: 1 });
  assert.equal(r.status, 400); assert.match(r.error, /revisão/);
  await A(`/admin/markets/${id}/review`, 'POST', { under_review: false });
  assert.ok((await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 40, qty: 1 })).orderId);
});

test('ordem no livro reserva também a taxa de maker, e cancelar devolve tudo', async () => {
  const r = await A('/admin/events', 'POST', { title: 'Teste reserva taxa maker v31?', category: 'Economia', close_at: new Date(Date.now() + 864e5).toISOString(),
    initial_price: 50, maker_fee_rate: 0.0175 });
  const id = (await A(`/events/${r.id}`))._data.markets[0].id;
  const b0 = await bal(B);
  const o = await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 50, qty: 10 });
  assert.equal(await bal(B), b0 - 500 - 5); // 500¢ de colateral + 5¢ de taxa máxima (1,75% × 10 × 0,50 × 0,50, arredondado para cima)
  await B(`/orders/${o.orderId}`, 'DELETE');
  assert.equal(await bal(B), b0);
});

test('combos: limite de perda máxima por pessoa', async () => {
  const l1 = await freshMarket('Combo limite perna um v31?'), l2 = await freshMarket('Combo limite perna dois v31?');
  const r = await B('/combos/quote', 'POST', { qty: 100000, legs: [{ marketId: l1, side: 'YES' }, { marketId: l2, side: 'YES' }] });
  assert.equal(r.status, 400); assert.match(r.error, /Limite de perda máxima/);
});

test('robô formador: o preço justo anda devagar com pouco volume', () => {
  const { nextFair } = require('../bot');
  assert.equal(nextFair(50, 99, 2), 51);    // negócio pequeno a 99¢ move só 1¢
  assert.equal(nextFair(50, 99, 500), 53);  // com volume normal, até 3¢
  assert.equal(nextFair(50, null, 0), 50);  // sem negócios, não muda
  assert.equal(nextFair(94, 99, 500), 95);  // limitado entre 5¢ e 95¢
});

test('pausa geral: cancela ordens marcadas, bloqueia novas ordens em todo mercado e deixa cancelar', async () => {
  const m1 = await freshMarket('Pausa geral um v32?'), m2 = await freshMarket('Pausa geral dois v32?');
  const keep = await B('/orders', 'POST', { marketId: m1, side: 'YES', action: 'BUY', type: 'limit', price: 30, qty: 2 });
  const gone = await B('/orders', 'POST', { marketId: m2, side: 'YES', action: 'BUY', type: 'limit', price: 30, qty: 2, cancel_on_pause: true });
  const p = await A('/admin/exchange/pause', 'POST', { paused: true, resume_at: new Date(Date.now() + 36e5).toISOString() });
  assert.equal(p.trading_active, false); assert.ok(p.exchange_estimated_resume_time);
  const st = await B('/exchange/status');
  assert.equal(st.exchange_active, true); assert.equal(st.trading_active, false);
  const r = await B('/orders', 'POST', { marketId: m1, side: 'YES', action: 'BUY', type: 'limit', price: 30, qty: 1 });
  assert.equal(r.status, 400); assert.match(r.error, /pausada em toda a plataforma/);
  const rows = async st => { const d = (await B('/orders?status=' + st))._data; return Array.isArray(d) ? d : d.orders; };
  const g = (await rows('cancelled')).find(o => o.id === gone.orderId);
  assert.equal(g.cancel_reason, 'exchange_paused');
  assert.ok((await rows('open')).find(o => o.id === keep.orderId));
  assert.equal((await B(`/orders/${keep.orderId}`, 'DELETE')).ok, true); // cancelar continua permitido
  await A('/admin/exchange/pause', 'POST', { paused: false });
  assert.equal((await B('/exchange/status')).trading_active, true);
  assert.ok((await B('/orders', 'POST', { marketId: m1, side: 'YES', action: 'BUY', type: 'limit', price: 30, qty: 1 })).orderId);
});

test('ordens em lote: cada ordem tem seu resultado e uma falha não desfaz as outras', async () => {
  const m = await freshMarket('Lote v32?');
  const r = await B('/orders/batched', 'POST', { orders: [
    { marketId: m, side: 'YES', action: 'BUY', type: 'limit', price: 20, qty: 1, client_order_id: 'lote-a' },
    { marketId: m, side: 'YES', action: 'BUY', type: 'limit', price: 150, qty: 1, client_order_id: 'lote-b' },
    { marketId: m, side: 'NO', action: 'BUY', type: 'limit', price: 30, qty: 2 },
  ] });
  assert.equal(r._data.orders.length, 3);
  assert.ok(r._data.orders[0].orderId); assert.ok(r._data.orders[1].error); assert.ok(r._data.orders[2].orderId);
  assert.equal(r._data.orders[1].client_order_id, 'lote-b');
  const c = await B('/orders/batched', 'DELETE', { ids: [r._data.orders[0].orderId, r._data.orders[2].orderId, 999999] });
  assert.equal(c._data.orders[0].ok, true); assert.equal(c._data.orders[1].ok, true); assert.ok(c._data.orders[2].error);
  assert.equal((await B('/orders/batched', 'POST', { orders: Array(21).fill({}) })).status, 400);
});

test('grupos de ordens: passou do limite em 15 s, cancela as ordens do grupo e recusa novas até reiniciar', async () => {
  const m = await freshMarket('Grupo de ordens v33?');
  const g = (await B('/order_groups', 'POST', { contracts_limit: 5 }))._data;
  assert.equal(g.contracts_limit, 5); assert.equal(g.triggered, false);
  const o1 = await B('/orders', 'POST', { marketId: m, side: 'YES', action: 'BUY', type: 'limit', price: 40, qty: 3, order_group_id: g.id });
  const o2 = await B('/orders', 'POST', { marketId: m, side: 'YES', action: 'BUY', type: 'limit', price: 30, qty: 10, order_group_id: g.id });
  assert.ok(o1.orderId && o2.orderId);
  assert.equal((await C('/orders', 'POST', { marketId: m, side: 'NO', action: 'BUY', type: 'limit', price: 70, qty: 6 })).filled, 6);
  const v = (await B(`/order_groups/${g.id}`))._data;
  assert.equal(v.triggered, true); assert.equal(v.rolling_contracts, 6); assert.deepEqual(v.orders, []);
  const canc = (await B('/orders?status=cancelled'))._data.find(o => o.id === o2.orderId);
  assert.equal(canc.cancel_reason, 'order_group');
  const r = await B('/orders', 'POST', { marketId: m, side: 'YES', action: 'BUY', type: 'limit', price: 20, qty: 1, order_group_id: g.id });
  assert.equal(r.status, 400); assert.match(r.error, /disparado/);
  await B(`/order_groups/${g.id}/reset`, 'PUT');
  const o3 = await B('/orders', 'POST', { marketId: m, side: 'YES', action: 'BUY', type: 'limit', price: 20, qty: 1, order_group_id: g.id });
  assert.ok(o3.orderId);
  assert.equal((await B(`/order_groups/${g.id}/trigger`, 'PUT'))._data.triggered, true); // disparo manual cancela tudo
  assert.equal((await B('/orders?status=cancelled'))._data.find(o => o.id === o3.orderId).cancel_reason, 'order_group');
  assert.equal((await C(`/order_groups/${g.id}`)).status, 404); // grupo de outra pessoa
  assert.equal((await B('/order_groups', 'POST', { contracts_limit: 0 })).status, 400);
  assert.equal((await B(`/order_groups/${g.id}`, 'DELETE')).deleted, true);
});

test('mercado anulado: devolve o custo das posições abertas e as taxas, cancela ordens e desfaz combos', async () => {
  const m = await freshMarket('Anulado v34?'), other = await freshMarket('Anulado perna dois v34?');
  const b0 = await bal(B), c0 = await bal(C);
  await B('/orders', 'POST', { marketId: m, side: 'YES', action: 'BUY', type: 'limit', price: 40, qty: 10 });
  await C('/orders', 'POST', { marketId: m, side: 'NO', action: 'BUY', type: 'limit', price: 60, qty: 5 }); // C paga taxa de taker
  const resting = await B('/orders', 'POST', { marketId: m, side: 'YES', action: 'BUY', type: 'limit', price: 30, qty: 3 });
  const q = await C('/combos/quote', 'POST', { qty: 2, legs: [{ marketId: m, side: 'YES' }, { marketId: other, side: 'YES' }] });
  assert.equal((await C('/combos/accept', 'POST', { quoteId: q.quoteId })).ok, true);
  assert.ok(await bal(C) < c0);
  assert.equal((await B(`/admin/markets/${m}/void`, 'POST')).status, 403);
  const r = await A(`/admin/markets/${m}/void`, 'POST', { reason: 'fonte cancelou o evento' });
  assert.equal(r.ok, true); assert.equal(r.combos, 1);
  assert.equal(await bal(B), b0); assert.equal(await bal(C), c0); // todo mundo volta ao saldo de antes
  const mk = (await B(`/markets/${m}`))._data.market;
  assert.equal(mk.status, 'voided');
  assert.equal((await B('/orders?status=cancelled'))._data.find(o => o.id === resting.orderId).cancel_reason, 'market_voided');
  assert.equal((await B('/orders', 'POST', { marketId: m, side: 'YES', action: 'BUY', type: 'limit', price: 30, qty: 1 })).status, 400);
  assert.equal((await A(`/admin/markets/${m}/void`, 'POST')).status, 400);
});

test('determinado → contestação → correção → liquidado (ciclo da Kalshi)', async () => {
  const m = await freshMarket('Contestação v35?');
  await B('/orders', 'POST', { marketId: m, side: 'YES', action: 'BUY', type: 'limit', price: 50, qty: 4 });
  await C('/orders', 'POST', { marketId: m, side: 'NO', action: 'BUY', type: 'limit', price: 50, qty: 4 });
  await A(`/admin/markets/${m}/close`, 'POST');
  const b0 = await bal(B), c0 = await bal(C);
  const d = await A(`/admin/markets/${m}/settle`, 'POST', { outcome: 'YES', settlement_timer_seconds: 3600 });
  assert.equal(d.finalized, false);
  let mk = (await B(`/markets/${m}`))._data.market;
  assert.equal(mk.status, 'determined'); assert.equal(mk.outcome, 'YES'); assert.ok(mk.settle_after);
  assert.equal(await bal(B), b0); // ainda não pagou: espera o prazo de contestação
  assert.equal((await A(`/markets/${m}/disputes`, 'POST', { reason: 'Não tenho posição' })).status, 400);
  assert.equal((await C(`/markets/${m}/disputes`, 'POST', { reason: 'A fonte oficial deu Não' })).ok, true);
  assert.equal((await C(`/markets/${m}/disputes`, 'POST', { reason: 'De novo' })).status, 400);
  assert.equal((await B(`/markets/${m}`))._data.market.status, 'disputed');
  assert.equal((await A('/admin/disputes'))._data.filter(x => x.market_id === m).length, 1);
  assert.equal((await A(`/admin/markets/${m}/finalize`, 'POST')).status, 400); // com contestação aberta não paga
  const am = await A(`/admin/markets/${m}/amend`, 'POST', { outcome: 'NO', settlement_timer_seconds: 3600 });
  assert.equal(am.amended, true);
  mk = (await B(`/markets/${m}`))._data.market;
  assert.equal(mk.status, 'amended'); assert.equal(mk.outcome, 'NO');
  assert.equal((await A('/admin/disputes'))._data.filter(x => x.market_id === m).length, 0);
  assert.equal((await A(`/admin/markets/${m}/disputes/reject`, 'POST')).status, 400);
  const f = await A(`/admin/markets/${m}/finalize`, 'POST');
  assert.equal(f.ok, true);
  assert.equal((await B(`/markets/${m}`))._data.market.status, 'settled');
  assert.equal(await bal(C), c0 + 400); assert.equal(await bal(B), b0);
  assert.equal((await C(`/markets/${m}/disputes`, 'POST', { reason: 'Depois de pago' })).status, 400);
});

test('contestação rejeitada volta a determinado; correção para Sim em evento exclusivo corrige o outro Sim', async () => {
  const r = await A('/admin/events', 'POST', { title: 'Exclusivo correção v35?', category: 'Esportes', close_at: new Date(Date.now() + 864e5).toISOString(),
    outcomes: [{ title: 'Time A', price: 50 }, { title: 'Time B', price: 50 }], mutually_exclusive: true });
  const ms = (await A(`/events/${r.id}`))._data.markets;
  const [a, b] = [ms.find(x => x.title === 'Time A').id, ms.find(x => x.title === 'Time B').id];
  await B('/orders', 'POST', { marketId: a, side: 'YES', action: 'BUY', type: 'limit', price: 50, qty: 1 });
  await C('/orders', 'POST', { marketId: a, side: 'NO', action: 'BUY', type: 'limit', price: 50, qty: 1 });
  await A(`/admin/markets/${a}/close`, 'POST'); await A(`/admin/markets/${b}/close`, 'POST');
  const d = await A(`/admin/markets/${a}/settle`, 'POST', { outcome: 'YES', settlement_timer_seconds: 3600 });
  assert.equal(d.cascaded, 1);
  assert.equal((await A(`/markets/${b}`))._data.market.status, 'determined');
  await C(`/markets/${a}/disputes`, 'POST', { reason: 'Quem venceu foi o Time B' });
  assert.equal((await A(`/admin/markets/${a}/disputes/reject`, 'POST', { settlement_timer_seconds: 3600 })).rejected, 1);
  assert.equal((await A(`/markets/${a}`))._data.market.status, 'determined');
  const am = await A(`/admin/markets/${b}/amend`, 'POST', { outcome: 'YES', settlement_timer_seconds: 0 });
  assert.equal(am.cascaded, 1); assert.equal(am.finalized, true);
  assert.equal((await A(`/markets/${a}`))._data.market.outcome, 'NO');
  assert.equal((await A(`/markets/${b}`))._data.market.status, 'settled');
  assert.equal((await A(`/markets/${a}`))._data.market.status, 'settled'); // a correção em cascata usa o mesmo prazo (0 = paga na hora)
  assert.equal(await bal(C) > 0, true);
});

test('piso de liquidação (escalar): Sim recebe a diferença na hora, paga preço − piso e recebe valor − piso', async () => {
  const r = await A('/admin/events', 'POST', { title: 'Piso escalar v36?', category: 'Economia', close_at: new Date(Date.now() + 864e5).toISOString(),
    kind: 'scalar', floor_value: 0, cap_value: 100, unit: '', initial_price: 50, taker_fee_rate: 0 });
  const m = (await A(`/events/${r.id}`))._data.markets[0].id;
  const b0 = await bal(B), c0 = await bal(C);
  await B('/orders', 'POST', { marketId: m, side: 'YES', action: 'BUY', type: 'limit', price: 50, qty: 10 });
  assert.equal((await C('/orders', 'POST', { marketId: m, side: 'NO', action: 'BUY', type: 'market', qty: 10 })).filled, 10);
  const f1 = await A(`/admin/markets/${m}/floor`, 'POST', { settlement_floor: 20 });
  assert.equal(f1.credited, 200);
  assert.equal(await bal(B), b0 - 500 + 200);
  assert.equal((await B('/orders', 'POST', { marketId: m, side: 'YES', action: 'BUY', type: 'limit', price: 20, qty: 1 })).status, 400);
  assert.equal((await C('/orders', 'POST', { marketId: m, side: 'NO', action: 'BUY', type: 'limit', price: 80, qty: 1 })).status, 400);
  await B('/orders', 'POST', { marketId: m, side: 'YES', action: 'BUY', type: 'limit', price: 30, qty: 5 });
  assert.equal(await bal(B), b0 - 500 + 200 - 50); // garantia de (30 − 20) × 5
  assert.equal((await A(`/admin/markets/${m}/floor`, 'POST', { settlement_floor: 15 })).status, 400); // só sobe
  await A(`/admin/markets/${m}/floor`, 'POST', { settlement_floor: 25 });
  assert.equal(await bal(B), b0 - 500 + 200 - 50 + 50 + 25); // +5 × 10 contratos e devolução de 5 × 5 da garantia
  assert.equal((await A(`/markets/${m}`))._data.market.settlement_floor, 25);
  assert.equal((await C('/orders', 'POST', { marketId: m, side: 'NO', action: 'BUY', type: 'market', qty: 5 })).filled, 5);
  const s = await settle(m, { value: 60 });
  assert.equal(s.yesPay, 60);
  assert.equal(await bal(B), b0 + 250); // 15 Sim × (60 − 25)
  assert.equal(await bal(C), c0 - 250); // 15 Não × 40; tudo soma zero
});

test('faixa ou resultado criado sob demanda em evento existente', async () => {
  const r = await A('/admin/events', 'POST', { title: 'Faixas sob demanda v36?', category: 'Economia', close_at: new Date(Date.now() + 864e5).toISOString(),
    outcomes: [{ title: 'Até 10', price: 50 }, { title: 'Acima de 10', price: 50 }], mutually_exclusive: true });
  const n = await A(`/admin/events/${r.id}/markets`, 'POST', { title: 'Acima de 20', price: 10 });
  assert.equal(n.ok, true);
  const ms = (await A(`/events/${r.id}`))._data.markets;
  assert.equal(ms.length, 3); assert.equal(ms.find(x => x.id === n.id).title, 'Acima de 20');
  assert.ok((await B('/orders', 'POST', { marketId: n.id, side: 'YES', action: 'BUY', type: 'limit', price: 10, qty: 1 })).orderId);
  assert.equal((await A(`/admin/events/${r.id}/markets`, 'POST', { title: 'acima de 20' })).status, 400);
  assert.equal((await B(`/admin/events/${r.id}/markets`, 'POST', { title: 'Outra' })).status, 403);
});

test('RFQ de combo: vários formadores cotam, quem pede aceita a melhor e o formador fica com o outro lado', async () => {
  const l1 = await freshMarket('RFQ perna um?'), l2 = await freshMarket('RFQ perna dois?');
  const legs = [{ marketId: l1, side: 'YES' }, { marketId: l2, side: 'YES' }];
  const r = await B('/rfqs', 'POST', { qty: 10, legs });
  assert.equal(r.status, 'open'); assert.equal(r.quotes.length, 1);          // o formador automático já cota
  assert.equal((await B('/rfqs', 'POST', { qty: 10, legs })).status, 409);   // um pedido aberto por combo
  const auto = r.quotes[0];
  assert.ok(auto.yes_bid + auto.no_bid <= 100);
  // validações da Kalshi: um lado pode ser 0, os dois não; soma até 100¢; não cota o próprio pedido
  assert.equal((await C(`/rfqs/${r.id}/quotes`, 'POST', { yes_bid: 0, no_bid: 0 })).status, 400);
  assert.equal((await C(`/rfqs/${r.id}/quotes`, 'POST', { yes_bid: 60, no_bid: 50 })).status, 400);
  assert.equal((await B(`/rfqs/${r.id}/quotes`, 'POST', { no_bid: 80 })).status, 400);
  // o formador C cota e depois substitui a cotação; só a última vale e ele só vê a dele
  assert.ok((await C(`/rfqs/${r.id}/quotes`, 'POST', { yes_bid: 20, no_bid: 70 })).id);
  const cq = await C(`/rfqs/${r.id}/quotes`, 'POST', { yes_bid: 20, no_bid: auto.no_bid + 3 });
  const forC = (await C('/rfqs?role=maker'))._data.find(x => x.id === r.id);
  assert.equal(forC.quotes, undefined); assert.equal(forC.my_quote.no_bid, auto.no_bid + 3);
  const mine = await B(`/rfqs/${r.id}`);
  assert.equal(mine.quotes.length, 2); assert.equal(mine.quotes[0].id, cq.id);  // melhor preço primeiro
  const price = 100 - (auto.no_bid + 3);
  const b0 = await bal(B), c0 = await bal(C);
  const acc = await B(`/rfqs/${r.id}/accept`, 'POST', { quoteId: cq.id, side: 'YES' });
  assert.equal(acc.ok, true); assert.equal(acc.price, price);
  const fee = Math.ceil(0.07 * 10 * price * (100 - price) / 100);
  assert.equal(await bal(B), b0 - price * 10 - fee);
  assert.equal(await bal(C), c0 - (100 - price) * 10);
  assert.equal((await B(`/rfqs/${r.id}/accept`, 'POST', { quoteId: cq.id })).status, 400); // já executado
  const cc = (await C('/combos'))._data.find(x => x.id === acc.comboId);
  assert.equal(cc.my_side, 'NO'); assert.equal(cc.price, 100 - price); assert.equal(cc.sellable, false);
  assert.equal((await B(`/combos/${acc.comboId}/sell-quote`, 'POST')).status, 400); // fechado com outra pessoa
  await settle(l1, { outcome: 'NO' });                                        // uma perna errou: o Não ganha
  assert.equal(await bal(C), c0 + price * 10);
  assert.equal((await C('/combos'))._data.find(x => x.id === acc.comboId).won, true);
});

test('RFQ: quem pede pode ficar com o Não; pedido cancelado não aceita cotação', async () => {
  const l1 = await freshMarket('RFQ nao perna um?'), l2 = await freshMarket('RFQ nao perna dois?');
  const legs = [{ marketId: l1, side: 'YES' }, { marketId: l2, side: 'NO' }];
  const r = await C('/rfqs', 'POST', { qty: 4, legs });
  const q = await B(`/rfqs/${r.id}/quotes`, 'POST', { yes_bid: 30 });          // B só cota comprar o Sim
  assert.equal((await C(`/rfqs/${r.id}/accept`, 'POST', { quoteId: q.id, side: 'YES' })).status, 400); // lado não cotado
  const b0 = await bal(B), c0 = await bal(C);
  const acc = await C(`/rfqs/${r.id}/accept`, 'POST', { quoteId: q.id, side: 'NO' });
  assert.equal(acc.price, 70);
  assert.equal(await bal(C), c0 - 280 - Math.ceil(0.07 * 4 * 70 * 30 / 100));
  assert.equal(await bal(B), b0 - 120);
  assert.equal((await B('/combos'))._data.find(x => x.id === acc.comboId).my_side, 'YES');
  await settle(l1, { outcome: 'YES' }); await settle(l2, { outcome: 'NO' });   // todas acertaram: B (Sim) recebe
  assert.equal(await bal(B), b0 + 280);
  const r2 = await C('/rfqs', 'POST', { qty: 2, legs: [{ marketId: await freshMarket('RFQ canc um?'), side: 'YES' }, { marketId: await freshMarket('RFQ canc dois?'), side: 'YES' }] });
  const q2 = await B(`/rfqs/${r2.id}/quotes`, 'POST', { no_bid: 50 });
  assert.equal((await C(`/rfqs/${r2.id}`, 'DELETE')).ok, true);
  assert.equal((await C(`/rfqs/${r2.id}/accept`, 'POST', { quoteId: q2.id })).status, 400);
});

test('site fechado: sem login a API e o tempo real não respondem; o site fica fora das buscas', async () => {
  const D = client();
  assert.equal((await D('/events')).status, 401);
  assert.equal((await D('/markets/5')).status, 401);
  assert.equal((await D('/leaderboard')).status, 401);
  assert.equal((await fetch(BASE + '/stream')).status, 401);
  assert.equal((await fetch(BASE + '/auth/providers')).status, 200); // a tela de entrar continua funcionando
  assert.equal((await fetch(BASE + '/config')).status, 200);
  const me = await D('/me');
  assert.equal(me.user, null); assert.equal(me.private, true);
  assert.equal((await D('/register', 'POST', { name: 'Fora', email: `fora${Date.now()}@t.com`, password: '123456' })).status, 403);
  assert.equal((await B('/admin/allowlist')).status, 403);
  const home = await fetch(BASE.replace(/\/api$/, '') + '/');
  assert.match(home.headers.get('x-robots-tag') || '', /noindex/);
  assert.match(await (await fetch(BASE.replace(/\/api$/, '') + '/robots.txt')).text(), /Disallow: \//);
  assert.ok((await B('/events'))._data.length > 0); // quem entrou continua usando
});

// ---------- v4.2: frações de contrato e preços com décimos de centavo (como a Kalshi) ----------
const pos = async (c, id) => (await c('/portfolio'))._data.positions.find(p => p.market_id === id);

test('frações de contrato: o arredondamento sobra num acumulador e volta como 1 centavo inteiro', async () => {
  const id = await freshMarket('Frações de teste do mercado?');
  const c0 = await bal(C), b0 = await bal(B);
  const r = await C('/orders', 'POST', { marketId: id, side: 'NO', action: 'BUY', type: 'limit', price: 67, qty: 1 });
  assert.equal(r.resting, 1); assert.equal(await bal(C), c0 - 67);
  const t1 = await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'market', qty: 0.5 });
  assert.equal(t1.filled, 0.5); assert.equal(t1.avgPrice, 33);
  assert.equal(await bal(C), c0 - 68);     // 0,5 × 67 = 33,5: paga 34 e guarda meio centavo
  await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'market', qty: 0.5 });
  assert.equal(await bal(C), c0 - 67);     // o segundo meio centavo fecha 1 centavo, que volta
  const p = await pos(C, id); assert.equal(p.qty, 1); assert.equal(p.cost, 67);
  const fee = Math.ceil(0.07 * 0.5 * 33 * 67 / 100);
  assert.equal(await bal(B), b0 - 2 * (17 + fee)); // cada compra de 0,5 a 33 custa 16,5 → 17 mais a taxa
  assert.equal((await pos(B, id)).qty, 1);
  await settle(id, { outcome: 'YES' });
  assert.equal(await bal(B), b0 - 2 * (17 + fee) + 100);
});

test('grade de preço: centavo inteiro por padrão, décimo de centavo quando o mercado usa deci_cent', async () => {
  const id = await freshMarket('Grade de preço de teste?');
  assert.equal((await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 50.5, qty: 1 })).status, 400);
  assert.equal((await A(`/admin/markets/${id}/structure`, 'POST', { price_structure: 'deci_cent' })).ok, true);
  const m = (await B(`/markets/${id}`)).market;
  assert.equal(m.price_structure, 'deci_cent'); assert.equal(m.tick, 0.1);
  assert.equal((await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 50.55, qty: 1 })).status, 400);
  const b0 = await bal(B);
  const r = await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 50.5, qty: 2 });
  assert.equal(r.resting, 2); assert.equal(await bal(B), b0 - 101);
  assert.deepEqual((await B(`/markets/${id}/book`)).yes, [{ price: 50.5, qty: 2 }]);
  const q = await C(`/markets/${id}/quote?side=NO&type=market&qty=2`);
  assert.ok(q.filled === 2 || q.qty === 2 || q.cost > 0);
  // voltar para o centavo inteiro cancela a ordem fora da grade e devolve o colateral
  const ch = await A(`/admin/markets/${id}/structure`, 'POST', { price_structure: 'linear_cent' });
  assert.equal(ch.cancelled, 1); assert.equal(await bal(B), b0);
  const o = (await B('/orders?status=all'))._data;
  const list = Array.isArray(o) ? o : (o.orders || []);
  const mine = list.find(x => x.id === r.orderId);
  if (mine) assert.equal(mine.cancel_reason, 'tick_size_change');
});

test('mercado sem frações recusa quantidade quebrada', async () => {
  const id = await freshMarket('Sem frações de teste?');
  await A(`/admin/markets/${id}/structure`, 'POST', { price_structure: 'linear_cent', fractional: false });
  assert.equal((await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 40, qty: 1.5 })).status, 400);
  assert.equal((await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 40, qty: 2 })).status, 'open');
  assert.equal((await B('/orders', 'POST', { marketId: id, side: 'YES', action: 'BUY', type: 'limit', price: 40, qty: 0.001 })).status, 400);
});

test('lista de grades de preço da Kalshi', async () => {
  const s = (await B('/price-structures'))._data;
  const keys = Array.isArray(s) ? s.map(x => x.id || x.key || x.name) : Object.keys(s.structures || s);
  assert.ok(keys.includes('linear_cent') && keys.includes('deci_cent') && keys.includes('tapered_deci_cent'));
});
