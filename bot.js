// Robô formador de mercado: mantém ofertas de compra e venda em volta do preço justo,
// para que sempre haja com quem negociar (a Kalshi tem formadores de mercado profissionais).
//
// Proteções (v3.1):
// - Preço justo = média ponderada pelo volume dos negócios da última hora (e não só o último negócio).
// - O preço justo anda no máximo 1¢ por renovação quando houve pouco volume (menos de 100 contratos na hora)
//   e no máximo 3¢ com volume normal. Assim, um negócio pequeno a um preço extremo entre duas contas
//   não arrasta as ofertas do robô para lá.
// - Limite de estoque: o robô para de comprar um lado quando já tem BOT_MAX_POSITION contratos dele.
const engine = require('./engine');

const LEVELS = [{ spread: 1, size: 60 }, { spread: 3, size: 120 }, { spread: 6, size: 250 }];
const MAX_POSITION = Number(process.env.BOT_MAX_POSITION || 2000);
const WINDOW_MIN = 60, LOW_VOLUME = 100;

async function botId(pool) {
  const r = await pool.query('SELECT id FROM users WHERE is_bot=TRUE ORDER BY id LIMIT 1');
  return r.rows[0]?.id;
}

// Novo preço justo a partir do anterior, andando no máximo `step` centavos em direção à média da última hora.
function nextFair(prev, vwap, volume) {
  if (vwap === null) return prev;
  const step = volume >= LOW_VOLUME ? 3 : 1;
  const target = Math.round(vwap);
  return Math.min(95, Math.max(5, prev + Math.max(-step, Math.min(step, target - prev))));
}

async function refreshMarket(pool, marketId, id) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await engine.lock(client);
    if (!(await engine.exchangeStatus(client)).trading_active) { await client.query('ROLLBACK'); return; }
    const m = (await client.query('SELECT * FROM markets WHERE id=$1', [marketId])).rows[0];
    if (!m || m.status !== 'open' || m.paused || m.under_review || new Date(m.close_at) <= new Date()) { await client.query('ROLLBACK'); return; }
    // Cancela as ofertas antigas do robô neste mercado (com motivo registrado, como toda ordem cancelada)
    const old = (await client.query(`SELECT * FROM orders WHERE market_id=$1 AND user_id=$2 AND status='open'`, [marketId, id])).rows;
    for (const o of old) {
      if (o.reserved > 0) await client.query('UPDATE users SET balance=balance+$2 WHERE id=$1', [id, o.reserved]);
      await client.query(`UPDATE orders SET status='cancelled', reserved=0, cancel_reason='bot_refresh', updated_at=NOW() WHERE id=$1`, [o.id]);
    }
    const w = (await client.query(
      `SELECT COALESCE(SUM(yes_price::bigint * qty),0)::float AS s, COALESCE(SUM(qty),0)::int AS v FROM trades
       WHERE market_id=$1 AND created_at > NOW() - make_interval(mins => $2)`, [marketId, WINDOW_MIN])).rows[0];
    const prev = Math.min(95, Math.max(5, m.bot_fair ?? m.last_price ?? m.initial_price));
    const fair = nextFair(prev, w.v > 0 ? w.s / w.v : null, w.v);
    if (fair !== m.bot_fair) await client.query('UPDATE markets SET bot_fair=$2 WHERE id=$1', [marketId, fair]);

    const pos = (await client.query('SELECT yes_qty, no_qty FROM positions WHERE user_id=$1 AND market_id=$2', [id, marketId])).rows[0]
      || { yes_qty: 0, no_qty: 0 };
    for (const { spread, size } of LEVELS) {
      const yesBid = fair - spread, noBid = 100 - fair - spread;
      const fl = m.kind === 'scalar' ? (m.settlement_floor || 0) : 0;
      if (yesBid >= 1 && yesBid > fl && pos.yes_qty < MAX_POSITION) await engine.placeOrder(client, { userId: id, marketId, side: 'YES', price: yesBid, qty: size, type: 'limit' });
      if (noBid >= 1 && noBid < 100 - fl && pos.no_qty < MAX_POSITION) await engine.placeOrder(client, { userId: id, marketId, side: 'NO', price: noBid, qty: size, type: 'limit' });
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Robô: erro no mercado', marketId, e.message);
  } finally { client.release(); }
}

async function refreshAll(pool) {
  const id = await botId(pool);
  if (!id || !(await engine.exchangeStatus(pool)).trading_active) return;
  const { rows } = await pool.query(`SELECT id FROM markets WHERE status='open' AND paused=FALSE AND under_review=FALSE AND close_at > NOW()`);
  for (const r of rows) await refreshMarket(pool, r.id, id);
}

module.exports = { refreshAll, refreshMarket, botId, nextFair };
