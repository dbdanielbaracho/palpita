// Testes da v4.0: taxas por série (fee_type + multiplicador, como a Kalshi), ajuste por evento,
// mudanças de taxa imediatas e agendadas, garantia de maker e parâmetros editáveis.
// Rodar com um servidor próprio, banco novo, PUBLIC_SITE=true, BOT_ENABLED=false, ADMIN_EMAIL=adm@fees.com e SCHEDULER_MS=1000 e PUBLIC_SITE=true:
//   FEES_BASE=http://localhost:3996 node --test test/fees.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const BASE = (process.env.FEES_BASE || 'http://localhost:3996') + '/api';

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
const ADM = client(), U = client(), T = client();
const bal = async c => (await c('/me')).user.balance;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const week = () => new Date(Date.now() + 7 * 864e5).toISOString();
const mkt = async id => (await U(`/markets/${id}`));
let S, EV, MK, LEGACY;

async function newEvent(body) {
  const r = await ADM('/admin/events', 'POST', { title: 'Teste de taxa ' + Math.random().toString(36).slice(2, 8), category: 'Economia',
    close_at: week(), source: 'Teste', taker_fee_rate: 0.07, maker_fee_rate: 0, initial_price: 50, ...body });
  assert.equal(r.ok, true, JSON.stringify(r));
  const ev = await ADM(`/events/${r.id}`);
  return { id: r.id, market: ev.markets[0].id };
}

test('preparação: contas', async () => {
  assert.equal((await ADM('/register', 'POST', { name: 'Adm', email: 'adm@fees.com', password: '123456' })).ok, true);
  assert.equal((await U('/register', 'POST', { name: 'Ulisses', email: `u${Date.now()}@f.com`, password: '123456' })).ok, true);
  assert.equal((await T('/register', 'POST', { name: 'Tais', email: `t${Date.now()}@f.com`, password: '123456' })).ok, true);
  assert.equal((await ADM('/me')).user.is_admin, true);
});

test('série: tipo + multiplicador definem as taxas (fórmula da Kalshi)', async () => {
  assert.equal((await U('/admin/series', 'POST', { ticker: 'X', title: 'Xis' })).status, 403);
  assert.equal((await ADM('/admin/series', 'POST', { ticker: 'BAD', title: 'Ruim', fee_multiplier: 5 })).status, 400);
  const r = await ADM('/admin/series', 'POST', { ticker: 'dolar', title: 'Dólar', category: 'Economia', fee_type: 'quadratic_with_maker_fees', fee_multiplier: 1 });
  assert.equal(r.status, 201); S = r.series;
  assert.equal(S.ticker, 'DOLAR'); assert.equal(S.taker, 0.07); assert.equal(S.maker, 0.0175);
  assert.equal((await ADM('/admin/series', 'POST', { ticker: 'DOLAR', title: 'De novo' })).status, 409);
  const list = await U('/series');
  assert.ok(list.series.some(s => s.ticker === 'DOLAR'));
  assert.deepEqual(list.fee_types.map(t => t.id), ['quadratic', 'quadratic_with_maker_fees']);
});

test('evento criado numa série usa a taxa da série (as taxas digitadas são ignoradas)', async () => {
  ({ id: EV, market: MK } = await newEvent({ series_id: S.id, taker_fee_rate: 0.01, maker_fee_rate: 0 }));
  const d = await mkt(MK);
  assert.equal(d.market.taker_fee_rate, 0.07); assert.equal(d.market.maker_fee_rate, 0.0175);
  assert.equal(d.fee.series, 'DOLAR'); assert.equal(d.fee.source, 'series'); assert.equal(d.fee.mult, 1);
  ({ market: LEGACY } = await newEvent({ taker_fee_rate: 0.05, maker_fee_rate: 0 }));
  assert.equal((await mkt(LEGACY)).market.taker_fee_rate, 0.05);
  assert.equal((await mkt(LEGACY)).fee, null);
});

