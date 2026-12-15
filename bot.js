// Robô formador de mercado: mantém ofertas de compra e venda em volta do preço justo,
// para que sempre haja com quem negociar (a Kalshi tem formadores de mercado profissionais).
const engine = require('./engine');

const LEVELS = [{ spread: 1, size: 60 }, { spread: 3, size: 120 }, { spread: 6, size: 250 }];

async function botId(pool) {
  const r = await pool.query('SELECT id FROM users WHERE is_bot=TRUE ORDER BY id LIMIT 1');
  return r.rows[0]?.id;
}

async function refreshMarket(pool, marketId, id) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await engine.lock(client);
    const m = (await client.query('SELECT * FROM markets WHERE id=$1', [marketId])).rows[0];
    if (!m || m.status !== 'open' || m.paused || new Date(m.close_at) <= new Date()) { await client.query('ROLLBACK'); return; }
    // Cancela as ofertas antigas do robô neste mercado
    const old = (await client.query(`SELECT * FROM orders WHERE market_id=$1 AND user_id=$2 AND status='open'`, [marketId, id])).rows;
    for (const o of old) {
      if (o.reserved > 0) await client.query('UPDATE users SET balance=balance+$2 WHERE id=$1', [id, o.reserved]);
      await client.query(`UPDATE orders SET status='cancelled', reserved=0, updated_at=NOW() WHERE id=$1`, [o.id]);
    }
    const fair = Math.min(95, Math.max(5, m.last_price ?? m.initial_price));
    for (const { spread, size } of LEVELS) {
      const yesBid = fair - spread, noBid = 100 - fair - spread;
      if (yesBid >= 1) await engine.placeOrder(client, { userId: id, marketId, side: 'YES', price: yesBid, qty: size, type: 'limit' });
      if (noBid >= 1) await engine.placeOrder(client, { userId: id, marketId, side: 'NO', price: noBid, qty: size, type: 'limit' });
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Robô: erro no mercado', marketId, e.message);
  } finally { client.release(); }
}

async function refreshAll(pool) {
  const id = await botId(pool);
  if (!id) return;
  const { rows } = await pool.query(`SELECT id FROM markets WHERE status='open' AND paused=FALSE AND close_at > NOW()`);
  for (const r of rows) await refreshMarket(pool, r.id, id);
}

module.exports = { refreshAll, refreshMarket, botId };
