// Motor de negociação do Palpita — livro de ofertas no modelo da Kalshi.
//
// Conceitos (iguais aos da Kalshi):
// - Cada mercado tem contratos SIM e NÃO. O vencedor paga 100¢; o perdedor, 0¢.
// - Só existem ORDENS DE COMPRA de SIM ou de NÃO. "Vender SIM a 60¢" equivale a "comprar NÃO a 40¢".
// - Uma compra de SIM a p¢ casa com uma compra de NÃO a q¢ quando p + q >= 100. O negócio sai no preço
//   da ordem que já estava no livro (maker); quem chega depois (taker) pode ter preço melhor que o limite.
// - Netting: quem tem SIM e compra NÃO (ou o contrário) "fecha" o par e recebe 100¢ por par na hora.
// - Colateral total: o custo máximo de uma ordem limitada fica travado até ela executar ou ser cancelada.
// - Taxa: arredondar_para_cima(taxa × contratos × P × (1 − P)), com P em reais/dólares, cobrada só na execução.
//   Taker: 7% por padrão. Maker: 0% por padrão (alguns mercados da Kalshi cobram 1,75%).
// Todos os valores em CENTAVOS de Ficha.

class TradeError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

const ENGINE_LOCK = 4242; // serializa operações de negociação (consistência total)

function fee(rate, qty, price) {
  if (!rate || qty <= 0) return 0;
  return Math.ceil(rate * qty * price * (100 - price) / 100 - 1e-9);
}

const other = side => side === 'YES' ? 'NO' : 'YES';

async function lock(client) { await client.query('SELECT pg_advisory_xact_lock($1)', [ENGINE_LOCK]); }

async function getMarket(client, id) {
  const { rows } = await client.query('SELECT * FROM markets WHERE id=$1', [id]);
  if (!rows[0]) throw new TradeError('Mercado não encontrado.', 404);
  return rows[0];
}

function tradable(m) {
  if (m.status !== 'open') return 'Este mercado está encerrado.';
  if (new Date(m.close_at) <= new Date()) return 'Este mercado está encerrado.';
  if (m.paused) return 'A negociação deste mercado está pausada.';
  return null;
}

async function getPosition(client, userId, marketId) {
  const { rows } = await client.query('SELECT * FROM positions WHERE user_id=$1 AND market_id=$2', [userId, marketId]);
  return rows[0] || { yes_qty: 0, no_qty: 0, yes_cost: 0, no_cost: 0, realized: 0, fees_paid: 0 };
}

// Altera o saldo de forma atômica. Retorna false se ficaria negativo.
async function moveBalance(client, userId, delta) {
  if (delta === 0) return true;
  const r = await client.query('UPDATE users SET balance=balance+$2 WHERE id=$1 AND balance+$2>=0 RETURNING balance', [userId, delta]);
  return r.rowCount > 0;
}

async function notify(client, userId, text, link = '') {
  const u = await client.query('SELECT is_bot FROM users WHERE id=$1', [userId]);
  if (u.rows[0]?.is_bot) return;
  await client.query('INSERT INTO notifications (user_id, text, link) VALUES ($1,$2,$3)', [userId, text, link]);
}

