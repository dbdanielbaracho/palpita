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
// Todos os valores em CENTAVOS de Ficha. Desde a v4.2: quantidade com até 2 casas (0,01 contrato) e preço com até
// 1 casa (0,1¢), conforme a estrutura de preço de cada mercado (ver units.js), como na Kalshi.

class TradeError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

const settings = require('./settings');
// v4.5: desconto de taxa dos formadores designados (user_id → fração perdoada). O servidor mantém este mapa.
let feeDiscounts = new Map();
function setFeeDiscounts(map) { feeDiscounts = map; }
const disc = uid => 1 - (feeDiscounts.get(uid) || 0);
const U = require('./units');
const { q2, p1, comp, milli, costUp, costDown } = U;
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
  // Como na Kalshi, só o estado "ativo" negocia: mercado com resultado em revisão não aceita ordens.
  if (m.under_review) return 'O resultado deste mercado está em revisão; a negociação está suspensa.';
  return null;
}

// Garantia da taxa de maker: uma ordem que fica no livro trava também a taxa máxima que pode pagar como maker,
// para nunca ser cancelada por falta de saldo na hora de executar.
function makerFeeReserve(rate, qty, price) { return rate && qty > 0 ? Math.ceil(rate * qty * price * (100 - price) / 100 - 1e-9) : 0; }

// Pausa geral da bolsa (como o "trading_active" da Kalshi): ninguém coloca nem altera ordens; cancelar continua liberado.
// ---------- Grupos de ordens (como na Kalshi) ----------
// Limite de contratos executados em uma janela móvel de 15 segundos. Passou do limite: o grupo dispara,
// todas as ordens abertas dele são canceladas e novas ordens são recusadas até o grupo ser reiniciado.
const GROUP_WINDOW_SECONDS = 15;
async function groupRollingQty(client, groupId) {
  return (await client.query(`SELECT COALESCE(SUM(qty),0)::float8 AS n FROM order_group_fills
    WHERE group_id=$1 AND created_at > now() - interval '${GROUP_WINDOW_SECONDS} seconds'`, [groupId])).rows[0].n;
}
async function groupOverLimit(client, groupId) {
  const g = (await client.query('SELECT contracts_limit, triggered FROM order_groups WHERE id=$1', [groupId])).rows[0];
  return g && !g.triggered && (await groupRollingQty(client, groupId)) > g.contracts_limit;
}
async function triggerOrderGroup(client, groupId) {
  await client.query('UPDATE order_groups SET triggered=true WHERE id=$1', [groupId]);
  const open = (await client.query(`SELECT * FROM orders WHERE order_group_id=$1 AND status='open'`, [groupId])).rows;
  for (const o of open) await cancelOrderRow(client, o, 'order_group');
  return open.length;
}
function checkGroupLimit(n) {
  if (!U.isQty(n) || Number(n) < 1) throw new TradeError('Limite do grupo inválido: de 1 a 1.000.000 contratos (até 2 casas decimais).');
  return q2(n);
}
async function getGroup(client, groupId, userId) {
  const g = (await client.query('SELECT * FROM order_groups WHERE id=$1 AND user_id=$2', [groupId, userId])).rows[0];
  if (!g) throw new TradeError('Grupo de ordens não encontrado.', 404);
  return g;
}
async function orderGroupAction(client, action, userId, groupId, limit) {
  await lock(client);
  if (action === 'create') {
    const n = checkGroupLimit(limit);
    return (await client.query('INSERT INTO order_groups (user_id, contracts_limit) VALUES ($1,$2) RETURNING *', [userId, n])).rows[0];
  }
  await getGroup(client, groupId, userId);
  if (action === 'trigger') await triggerOrderGroup(client, groupId);
  else if (action === 'reset') {
    await client.query('UPDATE order_groups SET triggered=false WHERE id=$1', [groupId]);
    await client.query('DELETE FROM order_group_fills WHERE group_id=$1', [groupId]);
  } else if (action === 'limit') {
    await client.query('UPDATE order_groups SET contracts_limit=$2 WHERE id=$1', [groupId, checkGroupLimit(limit)]);
    if (await groupOverLimit(client, groupId)) await triggerOrderGroup(client, groupId); // limite abaixo do volume atual dispara (Kalshi)
  } else if (action === 'delete') {
    await triggerOrderGroup(client, groupId);
    await client.query('DELETE FROM order_groups WHERE id=$1', [groupId]);
    return { deleted: true };
  }
  return orderGroupView(client, groupId);
}
async function orderGroupView(client, groupId) {
  const g = (await client.query('SELECT * FROM order_groups WHERE id=$1', [groupId])).rows[0];
  const orders = (await client.query(`SELECT id FROM orders WHERE order_group_id=$1 AND status='open' ORDER BY id`, [groupId])).rows.map(r => r.id);
  return { id: g.id, contracts_limit: g.contracts_limit, triggered: g.triggered,
    rolling_contracts: await groupRollingQty(client, groupId), orders, created_at: g.created_at };
}

async function exchangeStatus(db) {
  const rows = (await db.query(`SELECT key, value FROM meta WHERE key IN ('trading_paused','trading_resume_at')`)).rows;
  const kv = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const paused = kv.trading_paused === 'true';
  return { exchange_active: true, trading_active: !paused, exchange_estimated_resume_time: paused ? (kv.trading_resume_at || null) : null };
}
async function checkExchange(client) {
  if (!(await exchangeStatus(client)).trading_active) throw new TradeError('A negociação está pausada em toda a plataforma (manutenção). Você ainda pode cancelar ordens.');
}
async function setExchangePause(client, paused, resumeAt = null) {
  await lock(client);
  await client.query(`INSERT INTO meta (key, value) VALUES ('trading_paused', $1) ON CONFLICT (key) DO UPDATE SET value=$1`, [paused ? 'true' : 'false']);
  await client.query(`INSERT INTO meta (key, value) VALUES ('trading_resume_at', $1) ON CONFLICT (key) DO UPDATE SET value=$1`, [paused && resumeAt ? new Date(resumeAt).toISOString() : '']);
  let cancelled = 0;
  if (paused) {   // como na Kalshi: só as ordens marcadas "cancelar ao pausar" são canceladas
    const { rows } = await client.query(`SELECT * FROM orders WHERE status='open' AND cancel_on_pause=TRUE`);
    for (const o of rows) await cancelOrderRow(client, o, 'exchange_paused');
    cancelled = rows.length;
  }
  return { paused, cancelled };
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
// floor = piso de liquidação do mercado (escalar): quem compra Sim paga preço − piso, e cada par compensado paga 100 − piso.
async function applySide(client, order, qty, price, feeCents, floor = 0) {
  const pos = await getPosition(client, order.user_id, order.market_id);
  const side = order.side;
  const oppQty = side === 'YES' ? pos.no_qty : pos.yes_qty;
  const netted = q2(Math.min(qty, oppQty));

  // Uso planejado da cobertura e da reserva
  const coveredUse = q2(Math.min(qty, order.covered_remaining));
  const uncovered = q2(qty - coveredUse);
  // A reserva cobre o preço da parte descoberta e a taxa de maker (ver makerFeeReserve). Em execuções parciais
  // sai da reserva o valor arredondado para baixo; a última parte descoberta leva o que sobrou da reserva.
  const adj = side === 'YES' ? floor : 0, cp = p1(price - adj), pair = p1(100 - floor);
  const lastUncovered = uncovered > 0 && uncovered >= q2(order.remaining - order.covered_remaining);
  const fromReserve = Math.min(order.reserved, lastUncovered ? order.reserved : costDown(uncovered, p1(order.price - adj)) + feeCents);

  // Arredondamento como na Kalshi (contas comuns, saldo em centavos): o valor exato do negócio, em milésimos de
  // centavo, é arredondado para baixo; a sobra entra no acumulador da ordem e volta como 1¢ quando soma 1¢.
  const exact = milli(netted, pair) - milli(qty, cp);
  const change = Math.floor(exact / 1000);
  let acc = (order.rounding_acc || 0) + (exact - change * 1000);
  const rebate = Math.floor(acc / 1000); acc -= rebate * 1000;
  const delta = fromReserve - feeCents + change + rebate;
  // Verifica saldo: libera a reserva usada e cobra o custo; o netting devolve 100¢ por par.
  if (!(await moveBalance(client, order.user_id, delta))) return false;

  order.covered_remaining = q2(order.covered_remaining - coveredUse);
  order.reserved -= fromReserve;
  order.rounding_acc = acc;

  // Posição
  let { yes_qty, no_qty, yes_cost, no_cost, realized, fees_paid } = pos;
  yes_qty = Number(yes_qty); no_qty = Number(no_qty); yes_cost = Number(yes_cost); no_cost = Number(no_cost);
  realized = Number(realized); fees_paid = Number(fees_paid);
  const rest = q2(qty - netted);
  // sem compensação, o custo da posição é o que a pessoa de fato pagou (com o arredondamento e a devolução)
  const restCost = netted > 0 ? Math.round(milli(rest, cp) / 1000) : -(change + rebate);
  let portion = 0;
  if (netted > 0) {
    const oCost = side === 'YES' ? no_cost : yes_cost;
    portion = netted >= oppQty ? oCost : Math.round(oCost * netted / oppQty);
    if (side === 'YES') { no_qty = q2(no_qty - netted); no_cost -= portion; } else { yes_qty = q2(yes_qty - netted); yes_cost -= portion; }
  }
  // Resultado realizado = dinheiro que entrou/saiu (sem taxa) + custo da posição nova − custo da posição fechada
  realized += change + rebate + restCost - portion;
  if (side === 'YES') { yes_qty = q2(yes_qty + rest); yes_cost += restCost; } else { no_qty = q2(no_qty + rest); no_cost += restCost; }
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
    `UPDATE orders SET remaining=$2, covered_remaining=$3, reserved=$4, status=$5, fee_exact=$6, fee_charged=$7,
       cancel_reason=$8, qty=$9, rounding_acc=$10, updated_at=NOW() WHERE id=$1`,
    [o.id, o.remaining, o.covered_remaining, o.reserved, o.status, o.fee_exact || 0, o.fee_charged || 0, o.cancel_reason || null, o.qty, o.rounding_acc || 0]);
}