test('ordem no livro trava a garantia + a taxa máxima de maker', async () => {
  const r = await U('/orders', 'POST', { marketId: MK, side: 'YES', action: 'BUY', type: 'limit', price: 50, qty: 10 });
  assert.equal(r.status, 'open');
  assert.equal(await bal(U), 100000 - 500 - 5); // ceil(0,0175 × 10 × 0,5 × 0,5 × 100) = ceil(4,375) = 5
});

test('mudança imediata na série: mercados mudam e a ordem parada completa a garantia', async () => {
  const r = await ADM('/admin/fee_changes', 'POST', { series_id: S.id, fee_type: 'quadratic_with_maker_fees', fee_multiplier: 2 });
  assert.equal(r.status, 201); assert.equal(r.applied, true); assert.equal(r.markets, 1); assert.equal(r.cancelled, 0);
  const d = await mkt(MK);
  assert.equal(d.market.taker_fee_rate, 0.14); assert.equal(d.market.maker_fee_rate, 0.035);
  assert.equal(await bal(U), 100000 - 500 - 9); // nova reserva ceil(8,75) = 9 → tirou mais 4
  assert.equal((await mkt(LEGACY)).market.taker_fee_rate, 0.05); // evento sem série não muda
});

test('execução cobra as taxas novas: taker 14% × M e maker 3,5% × M', async () => {
  const r = await T('/orders', 'POST', { marketId: MK, side: 'NO', action: 'BUY', type: 'market', qty: 10 });
  assert.equal(r.filled, 10); assert.equal(r.fees, 35); // ceil(0,14 × 10 × 25) = 35
  assert.equal(await bal(T), 100000 - 500 - 35);
  assert.equal(await bal(U), 100000 - 500 - 9); // maker pagou 9 da reserva, nada volta (ceil(8,75) = 9)
});

test('ajuste no evento sobrepõe a série; vazio volta para a taxa da série', async () => {
  let r = await ADM('/admin/fee_changes', 'POST', { event_id: EV, fee_type: 'quadratic', fee_multiplier: 0.5 });
  assert.equal(r.applied, true);
  let d = await mkt(MK);
  assert.equal(d.market.taker_fee_rate, 0.035); assert.equal(d.market.maker_fee_rate, 0); assert.equal(d.fee.source, 'event');
  r = await ADM('/admin/fee_changes', 'POST', { event_id: EV, fee_type: null, fee_multiplier: null });
  d = await mkt(MK);
  assert.equal(d.market.taker_fee_rate, 0.14); assert.equal(d.fee.source, 'series');
  assert.equal((await ADM('/admin/fee_changes', 'POST', { series_id: S.id, fee_type: null, fee_multiplier: 1 })).status, 400);
  assert.equal((await ADM('/admin/fee_changes', 'POST', { series_id: S.id, event_id: EV, fee_type: 'quadratic', fee_multiplier: 1 })).status, 400);
});

test('mudança agendada aparece antes, é aplicada sozinha na hora e fica no histórico', async () => {
  const when = new Date(Date.now() + 2500).toISOString();
  const r = await ADM('/admin/fee_changes', 'POST', { series_id: S.id, fee_type: 'quadratic', fee_multiplier: 1, scheduled_at: when });
  assert.equal(r.applied, false);
  const pend = await U('/series/fee_changes?series_ticker=DOLAR');
  assert.equal(pend.series_fee_change_arr.length, 1); assert.equal(pend.series_fee_change_arr[0].fee_multiplier, 1);
  const d = await mkt(MK);
  assert.equal(d.market.taker_fee_rate, 0.14); assert.equal(d.fee_changes.length, 1); assert.equal(d.fee_changes[0].taker, 0.07);
  await sleep(5000);
  const after = await mkt(MK);
  assert.equal(after.market.taker_fee_rate, 0.07); assert.equal(after.market.maker_fee_rate, 0); assert.equal(after.fee_changes.length, 0);
  assert.equal((await U('/series/fee_changes?series_ticker=DOLAR')).series_fee_change_arr.length, 0);
  const hist = await U('/series/fee_changes?series_ticker=DOLAR&show_historical=true');
  assert.equal(hist.series_fee_change_arr.length, 2); // a imediata (×2) e a agendada (×1)
  assert.ok(hist.series_fee_change_arr.every(c => c.applied_at || c.cancelled));
});