// Executa a parte de UM lado de um negócio: paga, aplica netting, atualiza posição.
// Retorna false se o participante não tiver saldo (nada é alterado nesse caso).
async function applySide(client, order, qty, price, feeCents) {
  const pos = await getPosition(client, order.user_id, order.market_id);
  const side = order.side;
  const oppQty = side === 'YES' ? pos.no_qty : pos.yes_qty;
  const netted = Math.min(qty, oppQty);

  // Uso planejado da cobertura e da reserva
  const coveredUse = Math.min(qty, order.covered_remaining);
  const uncovered = qty - coveredUse;
  const fromReserve = Math.min(order.reserved, uncovered * order.price);

  const delta = fromReserve - qty * price - feeCents + 100 * netted;
  // Verifica saldo: libera a reserva usada e cobra o custo; o netting devolve 100¢ por par.
  if (!(await moveBalance(client, order.user_id, delta))) return false;

  order.covered_remaining -= coveredUse;
  order.reserved -= fromReserve;

  // Posição
  let { yes_qty, no_qty, yes_cost, no_cost, realized, fees_paid } = pos;
  if (netted > 0) {
    const oCost = side === 'YES' ? no_cost : yes_cost;
    const portion = Math.round(oCost * netted / oppQty);
    realized += 100 * netted - portion - netted * price;
    if (side === 'YES') { no_qty -= netted; no_cost -= portion; } else { yes_qty -= netted; yes_cost -= portion; }
  }
  const rest = qty - netted;
  if (side === 'YES') { yes_qty += rest; yes_cost += rest * price; } else { no_qty += rest; no_cost += rest * price; }
  realized -= feeCents; fees_paid += feeCents;

  await client.query(
    `INSERT INTO positions (user_id, market_id, yes_qty, no_qty, yes_cost, no_cost, realized, fees_paid)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (user_id, market_id) DO UPDATE SET yes_qty=$3, no_qty=$4, yes_cost=$5, no_cost=$6, realized=$7, fees_paid=$8`,
    [order.user_id, order.market_id, yes_qty, no_qty, yes_cost, no_cost, realized, fees_paid]);
  return true;
}

async function saveOrder(client, o) {
  await client.query(
    `UPDATE orders SET remaining=$2, covered_remaining=$3, reserved=$4, status=$5, updated_at=NOW() WHERE id=$1`,
    [o.id, o.remaining, o.covered_remaining, o.reserved, o.status]);
}

async function cancelOrderRow(client, o) {
  if (o.reserved > 0) await moveBalance(client, o.user_id, o.reserved);
  o.reserved = 0; o.status = 'cancelled';
  await saveOrder(client, o);
}

// Quanto da posição oposta ainda está livre para cobrir novas ordens de venda
async function freeOpposite(client, userId, marketId, side) {
  const pos = await getPosition(client, userId, marketId);
  const opp = side === 'YES' ? pos.no_qty : pos.yes_qty;
  const r = await client.query(
    `SELECT COALESCE(SUM(covered_remaining),0)::int AS c FROM orders WHERE user_id=$1 AND market_id=$2 AND side=$3 AND status='open'`,
    [userId, marketId, side]);
  return { pos, free: Math.max(0, opp - r.rows[0].c) };
}

/**
 * Coloca uma ordem (dentro de uma transação já aberta).
 * @param {{userId:number, marketId:number, side:'YES'|'NO', price?:number, qty:number, type:'limit'|'market'}} p
 */