async function cancelOrderRow(client, o, reason = 'user') {
  if (o.reserved > 0) await moveBalance(client, o.user_id, o.reserved);
  o.reserved = 0; o.status = 'cancelled'; o.cancel_reason = reason;
  await saveOrder(client, o);
}

// Taxa arredondada POR ORDEM (como a Kalshi): a ordem acumula a taxa exata de todas as suas execuções
// (como taker e como maker) e paga sempre o arredondamento para cima do total acumulado.
function feeExact(rate, qty, price) { return rate ? rate * qty * price * (100 - price) / 100 : 0; }
function orderFee(order, rate, qty, price) {
  const exact = (order.fee_exact || 0) + feeExact(rate, qty, price);
  const charged = Math.max(order.fee_charged || 0, Math.ceil(exact - 1e-9));
  return { fee: charged - (order.fee_charged || 0), exact, charged };
}

// Quanto da posição oposta ainda está livre para cobrir novas ordens de venda
async function freeOpposite(client, userId, marketId, side) {
  const pos = await getPosition(client, userId, marketId);
  const opp = side === 'YES' ? pos.no_qty : pos.yes_qty;
  const r = await client.query(
    `SELECT COALESCE(SUM(covered_remaining),0)::float8 AS c FROM orders WHERE user_id=$1 AND market_id=$2 AND side=$3 AND status='open'`,
    [userId, marketId, side]);
  return { pos, free: Math.max(0, q2(opp - r.rows[0].c)) };
}

const expired = o => o.expires_at && new Date(o.expires_at) <= new Date();

/**
 * Coloca uma ordem (dentro de uma transação já aberta). Opções iguais às da API da Kalshi:
 *  type: 'limit' | 'market'           (a mercado = limite no maior preço da grade, 99¢ ou 99,9¢, com 'ioc')
 *  tif: 'gtc' | 'ioc' | 'fok'         (até cancelar | executa o possível e cancela o resto | tudo ou nada)
 *  expiresAt                          (só com 'gtc': a ordem vence sozinha nessa hora)
 *  postOnly                           (só maker: recusada se fosse executar na hora)
 *  reduceOnly                         (só reduz posição existente; exige 'ioc')
 *  maxCost (centavos)                 (custo máximo incluindo taxa; implica 'fok')
 *  clientOrderId                      (identificador do cliente; não pode repetir)
 *  stp: 'taker_at_cross' | 'maker'    (proteção contra autonegociação)
 *  cancelOnPause                      (cancela a ordem se o mercado for pausado)
 */
