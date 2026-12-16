// v4.5: prêmios da Kalshi trazidos para o Palpita, sem a plataforma perder dinheiro.
//
// 1) Prêmio por ordens no livro (Liquidity Incentive Program da Kalshi): a cada rodada do agendador o livro é
//    "fotografado". Cada ordem parada ganha pontos = contratos × peso, e o peso vai de 1 (no melhor preço do seu lado)
//    a 0 (na distância máxima configurada). Só contam mercados com ofertas dos dois lados (como na Kalshi).
//    Formadores designados e o robô ficam de fora (na Kalshi, quem tem contrato de formador também fica).
// 2) Formadores designados: cada foto registra se o formador cumpriu (compra e venda com spread máximo e
//    quantidade mínima) em cada mercado. O desconto de taxa deles é aplicado no motor (engine.setFeeDiscounts).
// 3) Indicação: quem convidou ganha uma parte das taxas pagas pelo convidado nos primeiros N dias.
//
// Pagamento: uma vez por dia (fuso de São Paulo), sobre o dia anterior. TUDO sai da receita de taxas:
//   prêmio por liquidez ≤ parte configurada da receita DAQUELE dia, e o total já pago em prêmios (todos os dias,
//   liquidez + indicação) nunca passa do teto (% da receita total de taxas). Assim a Palpita nunca paga do bolso.
const settings = require('./settings');
const P = k => settings.get(k);
const TZ = 'America/Sao_Paulo';
const spDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d); // AAAA-MM-DD
const addDays = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// Receita de taxas pagas por pessoas (não pelo robô) em mercados não anulados; combos não desfeitos.
// day = 'AAAA-MM-DD' (um dia em SP) ou null (todo o período).
async function feeRevenue(db, botId, day = null) {
  const dayT = day ? `AND (t.created_at AT TIME ZONE '${TZ}')::date = $2::date` : '';
  const dayC = day ? `AND (c.created_at AT TIME ZONE '${TZ}')::date = $2::date` : '';
  const args = day ? [botId, day] : [botId];
  const t = (await db.query(`SELECT COALESCE(SUM(CASE WHEN t.taker_user<>$1 THEN t.taker_fee ELSE 0 END + CASE WHEN t.maker_user<>$1 THEN t.maker_fee ELSE 0 END),0)::bigint AS v
    FROM trades t JOIN markets m ON m.id=t.market_id WHERE m.status<>'voided' ${dayT}`, args)).rows[0].v;
  const c = (await db.query(`SELECT COALESCE(SUM(c.fee),0)::bigint AS v FROM combos c WHERE c.status<>'voided' AND COALESCE(c.fee_payer, c.user_id)<>$1 ${dayC}`, args)).rows[0].v;
  return { trades: Number(t), combos: Number(c), total: Number(t) + Number(c) };
}
async function totalPaid(db) {
  return Number((await db.query('SELECT COALESCE(SUM(amount),0)::bigint AS v FROM incentive_payouts')).rows[0].v);
}

// ---------- foto do livro ----------
async function snapshot(db, botId) {
  const lipOn = !!P('lip_enabled');
  const makers = (await db.query('SELECT * FROM market_makers WHERE active=TRUE')).rows;
  if (!lipOn && !makers.length) return { lip: 0, makers: 0 };
  const day = spDay();
  const rows = (await db.query(
    `SELECT o.user_id, o.market_id, o.side, o.price::float8 AS price, o.remaining::float8 AS qty
     FROM orders o JOIN markets m ON m.id=o.market_id
     WHERE o.status='open' AND m.status='open' AND m.paused=FALSE AND m.under_review=FALSE AND m.close_at > NOW()`)).rows;
  const byMarket = new Map();
  for (const r of rows) { if (!byMarket.has(r.market_id)) byMarket.set(r.market_id, []); byMarket.get(r.market_id).push(r); }
  const makerSet = new Set(makers.map(m => m.user_id));
  const D = Number(P('lip_max_distance'));
  const scores = new Map();
  const mmOk = new Map(makers.map(m => [m.user_id, 0]));
  for (const orders of byMarket.values()) {
    const best = { YES: -1, NO: -1 };
    for (const o of orders) if (o.price > best[o.side]) best[o.side] = o.price;
    const twoSided = best.YES >= 0 && best.NO >= 0;
    if (lipOn && twoSided) {
      for (const o of orders) {
        if (o.user_id === botId || makerSet.has(o.user_id)) continue;
        const w = Math.max(0, (D - (best[o.side] - o.price)) / D);
        if (w > 0) scores.set(o.user_id, (scores.get(o.user_id) || 0) + o.qty * w);
      }
    }
    // Formador designado: compra (Sim) e venda (= compra de Não) no mesmo mercado, dentro do spread, com quantidade mínima
    for (const mm of makers) {
      const mine = orders.filter(o => o.user_id === mm.user_id);
      if (!mine.length) continue;
      const side = s => { const os = mine.filter(o => o.side === s); if (!os.length) return null;
        const p = Math.max(...os.map(o => o.price)); return { p, qty: os.filter(o => o.price === p).reduce((a, o) => a + o.qty, 0) }; };
      const y = side('YES'), n = side('NO');
      if (y && n && (100 - n.p) - y.p <= Number(mm.max_spread) + 1e-9 && y.qty >= Number(mm.min_qty) && n.qty >= Number(mm.min_qty))
        mmOk.set(mm.user_id, mmOk.get(mm.user_id) + 1);
    }
  }
  if (lipOn) {
    await db.query(`INSERT INTO lip_days (day, snapshots) VALUES ($1, 1) ON CONFLICT (day) DO UPDATE SET snapshots = lip_days.snapshots + 1`, [day]);
    for (const [uid, sc] of scores)
      await db.query(`INSERT INTO lip_scores (day, user_id, score) VALUES ($1,$2,$3) ON CONFLICT (day, user_id) DO UPDATE SET score = lip_scores.score + $3`, [day, uid, sc]);
  }
  for (const [uid, n] of mmOk)
    await db.query(`INSERT INTO mm_compliance (day, user_id, snapshots, quoted, market_quotes) VALUES ($1,$2,1,$3,$4)
      ON CONFLICT (day, user_id) DO UPDATE SET snapshots = mm_compliance.snapshots + 1, quoted = mm_compliance.quoted + $3, market_quotes = mm_compliance.market_quotes + $4`,
      [day, uid, n > 0 ? 1 : 0, n]);
  return { lip: scores.size, makers: makers.length };
}