async function placeOrder(client, p) {
  await lock(client);
  const side = p.side === 'NO' ? 'NO' : p.side === 'YES' ? 'YES' : null;
  const type = p.type === 'market' ? 'market' : 'limit';
  const qty = Number(p.qty);
  const price = type === 'market' ? 99 : Number(p.price);
  if (!side) throw new TradeError('Escolha Sim ou Não.');
  if (!Number.isInteger(qty) || qty < 1 || qty > 1000000) throw new TradeError('Quantidade inválida (número inteiro de contratos).');
  if (!Number.isInteger(price) || price < 1 || price > 99) throw new TradeError('Preço inválido: use de 1¢ a 99¢.');

  const m = await getMarket(client, p.marketId);
  const why = tradable(m); if (why) throw new TradeError(why);
  const user = (await client.query('SELECT id, balance, is_bot FROM users WHERE id=$1', [p.userId])).rows[0];

  const { pos, free } = await freeOpposite(client, p.userId, m.id, side);
  const covered = Math.min(qty, free);

  // Limite de posição (contratos de exposição no lado comprado, incluindo ordens abertas)
  if (!user.is_bot) {
    const pend = (await client.query(
      `SELECT COALESCE(SUM(remaining - covered_remaining),0)::int AS q FROM orders WHERE user_id=$1 AND market_id=$2 AND side=$3 AND status='open'`,
      [p.userId, m.id, side])).rows[0].q;
    const sameQty = side === 'YES' ? pos.yes_qty : pos.no_qty;
    if (sameQty + pend + (qty - covered) > m.position_limit)
      throw new TradeError(`Limite de posição deste mercado: ${m.position_limit.toLocaleString('pt-BR')} contratos.`);
  }

  // Saldo mínimo: colateral da parte não coberta no preço limite
  if (type === 'limit' && user.balance < (qty - covered) * price)
    throw new TradeError(`Saldo insuficiente. Esta ordem precisa de ${((qty - covered) * price / 100).toFixed(2)} Fichas de garantia.`);

  const ins = await client.query(
    `INSERT INTO orders (user_id, market_id, side, price, qty, remaining, covered_remaining, reserved, type)
     VALUES ($1,$2,$3,$4,$5,$5,$6,0,$7) RETURNING *`, [p.userId, m.id, side, price, qty, covered, type]);
  const order = ins.rows[0];

  // Casamento com o livro (melhor preço primeiro; mesmo preço, ordem mais antiga primeiro)
  const makers = (await client.query(
    `SELECT * FROM orders WHERE market_id=$1 AND side=$2 AND status='open' AND price >= $3 AND user_id<>$4
     ORDER BY price DESC, id ASC`, [m.id, other(side), 100 - price, p.userId])).rows;

  let filled = 0, spent = 0, fees = 0, lastYes = null, stoppedForFunds = false;
  const makerFills = new Map();

  for (const mk of makers) {
    if (order.remaining <= 0) break;
    const tPrice = 100 - mk.price;
    let q = Math.min(order.remaining, mk.remaining);
    // Taker: tenta a quantidade máxima que o saldo permite
    while (q > 0) {
      const tFee = fee(m.taker_fee_rate, q, tPrice);
      await client.query('SAVEPOINT fill');
      const oSnap = { ...order };
      const okT = await applySide(client, order, q, tPrice, tFee);
      if (!okT) { await client.query('ROLLBACK TO SAVEPOINT fill'); Object.assign(order, oSnap); q = Math.floor(q / 2); continue; }
      const mFee = fee(m.maker_fee_rate, q, mk.price);
      const mkSnap = { ...mk };
      const okM = await applySide(client, mk, q, mk.price, mFee);
      if (!okM) {
        // O maker não tem mais como honrar a ordem: desfaz e cancela a ordem dele
        await client.query('ROLLBACK TO SAVEPOINT fill');
        Object.assign(order, oSnap);
        Object.assign(mk, mkSnap);
        await cancelOrderRow(client, mk);
        q = -1; break;
      }
      await client.query('RELEASE SAVEPOINT fill');
      order.remaining -= q; mk.remaining -= q;
      if (mk.remaining === 0) { mk.status = 'filled'; if (mk.reserved > 0) { await moveBalance(client, mk.user_id, mk.reserved); mk.reserved = 0; } }
      await saveOrder(client, mk);
      const yesPrice = side === 'YES' ? tPrice : mk.price;
      await client.query(
        `INSERT INTO trades (market_id, taker_user, maker_user, taker_order, maker_order, taker_side, yes_price, qty, taker_fee, maker_fee)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [m.id, p.userId, mk.user_id, order.id, mk.id, side, yesPrice, q, tFee, mFee]);
      filled += q; spent += q * tPrice; fees += tFee; lastYes = yesPrice;
      const agg = makerFills.get(mk.id) || { user: mk.user_id, side: mk.side, qty: 0, price: mk.price };
      agg.qty += q; makerFills.set(mk.id, agg);
      break;
    }
    if (q === 0) { stoppedForFunds = true; break; }
  }

  // O que sobrou: ordem limitada fica no livro (com colateral travado); ordem a mercado é cancelada
  if (order.remaining > 0 && type === 'limit') {
    const uncovered = Math.max(0, order.remaining - order.covered_remaining);
    const need = uncovered * price;
    if (await moveBalance(client, order.user_id, -need)) {
      order.reserved += need; order.status = 'open';
    } else {
      order.status = 'cancelled'; // saldo acabou durante a execução
    }
  } else {
    order.status = order.remaining === 0 ? 'filled' : 'cancelled';
  }
  if (order.status === 'cancelled' && order.reserved > 0) { await moveBalance(client, order.user_id, order.reserved); order.reserved = 0; }
  await saveOrder(client, order);

  if (filled > 0) {
    await client.query('UPDATE markets SET last_price=$1, volume=volume+$2 WHERE id=$3', [lastYes, filled, m.id]);
    await client.query('INSERT INTO price_history (market_id, price) VALUES ($1,$2)', [m.id, lastYes]);
    for (const f of makerFills.values()) {
      await notify(client, f.user, `Sua ordem de ${f.side === 'YES' ? 'SIM' : 'NÃO'} a ${f.price}¢ executou ${f.qty} contrato(s) em "${m.title}".`, `#/mercado/${m.id}`);
    }
  }
  if (type === 'market' && filled === 0 && !stoppedForFunds && makers.length === 0)
    throw new TradeError('Não há ofertas no livro para executar agora. Use uma ordem limitada.');
  if (filled === 0 && stoppedForFunds && type === 'market') throw new TradeError('Saldo insuficiente para executar.');

  return { orderId: order.id, status: order.status, filled, resting: order.status === 'open' ? order.remaining : 0,
    avgPrice: filled ? spent / filled : 0, cost: spent, fees, marketId: m.id };
}

async function cancelOrder(client, orderId, userId, isAdmin = false) {
  await lock(client);
  const { rows } = await client.query('SELECT * FROM orders WHERE id=$1', [orderId]);
  const o = rows[0];
  if (!o || (o.user_id !== userId && !isAdmin)) throw new TradeError('Ordem não encontrada.', 404);
  if (o.status !== 'open') throw new TradeError('Esta ordem não está aberta.');
  await cancelOrderRow(client, o);
  return o;
}

async function cancelAllOrders(client, marketId) {
  const { rows } = await client.query(`SELECT * FROM orders WHERE market_id=$1 AND status='open'`, [marketId]);
  for (const o of rows) await cancelOrderRow(client, o);
  return rows.length;
}

async function closeMarket(client, marketId) {
  await lock(client);
  const m = await getMarket(client, marketId);
  if (m.status !== 'open') return false;
  await cancelAllOrders(client, marketId);
  await client.query(`UPDATE markets SET status='closed' WHERE id=$1`, [marketId]);
  return true;
}

// Pagamento do SIM num contrato escalar (igual à Kalshi): proporcional ao valor apurado entre piso e teto.
function scalarYesPayout(m, value) {
  const span = m.cap_value - m.floor_value;
  if (!(span > 0)) throw new TradeError('Mercado escalar sem piso/teto válidos.');
  return Math.round(Math.min(1, Math.max(0, (value - m.floor_value) / span)) * 100);
}

/**
 * Liquidação. Binário: outcome YES/NO → o vencedor recebe 100¢ por contrato.
 * Escalar: value → cada SIM recebe yesPay¢ e cada NÃO recebe (100 − yesPay)¢.
 * Em eventos exclusivos, SIM em um resultado liquida os demais como NÃO.
 */
async function settleMarket(client, marketId, outcome, cascade = true, value = null) {
  await lock(client);
  const m = await getMarket(client, marketId);
  if (m.status === 'settled') throw new TradeError('Mercado já liquidado.');
  let yesPay;
  if (m.kind === 'scalar') {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) throw new TradeError('Informe o valor apurado.');
    value = Number(value);
    yesPay = scalarYesPayout(m, value);
    outcome = yesPay >= 50 ? 'YES' : 'NO';
  } else {
    if (outcome !== 'YES' && outcome !== 'NO') throw new TradeError('Resultado deve ser SIM ou NÃO.');
    yesPay = outcome === 'YES' ? 100 : 0; value = null;
  }
  await cancelAllOrders(client, marketId);
  const { rows } = await client.query('SELECT * FROM positions WHERE market_id=$1 AND (yes_qty>0 OR no_qty>0)', [marketId]);
  let paid = 0, winners = 0;
  const desc = m.kind === 'scalar' ? `com valor ${value}${m.unit} (Sim paga ${yesPay}¢, Não paga ${100 - yesPay}¢)` : `como ${outcome === 'YES' ? 'SIM' : 'NÃO'}`;
  for (const p of rows) {
    const payout = p.yes_qty * yesPay + p.no_qty * (100 - yesPay);
    if (payout > 0) { await moveBalance(client, p.user_id, payout); winners++; paid += payout; }
    const realized = p.realized + payout - p.yes_cost - p.no_cost;
    await client.query(
      `UPDATE positions SET yes_qty=0, no_qty=0, yes_cost=0, no_cost=0, realized=$3 WHERE user_id=$1 AND market_id=$2`,
      [p.user_id, marketId, realized]);
    await client.query(`INSERT INTO settlements (user_id, market_id, outcome, yes_qty, no_qty, payout) VALUES ($1,$2,$3,$4,$5,$6)`,
      [p.user_id, marketId, outcome, p.yes_qty, p.no_qty, payout]);
    await notify(client, p.user_id, `"${m.title}" foi liquidado ${desc}. Você recebeu ${(payout / 100).toFixed(2)} Fichas.`, `#/mercado/${marketId}`);
  }
  await client.query(`UPDATE markets SET status='settled', outcome=$2, under_review=FALSE, settled_at=NOW(), last_price=$3,
    yes_payout=$3, settle_value=$4 WHERE id=$1`, [marketId, outcome, yesPay, value]);
  await client.query('INSERT INTO price_history (market_id, price) VALUES ($1,$2)', [marketId, yesPay]);

  let cascaded = 0;
  if (cascade && m.kind !== 'scalar' && outcome === 'YES') {
    const ev = (await client.query('SELECT e.* FROM events e WHERE e.id=$1', [m.event_id])).rows[0];
    if (ev.mutually_exclusive) {
      const others = (await client.query(`SELECT id FROM markets WHERE event_id=$1 AND id<>$2 AND status<>'settled'`, [m.event_id, marketId])).rows;
      for (const o of others) { await settleMarket(client, o.id, 'NO', false); cascaded++; }
    }
  }
  return { winners, paid, cascaded, yesPay };
}