async function placeOrder(client, p) {
  await lock(client);
  const side = p.side === 'NO' ? 'NO' : p.side === 'YES' ? 'YES' : null;
  const type = p.type === 'market' ? 'market' : 'limit';
  const qty = Number(p.qty);
  let price = Number(p.price);
  let tif = ['gtc', 'ioc', 'fok'].includes(p.tif) ? p.tif : (type === 'market' ? 'ioc' : 'gtc');
  if (type === 'market' && tif === 'gtc') tif = 'ioc';
  const maxCost = p.maxCost !== undefined && p.maxCost !== null && p.maxCost !== '' ? Number(p.maxCost) : null;
  if (maxCost !== null) tif = 'fok';
  const stp = p.stp === 'maker' ? 'maker' : 'taker_at_cross';
  const expiresAt = p.expiresAt ? new Date(p.expiresAt) : null;
  const postOnly = !!p.postOnly, reduceOnly = !!p.reduceOnly, cancelOnPause = !!p.cancelOnPause;
  const clientOrderId = p.clientOrderId ? String(p.clientOrderId).slice(0, 100) : null;

  if (!side) throw new TradeError('Escolha Sim ou Não.');
  if (!U.isQty(qty)) throw new TradeError('Quantidade inválida: de 0,01 a 1.000.000 contratos, com até 2 casas decimais.');
  if (maxCost !== null && (!Number.isInteger(maxCost) || maxCost < 1)) throw new TradeError('Custo máximo inválido.');
  if (expiresAt) {
    if (isNaN(expiresAt)) throw new TradeError('Data de vencimento inválida.');
    if (tif !== 'gtc') throw new TradeError('Vencimento só pode ser usado em ordem "até cancelar".');
    if (expiresAt <= new Date()) throw new TradeError('O vencimento precisa ser no futuro.');
  }
  if (postOnly && (type !== 'limit' || tif !== 'gtc')) throw new TradeError('"Só maker" só vale para ordem limitada "até cancelar".');
  if (reduceOnly && tif !== 'ioc') throw new TradeError('"Só reduzir" só pode ser usado com "imediata ou cancela" (ou a mercado).');

  await checkExchange(client);
  const m = await getMarket(client, p.marketId);
  const why = tradable(m); if (why) throw new TradeError(why);
  // Frações de contrato e grade de preço do mercado (como na Kalshi)
  const structure = U.structureOf(m);
  if (m.fractional === false && !U.isQty(qty, false)) throw new TradeError('Este mercado só aceita contratos inteiros.');
  if (type === 'market') price = U.maxPrice(structure);
  else if (!U.isPrice(price, structure)) throw new TradeError(U.priceError(structure));
  price = p1(price);
  // Piso de liquidação (como na Kalshi): Sim acima do piso; Não abaixo de 100 − piso; quem compra Sim paga preço − piso
  const floor = floorOf(m);
  if (type === 'market' && side === 'NO') price = Math.min(price, p1(U.maxPrice(structure) - floor));
  if (floor && side === 'YES' && price <= floor) throw new TradeError(`Este mercado tem piso de ${floor}¢: o preço do Sim precisa ser maior que ${floor}¢.`);
  if (floor && side === 'NO' && price >= 100 - floor) throw new TradeError(`Este mercado tem piso de ${floor}¢: o preço do Não precisa ser menor que ${100 - floor}¢.`);
  const eff = pr => side === 'YES' ? p1(pr - floor) : pr;
  const user = (await client.query('SELECT id, balance, is_bot FROM users WHERE id=$1', [p.userId])).rows[0];
  const groupId = p.orderGroupId != null && p.orderGroupId !== '' ? Number(p.orderGroupId) : null;
  if (groupId !== null) {
    const g = (await client.query('SELECT * FROM order_groups WHERE id=$1 AND user_id=$2', [groupId, p.userId])).rows[0];
    if (!g) throw new TradeError('Grupo de ordens não encontrado.', 404);
    if (g.triggered) throw new TradeError('Este grupo de ordens foi disparado (atingiu o limite). Reinicie o grupo para colocar novas ordens.');
  }
  if (clientOrderId) {
    const dup = await client.query('SELECT 1 FROM orders WHERE user_id=$1 AND client_order_id=$2', [p.userId, clientOrderId]);
    if (dup.rowCount) throw new TradeError('Já existe uma ordem com este client_order_id.', 409);
  }

  const { pos, free } = await freeOpposite(client, p.userId, m.id, side);
  let wanted = q2(qty);
  if (reduceOnly) {
    wanted = q2(Math.min(qty, free));
    if (wanted < 0.01) throw new TradeError('"Só reduzir": você não tem posição do lado oposto para reduzir.');
  }
  const covered = q2(Math.min(wanted, free));

  // Livro do lado oposto que cruza com esta ordem (melhor preço primeiro; mesmo preço, mais antiga primeiro)
  const book = (await client.query(
    `SELECT * FROM orders WHERE market_id=$1 AND side=$2 AND status='open' AND price >= $3 ORDER BY price DESC, id ASC`,
    [m.id, other(side), comp(price)])).rows;
  const live = book.filter(o => !expired(o));

  // Limite de posição = PERDA MÁXIMA em Fichas (regra da Kalshi), contando posição + garantias de ordens abertas.
  // A parte nova é avaliada pelo custo real: o que executa na hora sai pelo preço do maker (e não pelo limite,
  // que numa ordem a mercado seria 99¢); só o que fica no livro conta pelo preço da ordem.
  if (!user.is_bot) {
    const resv = (await client.query(
      `SELECT COALESCE(SUM(reserved),0)::bigint AS r FROM orders WHERE user_id=$1 AND market_id=$2 AND status='open'`, [p.userId, m.id])).rows[0].r;
    let skip = covered, need = q2(wanted - covered), newCost = 0;
    for (const mk of live) {
      if (need <= 0) break;
      if (mk.user_id === p.userId) { if (stp === 'maker') continue; break; }
      let q = mk.remaining; const s = Math.min(skip, q); skip = q2(skip - s); q = q2(q - s);
      const u = Math.min(need, q); newCost += costUp(u, eff(comp(mk.price))); need = q2(need - u);
    }
    if (tif === 'gtc') newCost += costUp(need, eff(price));
    const exposure = Number(pos.yes_cost) + Number(pos.no_cost) + resv + newCost;
    if (exposure > m.max_loss_limit)
      throw new TradeError(`Limite de posição deste mercado: perda máxima de ${(m.max_loss_limit / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 })} Fichas.`);
  }

  if (type === 'limit' && tif === 'gtc') {
    const needGtc = costUp(q2(wanted - covered), eff(price)) + makerFeeReserve(m.maker_fee_rate, wanted, price);
    if (user.balance < needGtc)
      throw new TradeError(`Saldo insuficiente. Esta ordem precisa de ${(needGtc / 100).toFixed(2)} Fichas de garantia.`);
  }

  if (postOnly && live.length) throw new TradeError('Ordem "só maker" recusada: ela executaria na hora contra o livro.');

  // Tudo ou nada / custo máximo: simula antes de executar
  if (tif === 'fok') {
    let left = wanted, cost = 0, exact = 0;
    for (const mk of live) {
      if (left <= 0) break;
      if (mk.user_id === p.userId) { if (stp === 'maker') continue; break; }
      const q = Math.min(left, mk.remaining), tp = comp(mk.price);
      cost += costUp(q, eff(tp)); exact += feeExact(m.taker_fee_rate, q, tp); left = q2(left - q);
    }
    if (left > 0) throw new TradeError('Tudo ou nada: não há contratos suficientes no livro para executar a ordem inteira agora.');
    const total = cost + Math.ceil(exact - 1e-9);
    if (maxCost !== null && total > maxCost) throw new TradeError(`Custo máximo excedido: a ordem custaria ${(total / 100).toFixed(2)} Fichas (com taxa).`);
  }

  const ins = await client.query(
    `INSERT INTO orders (user_id, market_id, side, price, qty, remaining, covered_remaining, reserved, type, tif, expires_at,
       post_only, reduce_only, max_cost, client_order_id, stp, cancel_on_pause, order_group_id)
     VALUES ($1,$2,$3,$4,$5,$5,$6,0,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
    [p.userId, m.id, side, price, wanted, covered, type, tif, expiresAt, postOnly, reduceOnly, maxCost, clientOrderId, stp, cancelOnPause, groupId]);
  const order = ins.rows[0];

  order.rounding_acc = 0;
  let filled = 0, spent = 0, spentEff = 0, fees = 0, lastYes = null, stoppedForFunds = false, selfStop = false;
  const makerFills = new Map(), groupsHit = new Set();

  for (const mk of book) {
    if (order.remaining <= 0) break;
    if (expired(mk)) { await cancelOrderRow(client, mk, 'expired'); continue; }
    if (mk.user_id === p.userId) {
      // Proteção contra autonegociação (igual à Kalshi)
      if (stp === 'maker') { await cancelOrderRow(client, mk, 'self_trade'); continue; }
      selfStop = true; break;   // taker_at_cross: a ordem que chegou para aqui e o resto é cancelado
    }
    const tPrice = comp(mk.price);
    let q = q2(Math.min(order.remaining, mk.remaining));
    while (q > 0) {
      const tf = orderFee(order, m.taker_fee_rate * disc(p.userId), q, tPrice);
      await client.query('SAVEPOINT fill');
      const oSnap = { ...order };
      const okT = await applySide(client, order, q, tPrice, tf.fee, floor);
      if (!okT) { await client.query('ROLLBACK TO SAVEPOINT fill'); Object.assign(order, oSnap); q = U.halve(q, m.fractional !== false); continue; }
      const mf = orderFee(mk, m.maker_fee_rate * disc(mk.user_id), q, mk.price);
      const mkSnap = { ...mk };
      const okM = await applySide(client, mk, q, mk.price, mf.fee, floor);
      if (!okM) {
        await client.query('ROLLBACK TO SAVEPOINT fill');
        Object.assign(order, oSnap); Object.assign(mk, mkSnap);
        await cancelOrderRow(client, mk, 'insufficient_funds');
        q = -1; break;
      }
      await client.query('RELEASE SAVEPOINT fill');
      order.fee_exact = tf.exact; order.fee_charged = tf.charged;
      mk.fee_exact = mf.exact; mk.fee_charged = mf.charged;
      order.remaining = q2(order.remaining - q); mk.remaining = q2(mk.remaining - q);
      if (mk.remaining <= 0) { mk.status = 'filled'; if (mk.reserved > 0) { await moveBalance(client, mk.user_id, mk.reserved); mk.reserved = 0; } }
      await saveOrder(client, mk);
      const yesPrice = side === 'YES' ? tPrice : mk.price;
      await client.query(
        `INSERT INTO trades (market_id, taker_user, maker_user, taker_order, maker_order, taker_side, yes_price, qty, taker_fee, maker_fee)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [m.id, p.userId, mk.user_id, order.id, mk.id, side, yesPrice, q, tf.fee, mf.fee]);
      for (const g of [order.order_group_id, mk.order_group_id]) if (g) {
        await client.query('INSERT INTO order_group_fills (group_id, qty) VALUES ($1,$2)', [g, q]); groupsHit.add(g);
      }
      filled = q2(filled + q); spent += milli(q, tPrice); spentEff += milli(q, eff(tPrice)); fees += tf.fee; lastYes = yesPrice;
      const agg = makerFills.get(mk.id) || { user: mk.user_id, side: mk.side, qty: 0, price: mk.price };
      agg.qty = q2(agg.qty + q); makerFills.set(mk.id, agg);
      break;
    }
    if (q === 0) { stoppedForFunds = true; break; }
  }

  if (tif === 'fok' && order.remaining > 0)
    throw new TradeError(stoppedForFunds ? 'Tudo ou nada: saldo insuficiente para executar a ordem inteira.' : 'Tudo ou nada: não foi possível executar a ordem inteira.');

  // O que sobrou: 'gtc' fica no livro com garantia travada; 'ioc' e mercado cancelam o resto
  if (order.remaining > 0 && tif === 'gtc' && !selfStop) {
    const uncovered = Math.max(0, q2(order.remaining - order.covered_remaining));
    const need = costUp(uncovered, eff(price)) + makerFeeReserve(m.maker_fee_rate, order.remaining, price);
    if (await moveBalance(client, order.user_id, -need)) { order.reserved += need; order.status = 'open'; }
    else { order.status = 'cancelled'; order.cancel_reason = 'insufficient_funds'; }
  } else if (order.remaining > 0) {
    order.status = 'cancelled';
    order.cancel_reason = selfStop ? 'self_trade' : tif;
  } else {
    order.status = 'filled';
  }
  if (order.status === 'cancelled' && order.reserved > 0) { await moveBalance(client, order.user_id, order.reserved); order.reserved = 0; }
  await saveOrder(client, order);

  for (const g of groupsHit) if (await groupOverLimit(client, g)) {
    await triggerOrderGroup(client, g);
    if (g === order.order_group_id) Object.assign(order, (await client.query('SELECT * FROM orders WHERE id=$1', [order.id])).rows[0]);
  }
  if (filled > 0) {
    await client.query('UPDATE markets SET last_price=$1, volume=volume+$2 WHERE id=$3', [lastYes, filled, m.id]);
    await client.query('INSERT INTO price_history (market_id, price) VALUES ($1,$2)', [m.id, lastYes]);
    for (const f of makerFills.values()) {
      await notify(client, f.user, `Sua ordem de ${f.side === 'YES' ? 'SIM' : 'NÃO'} a ${U.br(f.price)}¢ executou ${U.br(f.qty)} contrato(s) em "${m.title}".`, `#/mercado/${m.id}`);
    }
  }
  if (type === 'market' && filled === 0 && !stoppedForFunds && !selfStop && !live.some(o => o.user_id !== p.userId))
    throw new TradeError('Não há ofertas no livro para executar agora. Use uma ordem limitada.');
  if (filled === 0 && stoppedForFunds && tif !== 'gtc') throw new TradeError('Saldo insuficiente para executar.');

  return { orderId: order.id, status: order.status, filled, resting: order.status === 'open' ? order.remaining : 0,
    avgPrice: filled ? spent / 1000 / filled : 0, cost: Math.round(spentEff) / 1000, fees, marketId: m.id, cancelReason: order.cancel_reason || null,
    clientOrderId };
}