test('mudança agendada pode ser cancelada antes de valer', async () => {
  const r = await ADM('/admin/fee_changes', 'POST', { series_id: S.id, fee_type: 'quadratic', fee_multiplier: 3, scheduled_at: new Date(Date.now() + 3000).toISOString() });
  assert.equal((await ADM(`/admin/fee_changes/${r.id}/cancel`, 'POST')).ok, true);
  assert.equal((await ADM(`/admin/fee_changes/${r.id}/cancel`, 'POST')).status, 400);
  await sleep(4500);
  assert.equal((await mkt(MK)).market.taker_fee_rate, 0.07);
});

test('novo resultado num evento da série nasce com a taxa da série', async () => {
  const s2 = (await ADM('/admin/series', 'POST', { ticker: 'CAMPEAO', title: 'Campeões', fee_type: 'quadratic', fee_multiplier: 1.5 })).series;
  const r = await ADM('/admin/events', 'POST', { title: 'Quem vence o campeonato de teste?', category: 'Esportes', close_at: week(), series_id: s2.id,
    outcomes: [{ title: 'Time A', price: 40 }, { title: 'Time B', price: 40 }], mutually_exclusive: true });
  const nm = await ADM(`/admin/events/${r.id}/markets`, 'POST', { title: 'Time C', price: 10 });
  assert.equal(nm.status, 201);
  assert.equal((await mkt(nm.id)).market.taker_fee_rate, 0.105);
  // tirar o evento da série mantém a taxa atual; colocar noutra série aplica a dela
  await ADM(`/admin/events/${r.id}/series`, 'POST', { series_id: S.id });
  assert.equal((await mkt(nm.id)).market.taker_fee_rate, 0.07);
});

test('parâmetros: só admin, limites, histórico e valem na hora', async () => {
  assert.equal((await U('/admin/settings')).status, 403);
  assert.equal((await ADM('/admin/settings', 'POST', { daily_bonus: -1 })).status, 400);
  assert.equal((await ADM('/admin/settings', 'POST', { nao_existe: 1 })).status, 400);
  const r = await ADM('/admin/settings', 'POST', { daily_bonus: '12,5', interest_apy: 4, start_balance: 9.7 });
  assert.equal(r.changed, 3);
  const cfg = await U('/config');
  assert.equal(cfg.daily_bonus, 1250); assert.equal(cfg.interest_apy, 0.04); assert.equal(cfg.start_balance, 970);
  const b = await T('/bonus', 'POST'); assert.equal(b.amount, 1250);
  const log = (await ADM('/admin/settings')).log;
  assert.ok(log.some(l => l.key === 'daily_bonus' && l.old_value === 5000 && l.new_value === 1250 && l.name === 'Adm'));
});

test('conta nova recebe as Fichas iniciais atuais; o lucro é medido contra o que ela recebeu', async () => {
  const W = client();
  await W('/register', 'POST', { name: 'Wan', email: `w${Date.now()}@f.com`, password: '123456' });
  assert.equal(await bal(W), 970);
  assert.equal((await W('/portfolio')).pnl, 0);
  assert.equal((await U('/portfolio')).start_balance, 100000);
  // taxa de maker sobe e a pessoa não tem saldo para a nova garantia: a ordem é cancelada e a garantia volta
  await ADM('/admin/fee_changes', 'POST', { series_id: S.id, fee_type: 'quadratic_with_maker_fees', fee_multiplier: 2 });
  const o = await W('/orders', 'POST', { marketId: MK, side: 'YES', action: 'BUY', type: 'limit', price: 50, qty: 19 });
  assert.equal(o.status, 'open');
  assert.equal(await bal(W), 970 - 950 - 17); // ceil(0,035 × 19 × 25) = 17
  const c = await ADM('/admin/fee_changes', 'POST', { series_id: S.id, fee_type: 'quadratic_with_maker_fees', fee_multiplier: 3 });
  assert.equal(c.cancelled, 1);
  assert.equal(await bal(W), 970);
  const notes = await W('/notifications');
  assert.ok(notes._data.some(n => /taxa de maker subiu/.test(n.text)));
});