// Livro agregado por preço
async function orderBook(db, marketId) {
  const { rows } = await db.query(
    `SELECT side, price, SUM(remaining)::int AS qty, COUNT(*)::int AS n FROM orders
     WHERE market_id=$1 AND status='open' GROUP BY side, price ORDER BY price DESC`, [marketId]);
  return {
    yes: rows.filter(r => r.side === 'YES').map(r => ({ price: r.price, qty: r.qty })),
    no: rows.filter(r => r.side === 'NO').map(r => ({ price: r.price, qty: r.qty })),
  };
}

// Prévia de uma ordem sem executar (simula o casamento)
async function quote(db, { userId, marketId, side, price, qty, type }) {
  const m = (await db.query('SELECT * FROM markets WHERE id=$1', [marketId])).rows[0];
  if (!m) throw new TradeError('Mercado não encontrado.', 404);
  qty = Math.max(0, Math.min(1000000, parseInt(qty, 10) || 0));
  price = type === 'market' ? 99 : Math.max(1, Math.min(99, parseInt(price, 10) || 0));
  const makers = (await db.query(
    `SELECT price, remaining FROM orders WHERE market_id=$1 AND side=$2 AND status='open' AND price >= $3 AND user_id<>$4
     ORDER BY price DESC, id ASC`, [marketId, side === 'YES' ? 'NO' : 'YES', 100 - price, userId || 0])).rows;
  let left = qty, cost = 0, fees = 0, filled = 0;
  for (const mk of makers) {
    if (left <= 0) break;
    const q = Math.min(left, mk.remaining), tp = 100 - mk.price;
    cost += q * tp; fees += fee(m.taker_fee_rate, q, tp); filled += q; left -= q;
  }
  const resting = type === 'limit' ? left : 0;
  return { filled, avgPrice: filled ? cost / filled : 0, cost, fees, resting, restingCollateral: resting * price,
    total: cost + fees + resting * price, payoutIfWin: (filled + resting) * 100 };
}

module.exports = { scalarYesPayout, placeOrder, cancelOrder, cancelAllOrders, closeMarket, settleMarket, orderBook, quote, fee, TradeError, lock };