async function cancelOrder(client, orderId, userId, isAdmin = false) {
  await lock(client);
  const { rows } = await client.query('SELECT * FROM orders WHERE id=$1', [orderId]);
  const o = rows[0];
  if (!o || (o.user_id !== userId && !isAdmin)) throw new TradeError('Ordem não encontrada.', 404);
  if (o.status !== 'open') throw new TradeError('Esta ordem não está aberta.');
  await cancelOrderRow(client, o, isAdmin && o.user_id !== userId ? 'admin' : 'user');
  return o;
}

/**
 * Alterar ordem (amend da Kalshi). Só diminuir a quantidade no mesmo preço mantém a prioridade na fila;
 * mudar o preço ou aumentar a quantidade cancela e cria uma nova ordem (vai para o fim da fila).
 */
async function amendOrder(client, orderId, userId, { price, qty }) {
  await lock(client);
  const o = (await client.query('SELECT * FROM orders WHERE id=$1', [orderId])).rows[0];
  if (!o || o.user_id !== userId) throw new TradeError('Ordem não encontrada.', 404);
  if (o.status !== 'open') throw new TradeError('Esta ordem não está aberta.');
  await checkExchange(client);
  const am = await getMarket(client, o.market_id), st = U.structureOf(am);
  const newPrice = price === undefined || price === null || price === '' ? o.price : Number(price);
  const newQty = qty === undefined || qty === null || qty === '' ? o.remaining : Number(qty);
  if (!U.isQty(newQty, am.fractional !== false)) throw new TradeError('Quantidade inválida.');
  if (!U.isPrice(newPrice, st)) throw new TradeError(U.priceError(st));
  if (newPrice === o.price && newQty === o.remaining) return { orderId: o.id, status: 'open', resting: o.remaining, kept: true };
  if (newPrice === o.price && newQty < o.remaining) {
    // Diminuir: mantém a prioridade. Libera primeiro a parte com garantia travada.
    const dec = q2(o.remaining - newQty);
    const uncovered = q2(o.remaining - o.covered_remaining);
    const fromUnc = Math.min(dec, uncovered);
    o.covered_remaining = q2(o.covered_remaining - (dec - fromUnc));
    // Garantia que continua necessária: preço da parte descoberta + taxa máxima de maker do que sobrou
    const mk = await getMarket(client, o.market_id);
    const needed = costUp(q2(newQty - o.covered_remaining), p1(o.price - (o.side === 'YES' ? floorOf(mk) : 0))) + makerFeeReserve(mk.maker_fee_rate, newQty, o.price);
    const release = Math.max(0, o.reserved - needed);
    if (release > 0) await moveBalance(client, o.user_id, release);
    o.reserved -= release;
    o.remaining = q2(newQty); o.qty = q2(o.qty - dec);
    await saveOrder(client, o);
    return { orderId: o.id, status: 'open', resting: o.remaining, kept: true };
  }
  await cancelOrderRow(client, o, 'amended');
  const r = await placeOrder(client, { userId, marketId: o.market_id, side: o.side, price: newPrice, qty: newQty, type: 'limit', tif: 'gtc',
    expiresAt: o.expires_at, postOnly: o.post_only, stp: o.stp, cancelOnPause: o.cancel_on_pause, orderGroupId: o.order_group_id });
  return { ...r, kept: false, replaced: o.id };
}

// Cancela ordens vencidas (chamado pelo agendador)
async function expireOrders(client) {
  await lock(client);
  const { rows } = await client.query(`SELECT * FROM orders WHERE status='open' AND expires_at IS NOT NULL AND expires_at <= NOW()`);
  for (const o of rows) await cancelOrderRow(client, o, 'expired');
  return rows;
}

async function cancelAllOrders(client, marketId, reason = 'market_closed', onlyCancelOnPause = false) {
  const { rows } = await client.query(
    `SELECT * FROM orders WHERE market_id=$1 AND status='open' ${onlyCancelOnPause ? 'AND cancel_on_pause=TRUE' : ''}`, [marketId]);
  for (const o of rows) await cancelOrderRow(client, o, reason);
  return rows.length;
}

