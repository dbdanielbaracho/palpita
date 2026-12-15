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
const M = 5; // IPCA (mercado Sim/Não)

test('cadastro e saldo inicial', async () => {
  const s = Date.now();
  assert.equal((await A('/register', 'POST', { name: 'Admin', email: 'admin@teste.com', password: '123456' })).ok, true);
  assert.equal((await B('/register', 'POST', { name: 'Bruno', email: `b${s}@t.com`, password: '123456' })).ok, true);
  assert.equal((await C('/register', 'POST', { name: 'Carla', email: `c${s}@t.com`, password: '123456' })).ok, true);
  assert.equal(await bal(B), 100000);
  assert.equal((await A('/me')).user.is_admin, true);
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

test('limite de posição', async () => {
  const r = await C('/orders', 'POST', { marketId: M, side: 'YES', action: 'BUY', type: 'limit', price: 1, qty: 30000 });
  assert.equal(r.status, 400); assert.match(r.error, /Limite de posição/);
});

test('ordem a mercado sem ofertas é recusada', async () => {
  const r = await C('/orders', 'POST', { marketId: 6, side: 'YES', action: 'BUY', type: 'market', qty: 1 });
  assert.equal(r.status, 400);
});

test('somente admin liquida; liquidação paga 100¢ por contrato vencedor e devolve colateral', async () => {
  assert.equal((await B(`/admin/markets/${M}/settle`, 'POST', { outcome: 'YES' })).status, 403);
  const r = await A(`/admin/markets/${M}/settle`, 'POST', { outcome: 'YES' });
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
  const r = await A(`/admin/markets/${fla.id}/settle`, 'POST', { outcome: 'YES' });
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