// ---------- v4.4: proteção da plataforma (só intermediar, nunca perder) ----------
test('padrão seguro: robô e formador de combos desligados; RFQ só com cotações de pessoas', async () => {
  const cfg = await U('/config');
  assert.equal(cfg.bot_enabled, false); assert.equal(cfg.combo_bot_enabled, false); assert.equal(cfg.interest_enabled, false);
  const ev = await U('/events');
  const a = ev._data.find(e => e.markets.some(m => m.id === MK)), b = ev._data.find(e => e.markets.some(m => m.id === LEGACY));
  assert.ok(a && b && a.id !== b.id);
  const q = await U('/combos/quote', 'POST', { qty: 1, legs: [{ marketId: MK, side: 'YES' }, { marketId: LEGACY, side: 'YES' }] });
  assert.equal(q.status, 400); assert.match(q.error, /desligado/);
  const r = await U('/rfqs', 'POST', { qty: 1, legs: [{ marketId: MK, side: 'YES' }, { marketId: LEGACY, side: 'YES' }] });
  assert.ok(r.id); assert.equal(r._data.status, 'open'); assert.equal(r.quotes.length, 0); // nenhuma cotação da plataforma
  await U(`/rfqs/${r.id}`, 'DELETE');
});

test('resultado da Palpita: receita só de taxas pagas por pessoas; sem robô, nada a perder', async () => {
  assert.equal((await U('/admin/revenue')).status, 403);
  const rv = await ADM('/admin/revenue');
  assert.ok(rv.fees_trades > 0);
  assert.equal(rv.revenue, rv.fees_trades + rv.fees_combos);
  assert.equal(rv.bot_baseline, null); assert.equal(rv.bot_pnl, 0);
  assert.equal(rv.net, rv.revenue); // sem robô e sem rendimento, o resultado é a própria receita
  assert.ok(Array.isArray(rv.days));
});

test('trava: com perda máxima 0%, o robô de combos é desligado sozinho quando perde', async () => {
  assert.equal((await ADM('/admin/settings', 'POST', { combo_bot_enabled: 1, bot_loss_cap_pct: 0 })).changed, 1);
  assert.notEqual((await ADM('/admin/revenue')).bot_baseline, null);
  const legs = [{ marketId: MK, side: 'YES' }, { marketId: LEGACY, side: 'YES' }];
  const q = await U('/combos/quote', 'POST', { qty: 10, legs });
  assert.ok(q.quoteId, JSON.stringify(q));
  assert.equal((await U('/combos/accept', 'POST', { quoteId: q.quoteId })).ok, true);
  // os dois resultados dão Sim: o combo paga quem comprou e a plataforma (do outro lado) perde
  for (const id of [MK, LEGACY]) {
    await ADM(`/admin/markets/${id}/close`, 'POST');
    assert.equal((await ADM(`/admin/markets/${id}/settle`, 'POST', { outcome: 'YES', settlement_timer_seconds: 0 })).status, 200);
  }
  await sleep(5000);
  const cfg = await U('/config');
  assert.equal(cfg.combo_bot_enabled, false);
  const rv = await ADM('/admin/revenue');
  assert.ok(rv.bot_pnl < 0);
  const notes = await ADM('/notifications');
  assert.ok(notes._data.some(n => /Proteção da plataforma/.test(n.text)));
  const log = (await ADM('/admin/settings')).log;
  assert.ok(log.some(l => l.key === 'combo_bot_enabled' && l.new_value === 0 && l.name === null)); // desligado pelo sistema
});