// Mercado anulado (como a regra 2.8 da Kalshi): todas as ordens são canceladas e cada pessoa recebe de volta o que pagou
// para entrar nas posições ainda abertas, mais as taxas pagas neste mercado. Combos com esta perna são desfeitos e
// cada lado recebe o que colocou. Lucro ou prejuízo de posições já fechadas antes da anulação continua como está.
async function voidMarket(client, marketId, reason = '') {
  await lock(client);
  const m = await getMarket(client, marketId);
  if (m.status === 'settled' || m.status === 'voided') throw new TradeError('Este mercado já foi liquidado ou anulado.');
  await cancelAllOrders(client, marketId, 'market_voided');
  const { rows } = await client.query('SELECT * FROM positions WHERE market_id=$1 AND (yes_qty>0 OR no_qty>0 OR fees_paid>0)', [marketId]);
  let refunded = 0, people = 0;
  for (const p of rows) {
    const refund = Number(p.yes_cost) + Number(p.no_cost) + Number(p.fees_paid);
    if (refund > 0) { await moveBalance(client, p.user_id, refund); refunded += refund; people++; }
    await client.query(`UPDATE positions SET yes_qty=0, no_qty=0, yes_cost=0, no_cost=0, fees_paid=0, realized=realized+$3
      WHERE user_id=$1 AND market_id=$2`, [p.user_id, marketId, Number(p.fees_paid)]);
    if (p.yes_qty > 0 || p.no_qty > 0)
      await client.query(`INSERT INTO settlements (user_id, market_id, outcome, yes_qty, no_qty, payout) VALUES ($1,$2,'VOID',$3,$4,$5)`,
        [p.user_id, marketId, p.yes_qty, p.no_qty, refund]);
    if (refund > 0) await notify(client, p.user_id, `"${m.title}" foi anulado${reason ? ` (${reason})` : ''}. Você recebeu de volta ${(refund / 100).toFixed(2)} Fichas.`, `#/mercado/${marketId}`);
  }
  await client.query(`UPDATE markets SET status='voided', outcome=NULL, under_review=FALSE, paused=FALSE, settled_at=NOW() WHERE id=$1`, [marketId]);
  const combos = (await client.query(`SELECT * FROM combos WHERE status='open' AND legs @> $1::jsonb`, [JSON.stringify([{ market_id: marketId }])])).rows;
  for (const c of combos) {
    // Cada lado recebe de volta o que pagou; a taxa volta para quem pagou (quem pediu a cotação).
    const payer = c.fee_payer || c.user_id;
    const back = { [c.user_id]: costUp(c.qty, c.price), [c.maker_id]: costDown(c.qty, comp(c.price)) };
    back[payer] = (back[payer] || 0) + Number(c.fee);
    for (const [uid, v] of Object.entries(back)) await moveBalance(client, Number(uid), v);
    await client.query(`UPDATE combos SET status='voided', payout=$2, closed_at=NOW() WHERE id=$1`, [c.id, back[c.user_id]]);
    for (const uid of [c.user_id, c.maker_id])
      await notify(client, uid, `O combo #${c.id} foi desfeito porque uma das pernas foi anulada. Você recebeu de volta ${(back[uid] / 100).toFixed(2)} Fichas.`, '#/carteira');
  }
  return { refunded, people, combos: combos.length };
}
// ---------- Determinado → contestação → correção → liquidado (ciclo da Kalshi) ----------
// O admin determina o resultado; começa o prazo de liquidação (settlement timer). Durante o prazo, quem tem posição
// pode contestar. Contestado, o admin corrige (amended, o prazo recomeça) ou rejeita (volta a determinado, prazo recomeça).
// Terminado o prazo sem contestação aberta, o mercado é liquidado e os vencedores recebem.
const DETERMINED = ['determined', 'disputed', 'amended'];
function timerOf(t) {
  if (t === undefined || t === null || t === '') return settings.get('settlement_timer_seconds');
  t = Number(t);
  if (!Number.isInteger(t) || t < 0 || t > 30 * 86400) throw new TradeError('Prazo de liquidação inválido (0 a 30 dias, em segundos).');
  return t;
}
function resultOf(m, outcome, value) {
  if (m.kind === 'scalar') {
    if (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) throw new TradeError('Informe o valor apurado.');
    value = Number(value);
    const yesPay = Math.max(floorOf(m), scalarYesPayout(m, value)); // o Sim nunca vale menos que o piso já garantido
    return { outcome: yesPay >= 50 ? 'YES' : 'NO', yesPay, value };
  }
  if (outcome !== 'YES' && outcome !== 'NO') throw new TradeError('Resultado deve ser SIM ou NÃO.');
  return { outcome, yesPay: outcome === 'YES' ? 100 : 0, value: null };
}
function resultText(m, r) {
  return m.kind === 'scalar' ? `valor ${r.value}${m.unit} (Sim paga ${r.yesPay}¢)` : (r.outcome === 'YES' ? 'SIM' : 'NÃO');
}
async function notifyHolders(client, m, text) {
  const { rows } = await client.query('SELECT user_id FROM positions WHERE market_id=$1 AND (yes_qty>0 OR no_qty>0)', [m.id]);
  for (const p of rows) await notify(client, p.user_id, text, `#/mercado/${m.id}`);
}
async function exclusiveYesTaken(client, m) {
  return (await client.query(
    `SELECT 1 FROM markets mk JOIN events e ON e.id=mk.event_id
     WHERE mk.event_id=$1 AND mk.id<>$2 AND e.mutually_exclusive AND mk.outcome='YES' AND mk.status IN ('settled','determined','disputed','amended')`,
    [m.event_id, m.id])).rowCount > 0;
}
async function determineMarket(client, marketId, outcome, value = null, timer, cascade = true) {
  await lock(client);
  const m = await getMarket(client, marketId);
  if (m.status === 'settled' || m.status === 'voided') throw new TradeError('Mercado já liquidado ou anulado.');
  if (DETERMINED.includes(m.status)) throw new TradeError('O resultado já foi determinado. Use "corrigir" para mudar.');
  if (cascade && m.status === 'open' && new Date(m.close_at) > new Date())
    throw new TradeError('Encerre o mercado antes de liquidar: o resultado só é definido depois do encerramento.');
  const t = timerOf(timer);
  const r = resultOf(m, outcome, value);
  if (cascade && m.kind !== 'scalar' && r.outcome === 'YES' && await exclusiveYesTaken(client, m))
    throw new TradeError('Evento exclusivo: outro resultado já foi determinado como SIM.');
  await cancelAllOrders(client, marketId, 'market_closed');
  await client.query(`UPDATE markets SET status='determined', outcome=$2, yes_payout=$3, settle_value=$4, last_price=$3, under_review=FALSE,
    determined_at=NOW(), settle_after=NOW() + make_interval(secs => $5) WHERE id=$1`, [marketId, r.outcome, r.yesPay, r.value, t]);
  if (t > 0) await notifyHolders(client, m, `Resultado determinado em "${m.title}": ${resultText(m, r)}. O pagamento sai ao fim do prazo de contestação.`);
  let cascaded = 0;
  if (cascade && m.kind !== 'scalar' && r.outcome === 'YES') {
    const ev = (await client.query('SELECT mutually_exclusive FROM events WHERE id=$1', [m.event_id])).rows[0];
    if (ev.mutually_exclusive) {
      const others = (await client.query(`SELECT id FROM markets WHERE event_id=$1 AND id<>$2 AND status NOT IN ('settled','voided','determined','disputed','amended')`, [m.event_id, marketId])).rows;
      for (const o of others) { await determineMarket(client, o.id, 'NO', null, t, false); cascaded++; }
    }
  }
  const out = { determined: true, yesPay: r.yesPay, outcome: r.outcome, cascaded, settle_after: new Date(Date.now() + t * 1000).toISOString(), winners: 0, paid: 0, combos: 0, finalized: false };
  if (t === 0) Object.assign(out, await finalizeMarket(client, marketId), { finalized: true, cascaded });
  return out;
}
async function finalizeMarket(client, marketId) {
  await lock(client);
  const m = await getMarket(client, marketId);
  if (m.status === 'disputed') throw new TradeError('Há contestação aberta: corrija ou rejeite antes de liquidar.');
  if (m.status !== 'determined' && m.status !== 'amended') throw new TradeError('Este mercado não tem resultado determinado aguardando pagamento.');
  return settleMarket(client, marketId, m.outcome, false, m.kind === 'scalar' ? Number(m.settle_value) : null);
}
async function disputeMarket(client, marketId, userId, reason) {
  await lock(client);
  const m = await getMarket(client, marketId);
  reason = String(reason || '').trim().slice(0, 500);
  if (m.status !== 'determined' && m.status !== 'amended' && m.status !== 'disputed') throw new TradeError('Só dá para contestar um resultado determinado que ainda não foi pago.');
  if (m.status !== 'disputed' && new Date(m.settle_after) <= new Date()) throw new TradeError('O prazo de contestação terminou.');
  if (reason.length < 5) throw new TradeError('Explique o motivo da contestação.');
  const pos = (await client.query('SELECT 1 FROM positions WHERE market_id=$1 AND user_id=$2 AND (yes_qty>0 OR no_qty>0)', [marketId, userId])).rowCount;
  if (!pos) throw new TradeError('Só quem tem posição neste mercado pode contestar.');
  if ((await client.query(`SELECT 1 FROM disputes WHERE market_id=$1 AND user_id=$2 AND status='open'`, [marketId, userId])).rowCount)
    throw new TradeError('Você já tem uma contestação aberta neste mercado.');
  const d = (await client.query('INSERT INTO disputes (market_id, user_id, reason) VALUES ($1,$2,$3) RETURNING id', [marketId, userId, reason])).rows[0];
  await client.query(`UPDATE markets SET status='disputed' WHERE id=$1`, [marketId]);
  const admins = (await client.query('SELECT id FROM users WHERE is_admin')).rows;
  for (const a of admins) await notify(client, a.id, `Contestação no resultado de "${m.title}": ${reason}`, '#/admin');
  return { disputeId: d.id, status: 'disputed' };
}
async function amendMarket(client, marketId, outcome, value = null, timer, cascade = true) {
  await lock(client);
  const m = await getMarket(client, marketId);
  if (!DETERMINED.includes(m.status)) throw new TradeError('Só dá para corrigir um resultado determinado que ainda não foi pago.');
  const t = timerOf(timer);
  const r = resultOf(m, outcome, value);
  await client.query(`UPDATE markets SET status='amended', outcome=$2, yes_payout=$3, settle_value=$4, last_price=$3,
    settle_after=NOW() + make_interval(secs => $5) WHERE id=$1`, [marketId, r.outcome, r.yesPay, r.value, t]);
  await client.query(`UPDATE disputes SET status='upheld', resolved_at=NOW() WHERE market_id=$1 AND status='open'`, [marketId]);
  if (t > 0) await notifyHolders(client, m, `Resultado corrigido em "${m.title}": agora é ${resultText(m, r)}. O prazo de contestação recomeçou.`);
  let cascaded = 0;
  if (cascade && m.kind !== 'scalar' && r.outcome === 'YES') {
    // Evento exclusivo: corrigir um resultado para Sim corrige para Não o que estava como Sim
    const others = (await client.query(
      `SELECT mk.id FROM markets mk JOIN events e ON e.id=mk.event_id WHERE mk.event_id=$1 AND mk.id<>$2 AND e.mutually_exclusive
       AND mk.outcome='YES' AND mk.status IN ('determined','disputed','amended')`, [m.event_id, marketId])).rows;
    for (const o of others) { await amendMarket(client, o.id, 'NO', null, t, false); cascaded++; }
    if ((await client.query(`SELECT 1 FROM markets mk JOIN events e ON e.id=mk.event_id WHERE mk.event_id=$1 AND mk.id<>$2
         AND e.mutually_exclusive AND mk.outcome='YES' AND mk.status='settled'`, [m.event_id, marketId])).rowCount)
      throw new TradeError('Evento exclusivo: outro resultado já foi pago como SIM.');
  }
  const out = { amended: true, yesPay: r.yesPay, outcome: r.outcome, cascaded, winners: 0, paid: 0, finalized: false };
  if (t === 0) Object.assign(out, await finalizeMarket(client, marketId), { finalized: true, cascaded });
  return out;
}
async function rejectDisputes(client, marketId, timer) {
  await lock(client);
  const m = await getMarket(client, marketId);
  if (m.status !== 'disputed') throw new TradeError('Não há contestação aberta neste mercado.');
  const t = timerOf(timer);
  const ds = (await client.query(`UPDATE disputes SET status='rejected', resolved_at=NOW() WHERE market_id=$1 AND status='open' RETURNING user_id`, [marketId])).rows;
  await client.query(`UPDATE markets SET status='determined', settle_after=NOW() + make_interval(secs => $2) WHERE id=$1`, [marketId, t]);
  for (const d of ds) await notify(client, d.user_id, `Sua contestação em "${m.title}" foi analisada e o resultado foi mantido.`, `#/mercado/${marketId}`);
  if (t === 0) return { rejected: ds.length, ...(await finalizeMarket(client, marketId)), finalized: true };
  return { rejected: ds.length, finalized: false };
}
async function finalizeDue(client) {
  const due = (await client.query(`SELECT id FROM markets WHERE status IN ('determined','amended') AND settle_after <= NOW() ORDER BY id`)).rows;
  for (const d of due) await finalizeMarket(client, d.id);
  return due.length;
}