// ---------- pagamento de um dia ----------
async function payDay(client, botId, day, notify) {
  const done = (await client.query(`SELECT 1 FROM lip_days WHERE day=$1 AND paid=TRUE`, [day])).rowCount;
  if (done) return { day, already: true, liquidity: 0, referral: 0 };
  const revenueAll = (await feeRevenue(client, botId)).total;
  let capLeft = Math.floor(P('incentive_cap_pct') * revenueAll) - await totalPaid(client);
  const dayRev = (await feeRevenue(client, botId, day)).total;
  const out = { day, revenue_day: dayRev, liquidity: 0, referral: 0, people: 0 };

  // 1) prêmio por ordens no livro
  if (P('lip_enabled') && capLeft > 0) {
    const pot = Math.min(Math.floor(P('lip_share_pct') * dayRev), capLeft);
    const sc = (await client.query('SELECT user_id, score FROM lip_scores WHERE day=$1 AND score>0', [day])).rows;
    const total = sc.reduce((a, r) => a + Number(r.score), 0);
    if (pot > 0 && total > 0) {
      for (const r of sc) {
        const amt = Math.floor(pot * Number(r.score) / total);
        if (amt < 1) continue;
        await client.query('UPDATE users SET balance=balance+$2 WHERE id=$1', [r.user_id, amt]);
        await client.query(`INSERT INTO incentive_payouts (day, kind, user_id, amount, detail) VALUES ($1,'liquidity',$2,$3,$4)`,
          [day, r.user_id, amt, `${(100 * Number(r.score) / total).toFixed(1)}% dos pontos do dia`]);
        await notify(client, r.user_id, `Prêmio por ordens no livro de ${day.split('-').reverse().join('/')}: você recebeu ${(amt / 100).toFixed(2)} Fichas.`, '#/premios');
        out.liquidity += amt; out.people++;
      }
      capLeft -= out.liquidity;
    }
  }
  // 2) indicação
  if (P('referral_enabled') && capLeft > 0) {
    const share = P('referral_share_pct');
    const refs = (await client.query(
      `SELECT u.id, u.referred_by FROM users u WHERE u.referred_by IS NOT NULL AND u.is_bot=FALSE
       AND (u.created_at AT TIME ZONE '${TZ}')::date + $2::int > $1::date AND (u.created_at AT TIME ZONE '${TZ}')::date <= $1::date`,
      [day, Math.round(P('referral_days'))])).rows;
    const due = new Map();
    for (const r of refs) {
      const fees = Number((await client.query(
        `SELECT COALESCE(SUM(CASE WHEN t.taker_user=$1 THEN t.taker_fee ELSE 0 END + CASE WHEN t.maker_user=$1 THEN t.maker_fee ELSE 0 END),0)::bigint AS v
         FROM trades t JOIN markets m ON m.id=t.market_id
         WHERE m.status<>'voided' AND (t.taker_user=$1 OR t.maker_user=$1) AND (t.created_at AT TIME ZONE '${TZ}')::date=$2::date`, [r.id, day])).rows[0].v)
        + Number((await client.query(`SELECT COALESCE(SUM(fee),0)::bigint AS v FROM combos WHERE status<>'voided' AND COALESCE(fee_payer,user_id)=$1
            AND (created_at AT TIME ZONE '${TZ}')::date=$2::date`, [r.id, day])).rows[0].v);
      const amt = Math.floor(share * fees);
      if (amt > 0) due.set(r.referred_by, (due.get(r.referred_by) || 0) + amt);
    }
    const want = [...due.values()].reduce((a, b) => a + b, 0);
    const scale = want > capLeft ? capLeft / want : 1;
    for (const [uid, a] of due) {
      const amt = Math.floor(a * scale);
      if (amt < 1) continue;
      await client.query('UPDATE users SET balance=balance+$2 WHERE id=$1', [uid, amt]);
      await client.query(`INSERT INTO incentive_payouts (day, kind, user_id, amount, detail) VALUES ($1,'referral',$2,$3,$4)`,
        [day, uid, amt, scale < 1 ? 'reduzido pelo teto de prêmios' : '']);
      await notify(client, uid, `Indicação de ${day.split('-').reverse().join('/')}: você recebeu ${(amt / 100).toFixed(2)} Fichas pelas taxas de quem você convidou.`, '#/premios');
      out.referral += amt;
    }
  }
  await client.query(`INSERT INTO lip_days (day, paid) VALUES ($1, TRUE) ON CONFLICT (day) DO UPDATE SET paid=TRUE`, [day]);
  return out;
}

module.exports = { spDay, addDays, feeRevenue, totalPaid, snapshot, payDay };