function floorOf(m) { return m && m.kind === 'scalar' ? (m.settlement_floor || 0) : 0; }
// Subir o piso de liquidação (como na Kalshi): quem tem Sim recebe a diferença × contratos na hora; ordens de Sim
// no piso ou abaixo e de Não em 100 − piso ou acima são canceladas; as outras ordens de Sim devolvem a garantia que sobrou.
async function raiseFloor(client, marketId, newFloor) {
  await lock(client);
  const m = await getMarket(client, marketId);
  if (m.kind !== 'scalar') throw new TradeError('Piso de liquidação só existe em mercado escalar.');
  if (m.status !== 'open' && m.status !== 'closed') throw new TradeError('O resultado deste mercado já foi definido.');
  newFloor = Number(newFloor);
  const old = m.settlement_floor || 0;
  if (!Number.isInteger(newFloor) || newFloor <= old || newFloor > 98) throw new TradeError(`O novo piso precisa ser um número inteiro maior que ${old}¢ e no máximo 98¢.`);
  const d = newFloor - old;
  const pos = (await client.query('SELECT user_id, yes_qty FROM positions WHERE market_id=$1 AND yes_qty>0', [marketId])).rows;
  let credited = 0;
  for (const p of pos) {
    const cr = costDown(p.yes_qty, d);
    await moveBalance(client, p.user_id, cr); credited += cr;
    await client.query('UPDATE positions SET realized=realized+$3 WHERE user_id=$1 AND market_id=$2', [p.user_id, marketId, cr]);
    await notify(client, p.user_id, `O piso de "${m.title}" subiu para ${newFloor}¢. Você recebeu ${(cr / 100).toFixed(2)} Fichas pelos seus ${U.br(p.yes_qty)} contratos de Sim.`, `#/mercado/${marketId}`);
  }
  let cancelled = 0;
  const open = (await client.query(`SELECT * FROM orders WHERE market_id=$1 AND status='open'`, [marketId])).rows;
  for (const o of open) {
    if ((o.side === 'YES' && o.price <= newFloor) || (o.side === 'NO' && o.price >= 100 - newFloor)) { await cancelOrderRow(client, o, 'floor_raised'); cancelled++; continue; }
    if (o.side === 'YES') {
      const back = Math.min(o.reserved, costDown(Math.max(0, q2(o.remaining - o.covered_remaining)), d));
      if (back > 0) { await moveBalance(client, o.user_id, back); o.reserved -= back; await saveOrder(client, o); }
    }
  }
  await client.query('UPDATE markets SET settlement_floor=$2 WHERE id=$1', [marketId, newFloor]);
  return { settlement_floor: newFloor, credited, cancelled };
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
  if (m.status === 'settled' || m.status === 'voided') throw new TradeError('Mercado já liquidado ou anulado.');
  // Como na Kalshi: o resultado só é definido depois que o mercado encerra (ativo → encerrado → determinado → liquidado).
  // A cascata de um evento exclusivo (cascade = false) encerra os outros resultados junto.
  if (cascade && m.status === 'open' && new Date(m.close_at) > new Date())
    throw new TradeError('Encerre o mercado antes de liquidar: o resultado só é definido depois do encerramento.');
  if (cascade && m.kind !== 'scalar' && outcome === 'YES') {
    const dup = await client.query(
      `SELECT 1 FROM markets mk JOIN events e ON e.id=mk.event_id
       WHERE mk.event_id=$1 AND mk.id<>$2 AND e.mutually_exclusive AND mk.status='settled' AND mk.outcome='YES'`, [m.event_id, marketId]);
    if (dup.rowCount) throw new TradeError('Evento exclusivo: outro resultado já foi liquidado como SIM.');
  }
  let yesPay;
  if (m.kind === 'scalar') {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) throw new TradeError('Informe o valor apurado.');
    value = Number(value);
    yesPay = Math.max(floorOf(m), scalarYesPayout(m, value));
    outcome = yesPay >= 50 ? 'YES' : 'NO';
  } else {
    if (outcome !== 'YES' && outcome !== 'NO') throw new TradeError('Resultado deve ser SIM ou NÃO.');
    yesPay = outcome === 'YES' ? 100 : 0; value = null;
  }
  await cancelAllOrders(client, marketId, 'market_closed');
  const { rows } = await client.query('SELECT * FROM positions WHERE market_id=$1 AND (yes_qty>0 OR no_qty>0)', [marketId]);
  let paid = 0, winners = 0;
  const desc = m.kind === 'scalar' ? `com valor ${value}${m.unit} (Sim paga ${yesPay}¢, Não paga ${100 - yesPay}¢)` : `como ${outcome === 'YES' ? 'SIM' : 'NÃO'}`;
  for (const p of rows) {
    const fl = floorOf(m);
    const payout = costDown(p.yes_qty, yesPay - fl) + costDown(p.no_qty, 100 - yesPay);
    if (payout > 0) { await moveBalance(client, p.user_id, payout); winners++; paid += payout; }
    const realized = Number(p.realized) + payout - Number(p.yes_cost) - Number(p.no_cost);
    await client.query(
      `UPDATE positions SET yes_qty=0, no_qty=0, yes_cost=0, no_cost=0, realized=$3 WHERE user_id=$1 AND market_id=$2`,
      [p.user_id, marketId, realized]);
    await client.query(`INSERT INTO settlements (user_id, market_id, outcome, yes_qty, no_qty, payout) VALUES ($1,$2,$3,$4,$5,$6)`,
      [p.user_id, marketId, outcome, p.yes_qty, p.no_qty, payout]);
    await notify(client, p.user_id, `"${m.title}" foi liquidado ${desc}. Você recebeu ${(payout / 100).toFixed(2)} Fichas.`, `#/mercado/${marketId}`);
  }
  await client.query(`UPDATE disputes SET status='rejected', resolved_at=NOW() WHERE market_id=$1 AND status='open'`, [marketId]);
  await client.query(`UPDATE markets SET status='settled', outcome=$2, under_review=FALSE, settled_at=NOW(), last_price=$3,
    yes_payout=$3, settle_value=$4 WHERE id=$1`, [marketId, outcome, yesPay, value]);
  await client.query('INSERT INTO price_history (market_id, price) VALUES ($1,$2)', [marketId, yesPay]);

  let cascaded = 0;
  if (cascade && m.kind !== 'scalar' && outcome === 'YES') {
    const ev = (await client.query('SELECT e.* FROM events e WHERE e.id=$1', [m.event_id])).rows[0];
    if (ev.mutually_exclusive) {
      const others = (await client.query(`SELECT id FROM markets WHERE event_id=$1 AND id<>$2 AND status NOT IN ('settled','voided')`, [m.event_id, marketId])).rows;
      for (const o of others) { await settleMarket(client, o.id, 'NO', false); cascaded++; }
    }
  }
  const combos = await settleCombos(client, marketId);
  return { winners, paid, cascaded, yesPay, combos };
}

// Combos: quando uma perna é liquidada, verifica os combos que a contêm.
// Paga 100¢ por contrato se TODAS as pernas acertarem; perde tudo se QUALQUER perna errar.
async function settleCombos(client, marketId) {
  const { rows } = await client.query(`SELECT * FROM combos WHERE status='open' AND legs @> $1::jsonb`, [JSON.stringify([{ market_id: marketId }])]);
  let n = 0;
  for (const c of rows) {
    const ids = c.legs.map(l => l.market_id);
    const ms = (await client.query('SELECT id, status, outcome FROM markets WHERE id = ANY($1)', [ids])).rows;
    const byId = new Map(ms.map(x => [x.id, x]));
    const lost = c.legs.some(l => { const x = byId.get(l.market_id); return x?.status === 'settled' && x.outcome !== l.side; });
    const won = !lost && c.legs.every(l => { const x = byId.get(l.market_id); return x?.status === 'settled' && x.outcome === l.side; });
    if (!lost && !won) continue;
    const pool = costDown(c.qty, 100);
    if (won) await moveBalance(client, c.user_id, pool); else await moveBalance(client, c.maker_id, pool);
    await client.query(`UPDATE combos SET status=$2, payout=$3, closed_at=NOW() WHERE id=$1`, [c.id, won ? 'won' : 'lost', won ? pool : 0]);
    await notify(client, c.user_id, won ? `Seu combo #${c.id} acertou todas as pernas! Você recebeu ${(pool / 100).toFixed(2)} Fichas.`
      : `Seu combo #${c.id} não acertou todas as pernas.`, '#/carteira');
    await notify(client, c.maker_id, won ? `O combo #${c.id}, em que você ficou com o Não, acertou todas as pernas.`
      : `O combo #${c.id}, em que você ficou com o Não, errou uma perna. Você recebeu ${(pool / 100).toFixed(2)} Fichas.`, '#/carteira');
    n++;
  }
  return n;
}

// Livro agregado por preço
async function orderBook(db, marketId) {
  const { rows } = await db.query(
    `SELECT side, price, SUM(remaining)::float8 AS qty, COUNT(*)::int AS n FROM orders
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
  const st = U.structureOf(m);
  qty = q2(Math.max(0, Math.min(1000000, Number(qty) || 0)));
  if (m.fractional === false) qty = Math.floor(qty);
  price = type === 'market' ? U.maxPrice(st) : p1(Math.max(U.minPrice(st), Math.min(U.maxPrice(st), Number(price) || 0)));
  const makers = (await db.query(
    `SELECT price, remaining FROM orders WHERE market_id=$1 AND side=$2 AND status='open' AND price >= $3 AND user_id<>$4
     ORDER BY price DESC, id ASC`, [marketId, side === 'YES' ? 'NO' : 'YES', comp(price), userId || 0])).rows;
  const fl = side === 'YES' ? floorOf(m) : 0;
  let left = qty, cost = 0, fees = 0, filled = 0;
  for (const mk of makers) {
    if (left <= 0) break;
    const q = Math.min(left, mk.remaining), tp = comp(mk.price);
    cost += costUp(q, p1(tp - fl)); fees += feeExact(m.taker_fee_rate, q, tp); filled = q2(filled + q); left = q2(left - q);
  }
  fees = Math.ceil(fees - 1e-9);
  const resting = type === 'limit' ? left : 0;
  const restingCollateral = costUp(resting, p1(price - fl)) + makerFeeReserve(m.maker_fee_rate, resting, price);
  return { filled, avgPrice: filled ? cost / filled : 0, cost, fees, resting, restingCollateral,
    total: cost + fees + restingCollateral, payoutIfWin: costDown(q2(filled + resting), p1(100 - fl)) };
}

// ---------- Taxas por série, ajuste por evento e mudanças agendadas (como a Kalshi) ----------
// Kalshi: cada série tem fee_type + fee_multiplier; o evento pode sobrepor um ou os dois (null = usa o da série);
// mudanças de taxa são registradas com data marcada (scheduled_ts) e passam a valer sozinhas.
// Fórmula: taker 0,07 × M × C × P × (1−P); maker 0,0175 × M × C × P × (1−P) só no tipo quadratic_with_maker_fees.
const FEE_TYPES = ['quadratic', 'quadratic_with_maker_fees'];
const FEE_TYPE_LABEL = { quadratic: 'Só taker paga', quadratic_with_maker_fees: 'Taker e maker pagam' };
const MAX_MULT = 3;
function feeRates(type, mult) {
  const m = Number(mult);
  return { taker: Math.round(0.07 * m * 1e6) / 1e6, maker: type === 'quadratic_with_maker_fees' ? Math.round(0.0175 * m * 1e6) / 1e6 : 0 };
}
function checkFee(type, mult, allowNull = false) {
  if (type === null && allowNull) { /* ok */ } else if (!FEE_TYPES.includes(type)) throw new TradeError('Tipo de taxa inválido.');
  if (mult === null && allowNull) return;
  const m = Number(mult);
  if (!Number.isFinite(m) || m < 0 || m > MAX_MULT) throw new TradeError(`Multiplicador de 0 a ${MAX_MULT}.`);
}
// Taxa que vale para o evento: ajuste do evento > série. Sem série e sem ajuste: null (o mercado mantém a taxa própria).
async function eventFee(client, eventId) {
  const ev = (await client.query(
    `SELECT e.fee_type_override, e.fee_multiplier_override, s.id AS sid, s.ticker, s.fee_type, s.fee_multiplier
     FROM events e LEFT JOIN series s ON s.id=e.series_id WHERE e.id=$1`, [eventId])).rows[0];
  if (!ev) return null;
  if (!ev.sid && ev.fee_type_override === null && ev.fee_multiplier_override === null) return null;
  const type = ev.fee_type_override ?? ev.fee_type ?? 'quadratic';
  const mult = ev.fee_multiplier_override ?? ev.fee_multiplier ?? 1;
  const source = ev.fee_type_override !== null || ev.fee_multiplier_override !== null ? 'event' : 'series';
  return { type, mult: Number(mult), source, series: ev.ticker || null, ...feeRates(type, mult) };
}
// Aplica a taxa efetiva aos mercados do evento que ainda negociam.
// Se a taxa de maker subir, as ordens paradas no livro precisam de mais garantia para a taxa:
// tira do saldo; sem saldo, a ordem é cancelada (motivo fee_change) e a garantia volta.
async function refreshEventFees(client, eventId) {
  const f = await eventFee(client, eventId);
  if (!f) return { changed: 0, cancelled: 0 };
  const mkts = (await client.query(`SELECT * FROM markets WHERE event_id=$1 AND status IN ('open','closed') FOR UPDATE`, [eventId])).rows;
  let changed = 0, cancelled = 0;
  for (const m of mkts) {
    if (Number(m.taker_fee_rate) === f.taker && Number(m.maker_fee_rate) === f.maker) continue;
    changed++;
    await client.query('UPDATE markets SET taker_fee_rate=$2, maker_fee_rate=$3 WHERE id=$1', [m.id, f.taker, f.maker]);
    if (f.maker > Number(m.maker_fee_rate)) {
      const open = (await client.query(`SELECT * FROM orders WHERE market_id=$1 AND status='open' ORDER BY id FOR UPDATE`, [m.id])).rows;
      for (const o of open) {
        const extra = makerFeeReserve(f.maker, o.remaining, o.price) - makerFeeReserve(Number(m.maker_fee_rate), o.remaining, o.price);
        if (extra <= 0) continue;
        if (await moveBalance(client, o.user_id, -extra)) {
          await client.query('UPDATE orders SET reserved=reserved+$2 WHERE id=$1', [o.id, extra]);
        } else {
          await cancelOrderRow(client, o, 'fee_change');
          await notify(client, o.user_id, `Sua ordem no mercado "${m.title}" foi cancelada: a taxa de maker subiu e o saldo não cobria a nova garantia.`, `#/mercado/${m.id}`);
          cancelled++;
        }
      }
    }
  }
  return { changed, cancelled };
}
// Aplica uma mudança de taxa (agendada ou imediata). Na série: muda a série e todos os seus eventos.
// No evento: grava o ajuste (null nos dois = volta para a taxa da série).
async function applyFeeChange(client, changeId) {
  const c = (await client.query('SELECT * FROM fee_changes WHERE id=$1 FOR UPDATE', [changeId])).rows[0];
  if (!c || c.applied_at || c.cancelled) return null;
  let events = [];
  if (c.series_id) {
    await client.query('UPDATE series SET fee_type=$2, fee_multiplier=$3 WHERE id=$1', [c.series_id, c.fee_type, c.fee_multiplier]);
    events = (await client.query('SELECT id FROM events WHERE series_id=$1', [c.series_id])).rows.map(r => r.id);
  } else {
    await client.query('UPDATE events SET fee_type_override=$2, fee_multiplier_override=$3 WHERE id=$1', [c.event_id, c.fee_type, c.fee_multiplier]);
    events = [c.event_id];
  }
  await client.query('UPDATE fee_changes SET applied_at=NOW() WHERE id=$1', [c.id]);
  let changed = 0, cancelled = 0;
  for (const id of events) { const r = await refreshEventFees(client, id); changed += r.changed; cancelled += r.cancelled; }
  return { id: c.id, markets: changed, cancelled };
}
async function applyDueFeeChanges(client) {
  const due = (await client.query(
    `SELECT id FROM fee_changes WHERE applied_at IS NULL AND cancelled=FALSE AND scheduled_at <= NOW() ORDER BY scheduled_at, id`)).rows;
  const out = [];
  for (const d of due) { const r = await applyFeeChange(client, d.id); if (r) out.push(r); }
  return out;
}

module.exports = { setFeeDiscounts, cancelOrderRow, FEE_TYPES, FEE_TYPE_LABEL, MAX_MULT, feeRates, checkFee, eventFee, refreshEventFees, applyFeeChange, applyDueFeeChanges, raiseFloor, floorOf, determineMarket, finalizeMarket, disputeMarket, amendMarket, rejectDisputes, finalizeDue, voidMarket, orderGroupAction, orderGroupView, exchangeStatus, checkExchange, setExchangePause, makerFeeReserve, settleCombos, moveBalance, notify, scalarYesPayout, amendOrder, expireOrders, feeExact, placeOrder, cancelOrder, cancelAllOrders, closeMarket, settleMarket, orderBook, quote, fee, TradeError, lock };
