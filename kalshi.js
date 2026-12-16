// v4.5: API no formato da Kalshi (Trade API v2) e WebSocket ao vivo, para robôs feitos para a Kalshi funcionarem
// no Palpita trocando só o endereço base (https://palpita.predibeacon.com/trade-api/v2).
//
// Autenticação igual à Kalshi: KALSHI-ACCESS-KEY (id da chave), KALSHI-ACCESS-TIMESTAMP (ms) e KALSHI-ACCESS-SIGNATURE
// = base64 da assinatura de `timestamp + MÉTODO + caminho sem query`, com RSA-PSS/SHA-256 (salt = tamanho do digest)
// ou Ed25519. A chave pública fica no Palpita; a privada é mostrada uma única vez quando a pessoa cria a chave.
// Também aceita a chave simples do Palpita (Authorization: Bearer ...).
//
// Valores: 1 Ficha = "1 dólar" da Kalshi; centavos de Ficha = centavos. Campos *_dollars e *_fp vêm como texto,
// como na Kalshi. Tickers: mercado PAL-M<id>, evento PAL-E<id>, série = código da série.
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const usd = cents => (Number(cents || 0) / 100).toFixed(4);
const fp = q => Number(q || 0).toFixed(2);
const mTicker = id => `PAL-M${id}`;
const eTicker = id => `PAL-E${id}`;
const parseM = t => { const m = /^PAL-M(\d+)$/i.exec(String(t || '')) || /^(\d+)$/.exec(String(t || '')); return m ? Number(m[1]) : null; };
const parseE = t => { const m = /^PAL-E(\d+)$/i.exec(String(t || '')) || /^(\d+)$/.exec(String(t || '')); return m ? Number(m[1]) : null; };
const dollarsToCents = d => Math.round(Number(String(d).trim()) * 1000) / 10; // "0.5600" → 56 (passo de 0,1¢)
const STATUS = { open: 'active', closed: 'closed', determined: 'determined', disputed: 'determined', amended: 'determined', settled: 'finalized', voided: 'finalized' };
const lim = v => Math.max(1, Math.min(1000, Math.floor(Number(v)) || 100));
const kErr = (res, status, code, message) => res.status(status).json({ code, message, error: { code, message } });

function verifySignature(pub, kind, msg, sigB64) {
  try {
    const sig = Buffer.from(String(sigB64), 'base64');
    if (kind === 'ed25519') return crypto.verify(null, Buffer.from(msg), pub, sig);
    return crypto.verify('sha256', Buffer.from(msg), { key: pub, padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }, sig);
  } catch { return false; }
}

function mount(app, d) {
  const { pool, engine, placeFromBody, booksFor, marketView, broadcastHooks, currentUser, PUBLIC_SITE, HttpError } = d;

  // Quem está chamando (assinatura da Kalshi ou chave do Palpita)
  async function kalshiUser(headers, method, path) {
    const keyId = headers['kalshi-access-key'];
    if (keyId) {
      const ts = Number(headers['kalshi-access-timestamp']), sig = headers['kalshi-access-signature'];
      if (!ts || !sig || Math.abs(Date.now() - ts) > 5 * 60 * 1000) return null;
      if (!/^[0-9a-f-]{36}$/i.test(keyId)) return null;
      const k = (await pool.query('SELECT * FROM kalshi_keys WHERE id=$1', [keyId])).rows[0];
      if (!k || !verifySignature(k.public_key, k.kind, `${ts}${method}${path.split('?')[0]}`, sig)) return null;
      await pool.query('UPDATE kalshi_keys SET last_used_at=NOW() WHERE id=$1', [keyId]);
      const u = (await pool.query('SELECT id, name, email, balance, is_admin, is_bot, email_verified FROM users WHERE id=$1', [k.user_id])).rows[0];
      return u && !u.is_bot ? u : null;
    }
    return null;
  }
  const r = require('express').Router();
  r.use(async (req, res, next) => {
    try {
      req.kuser = await kalshiUser(req.headers, req.method, req.baseUrl + req.path) || await currentUser(req);
      if (!req.kuser && !PUBLIC_SITE) return kErr(res, 401, 'unauthorized', 'Site fechado para convidados: envie a assinatura da sua chave de API.');
      next();
    } catch (e) { next(e); }
  });
  const needUser = (req, res) => { if (!req.kuser) { kErr(res, 401, 'unauthorized', 'Assinatura inválida ou ausente.'); return false; }
    if (req.kuser.email_verified === false) { kErr(res, 403, 'email_not_verified', 'Confirme seu e-mail antes de negociar.'); return false; } return true; };
  const wrapK = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (e) { const st = e.status || 500; kErr(res, st, st === 500 ? 'internal_error' : 'bad_request', st === 500 ? 'Erro interno.' : e.message); if (st === 500) console.error(e); }
  };

  const marketOut = (m, book, e) => {
    const v = marketView(m, book);
    const yesBid = v.bid, yesAsk = v.ask;
    return { ticker: mTicker(m.id), event_ticker: eTicker(m.event_id), title: m.title, subtitle: e ? e.title : '', status: STATUS[v.status] || v.status,
      market_type: v.kind === 'scalar' ? 'scalar' : 'binary', open_time: m.created_at, close_time: m.close_at,
      yes_bid_dollars: yesBid != null ? usd(yesBid) : null, yes_ask_dollars: yesAsk != null ? usd(yesAsk) : null,
      no_bid_dollars: yesAsk != null ? usd(100 - yesAsk) : null, no_ask_dollars: yesBid != null ? usd(100 - yesBid) : null,
      last_price_dollars: usd(m.last_price), volume_fp: fp(m.volume), result: m.outcome ? String(m.outcome).toLowerCase() : '',
      rules_primary: m.rules, settlement_source: m.source, fractional_trading_enabled: v.fractional, price_level_structure: v.price_structure,
      can_close_early: true, paused: !!m.paused };
  };
  async function loadMarkets(where = '', args = []) {
    const ms = (await pool.query(`SELECT m.*, e.title AS e_title FROM markets m JOIN events e ON e.id=m.event_id ${where} ORDER BY m.id`, args)).rows;
    const books = await booksFor(ms.map(m => m.id));
    return ms.map(m => marketOut(m, books.get(m.id), { title: m.e_title }));
  }

  r.get('/exchange/status', wrapK(async (req, res) => res.json(await engine.exchangeStatus(pool))));
  r.get('/markets', wrapK(async (req, res) => {
    const conds = [], args = [];
    if (req.query.event_ticker) { args.push(parseE(req.query.event_ticker)); conds.push(`m.event_id=$${args.length}`); }
    if (req.query.tickers) { args.push(String(req.query.tickers).split(',').map(parseM).filter(Boolean)); conds.push(`m.id = ANY($${args.length})`); }
    let list = await loadMarkets(conds.length ? 'WHERE ' + conds.join(' AND ') : '', args);
    const st = req.query.status;
    if (st) list = list.filter(m => (st === 'open' ? m.status === 'active' : st === 'settled' ? m.status === 'finalized' : m.status === st));
    const limit = lim(req.query.limit);
    res.json({ markets: list.slice(0, limit), cursor: '' });
  }));
  r.get('/markets/trades', wrapK(async (req, res) => {
    const args = [], conds = [];
    if (req.query.ticker) { args.push(parseM(req.query.ticker)); conds.push(`t.market_id=$${args.length}`); }
    args.push(lim(req.query.limit));
    const rows = (await pool.query(`SELECT * FROM trades t ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''} ORDER BY t.id DESC LIMIT $${args.length}`, args)).rows;
    res.json({ trades: rows.map(tradeOut), cursor: '' });
  }));
  r.get('/markets/:ticker', wrapK(async (req, res) => {
    const id = parseM(req.params.ticker);
    const list = id ? await loadMarkets('WHERE m.id=$1', [id]) : [];
    if (!list.length) return kErr(res, 404, 'not_found', 'Mercado não encontrado.');
    res.json({ market: list[0] });
  }));
  async function orderbookFp(id, depth = 0) {
    const b = (await booksFor([id])).get(id) || { yes: [], no: [] };
    const side = arr => { const s = [...arr].sort((a, c) => Number(a.price) - Number(c.price)); const cut = depth > 0 ? s.slice(-depth) : s;
      return cut.map(l => [usd(l.price), fp(l.qty)]); };
    return { yes_dollars: side(b.yes), no_dollars: side(b.no) };
  }
  r.get('/markets/:ticker/orderbook', wrapK(async (req, res) => {
    const id = parseM(req.params.ticker);
    res.json({ orderbook_fp: id ? await orderbookFp(id, Number(req.query.depth) || 0) : { yes_dollars: [], no_dollars: [] } });
  }));
  r.get('/events', wrapK(async (req, res) => {
    const evs = (await pool.query('SELECT * FROM events ORDER BY id')).rows;
    const out = [];
    for (const e of evs) out.push({ event_ticker: eTicker(e.id), title: e.title, category: e.category, mutually_exclusive: e.mutually_exclusive,
      series_ticker: e.series_id ? (await pool.query('SELECT ticker FROM series WHERE id=$1', [e.series_id])).rows[0]?.ticker : null,
      markets: req.query.with_nested_markets === 'true' ? await loadMarkets('WHERE m.event_id=$1', [e.id]) : undefined });
    res.json({ events: out, cursor: '' });
  }));
  r.get('/events/:event_ticker', wrapK(async (req, res) => {
    const id = parseE(req.params.event_ticker);
    const e = id ? (await pool.query('SELECT * FROM events WHERE id=$1', [id])).rows[0] : null;
    if (!e) return kErr(res, 404, 'not_found', 'Evento não encontrado.');
    res.json({ event: { event_ticker: eTicker(e.id), title: e.title, category: e.category, mutually_exclusive: e.mutually_exclusive },
      markets: await loadMarkets('WHERE m.event_id=$1', [id]) });
  }));
  r.get('/series/:ticker', wrapK(async (req, res) => {
    const s = (await pool.query('SELECT * FROM series WHERE ticker=$1', [String(req.params.ticker).toUpperCase()])).rows[0];
    if (!s) return kErr(res, 404, 'not_found', 'Série não encontrada.');
    res.json({ series: { ticker: s.ticker, title: s.title, category: s.category, fee_type: s.fee_type, fee_multiplier: Number(s.fee_multiplier) } });
  }));

  // ---------- carteira ----------
  r.get('/portfolio/balance', wrapK(async (req, res) => {
    if (!needUser(req, res)) return;
    const u = (await pool.query('SELECT balance FROM users WHERE id=$1', [req.kuser.id])).rows[0];
    const resv = (await pool.query(`SELECT COALESCE(SUM(reserved),0)::bigint AS r FROM orders WHERE user_id=$1 AND status='open'`, [req.kuser.id])).rows[0].r;
    res.json({ balance: Number(u.balance), balance_dollars: usd(u.balance), portfolio_value: Number(u.balance) + Number(resv), updated_ts: Math.floor(Date.now() / 1000) });
  }));
  r.get('/portfolio/positions', wrapK(async (req, res) => {
    if (!needUser(req, res)) return;
    const args = [req.kuser.id]; let cond = '';
    if (req.query.ticker) { args.push(parseM(req.query.ticker)); cond = `AND p.market_id=$${args.length}`; }
    const rows = (await pool.query(`SELECT p.*, m.event_id FROM positions p JOIN markets m ON m.id=p.market_id
      WHERE p.user_id=$1 ${cond} AND (p.yes_qty<>0 OR p.no_qty<>0 OR p.realized<>0) ORDER BY p.market_id`, args)).rows;
    res.json({ market_positions: rows.map(p => ({ ticker: mTicker(p.market_id), exchange_index: 0,
      position_fp: fp(Number(p.yes_qty) - Number(p.no_qty)), market_exposure_dollars: usd(Number(p.yes_cost) + Number(p.no_cost)),
      realized_pnl_dollars: usd(p.realized), fees_paid_dollars: usd(p.fees_paid), total_traded_dollars: usd(Number(p.yes_cost) + Number(p.no_cost)),
      last_updated_ts: new Date().toISOString(), netting_enabled: true })), event_positions: [], cursor: '' });
  }));
  const orderOut = o => {
    const yes = o.side === 'YES';
    const price = yes ? Number(o.price) : 100 - Number(o.price);
    const st = o.status === 'open' ? 'resting' : o.status === 'filled' ? 'executed' : 'canceled';
    return { order_id: String(o.id), client_order_id: o.client_order_id || '', ticker: mTicker(o.market_id), status: st,
      outcome_side: yes ? 'yes' : 'no', book_side: yes ? 'bid' : 'ask', side: yes ? 'yes' : 'no', action: 'buy',
      yes_price_dollars: usd(price), no_price_dollars: usd(100 - price), initial_count_fp: fp(o.qty),
      remaining_count_fp: fp(o.remaining), fill_count_fp: fp(Number(o.qty) - Number(o.remaining)),
      taker_fees_dollars: usd(o.fee_charged), created_time: o.created_at, expiration_time: o.expires_at, post_only: !!o.post_only,
      self_trade_prevention_type: o.stp || 'taker_at_cross', order_group_id: o.order_group_id ? String(o.order_group_id) : null };
  };
  r.get('/portfolio/orders', wrapK(async (req, res) => {
    if (!needUser(req, res)) return;
    const map = { resting: 'open', executed: 'filled', canceled: 'cancelled' };
    const args = [req.kuser.id]; const conds = [];
    if (req.query.status) { args.push(map[req.query.status] || req.query.status); conds.push(`status=$${args.length}`); }
    if (req.query.ticker) { args.push(parseM(req.query.ticker)); conds.push(`market_id=$${args.length}`); }
    const rows = (await pool.query(`SELECT * FROM orders WHERE user_id=$1 ${conds.map(c => 'AND ' + c).join(' ')} ORDER BY id DESC LIMIT ${lim(req.query.limit)}`, args)).rows;
    res.json({ orders: rows.map(orderOut), cursor: '' });
  }));
  r.get('/portfolio/orders/:id', wrapK(async (req, res) => {
    if (!needUser(req, res)) return;
    const o = (await pool.query('SELECT * FROM orders WHERE id=$1 AND user_id=$2', [Number(req.params.id) || 0, req.kuser.id])).rows[0];
    if (!o) return kErr(res, 404, 'not_found', 'Ordem não encontrada.');
    res.json({ order: orderOut(o) });
  }));
  // V2 (formato atual da Kalshi): side bid = comprar Sim; ask = vender Sim (= comprar Não a 1 − preço)
  const TIF = { fill_or_kill: 'fok', good_till_canceled: 'gtc', immediate_or_cancel: 'ioc' };
  async function place(req, res, b) {
    const id = parseM(b.ticker);
    if (!id) return kErr(res, 400, 'invalid_parameters', 'ticker inválido.');
    const r0 = await placeFromBody(req.kuser.id, { marketId: id, ...b, ticker: undefined });
    const o = (await pool.query('SELECT * FROM orders WHERE id=$1', [r0.orderId])).rows[0];
    res.status(201).json({ order_id: String(r0.orderId), client_order_id: r0.clientOrderId || b.client_order_id || '',
      fill_count: fp(r0.filled), remaining_count: fp(r0.resting), average_fill_price: r0.filled ? usd(b.side === 'NO' ? 100 - r0.avgPrice : r0.avgPrice) : null,
      average_fee_paid: r0.filled ? usd(r0.fees / r0.filled) : null, ts_ms: Date.now(), order: o ? orderOut(o) : undefined });
  }
  r.post('/portfolio/events/orders', wrapK(async (req, res) => {
    if (!needUser(req, res)) return;
    const b = req.body || {};
    if (!['bid', 'ask'].includes(b.side)) return kErr(res, 400, 'invalid_parameters', 'side deve ser bid ou ask.');
    if (!TIF[b.time_in_force]) return kErr(res, 400, 'invalid_parameters', 'time_in_force inválido.');
    const cents = dollarsToCents(b.price), count = Number(b.count);
    if (!(cents > 0 && cents < 100) || !(count > 0)) return kErr(res, 400, 'invalid_parameters', 'price ou count inválido.');
    await place(req, res, { ticker: b.ticker, side: b.side === 'bid' ? 'YES' : 'NO', action: 'BUY', type: 'limit',
      price: b.side === 'bid' ? cents : Math.round((100 - cents) * 10) / 10, qty: count, tif: TIF[b.time_in_force],
      expires_at: b.expiration_time ? new Date(Number(b.expiration_time) * 1000).toISOString() : null, post_only: !!b.post_only,
      reduce_only: !!b.reduce_only, client_order_id: b.client_order_id, stp: b.self_trade_prevention_type || 'taker_at_cross',
      cancel_on_pause: !!b.cancel_order_on_pause, order_group_id: b.order_group_id });
  }));
  // Formato antigo (v1): side yes/no, action buy/sell, count, type, yes_price/no_price em centavos ou *_dollars
  r.post('/portfolio/orders', wrapK(async (req, res) => {
    if (!needUser(req, res)) return;
    const b = req.body || {};
    const side = b.side === 'no' ? 'NO' : b.side === 'yes' ? 'YES' : null;
    if (!side || !['buy', 'sell'].includes(b.action)) return kErr(res, 400, 'invalid_parameters', 'side (yes/no) e action (buy/sell) são obrigatórios.');
    const yp = b.yes_price != null ? Number(b.yes_price) : b.yes_price_dollars != null ? dollarsToCents(b.yes_price_dollars) : null;
    const np = b.no_price != null ? Number(b.no_price) : b.no_price_dollars != null ? dollarsToCents(b.no_price_dollars) : null;
    const price = side === 'YES' ? (yp ?? (np != null ? 100 - np : null)) : (np ?? (yp != null ? 100 - yp : null));
    await place(req, res, { ticker: b.ticker, side, action: b.action === 'sell' ? 'SELL' : 'BUY', type: b.type === 'market' ? 'market' : 'limit',
      price, qty: Number(b.count ?? b.count_fp), tif: TIF[b.time_in_force] || 'gtc',
      expires_at: b.expiration_ts ? new Date(Number(b.expiration_ts) * 1000).toISOString() : null, post_only: !!b.post_only,
      reduce_only: !!b.reduce_only, client_order_id: b.client_order_id, stp: b.self_trade_prevention_type || 'taker_at_cross',
      cancel_on_pause: !!b.cancel_order_on_pause, max_cost: b.buy_max_cost, order_group_id: b.order_group_id });
  }));
  const cancel = wrapK(async (req, res) => {
    if (!needUser(req, res)) return;
    const o = (await pool.query('SELECT * FROM orders WHERE id=$1 AND user_id=$2', [Number(req.params.id) || 0, req.kuser.id])).rows[0];
    if (!o) return kErr(res, 404, 'not_found', 'Ordem não encontrada.');
    if (o.status !== 'open') return kErr(res, 400, 'order_not_resting', 'A ordem não está mais no livro.');
    await d.tx(client => engine.cancelOrder(client, o.id, req.kuser.id));
    d.broadcast({ type: 'market', id: o.market_id });
    const o2 = (await pool.query('SELECT * FROM orders WHERE id=$1', [o.id])).rows[0];
    res.json({ order: orderOut(o2), reduced_by_fp: fp(o.remaining) });
  });
  r.delete('/portfolio/events/orders/:id', cancel);
  r.delete('/portfolio/orders/:id', cancel);
  const tradeOut = t => ({ trade_id: String(t.id), ticker: mTicker(t.market_id), count_fp: fp(t.qty), yes_price_dollars: usd(t.yes_price),
    no_price_dollars: usd(100 - Number(t.yes_price)), taker_side: String(t.taker_side).toLowerCase(), taker_outcome_side: String(t.taker_side).toLowerCase(),
    taker_book_side: t.taker_side === 'YES' ? 'bid' : 'ask', created_time: t.created_at, ts_ms: new Date(t.created_at).getTime() });
  const fillOut = (t, uid) => {
    const taker = t.taker_user === uid;
    const mySide = taker ? t.taker_side : (t.taker_side === 'YES' ? 'NO' : 'YES');
    return { fill_id: String(t.id) + (taker ? 't' : 'm'), trade_id: String(t.id), order_id: String(taker ? t.taker_order : t.maker_order),
      ticker: mTicker(t.market_id), market_ticker: mTicker(t.market_id), outcome_side: mySide.toLowerCase(), book_side: mySide === 'YES' ? 'bid' : 'ask',
      side: mySide.toLowerCase(), action: 'buy', count_fp: fp(t.qty), yes_price_dollars: usd(t.yes_price), no_price_dollars: usd(100 - Number(t.yes_price)),
      is_taker: taker, fee_cost: usd(taker ? t.taker_fee : t.maker_fee), created_time: t.created_at, ts: Math.floor(new Date(t.created_at).getTime() / 1000), exchange_index: 0 };
  };
  r.get('/portfolio/fills', wrapK(async (req, res) => {
    if (!needUser(req, res)) return;
    const args = [req.kuser.id]; const conds = [];
    if (req.query.ticker) { args.push(parseM(req.query.ticker)); conds.push(`market_id=$${args.length}`); }
    if (req.query.order_id) { args.push(Number(req.query.order_id) || 0); conds.push(`(taker_order=$${args.length} OR maker_order=$${args.length})`); }
    const rows = (await pool.query(`SELECT * FROM trades WHERE (taker_user=$1 OR maker_user=$1) ${conds.map(c => 'AND ' + c).join(' ')} ORDER BY id DESC LIMIT ${lim(req.query.limit)}`, args)).rows;
    res.json({ fills: rows.map(t => fillOut(t, req.kuser.id)), cursor: '' });
  }));
  app.use('/trade-api/v2', require('express').json(), r);

  // ---------- chaves no formato da Kalshi (a pessoa gerencia na tela "API") ----------
  app.get('/api/kalshi-keys', d.auth, d.wrap(async (req, res) => {
    res.json((await pool.query('SELECT id, name, kind, created_at, last_used_at FROM kalshi_keys WHERE user_id=$1 ORDER BY created_at DESC', [req.user.id])).rows);
  }));
  app.post('/api/kalshi-keys', d.auth, d.wrap(async (req, res) => {
    const n = (await pool.query('SELECT COUNT(*)::int AS n FROM kalshi_keys WHERE user_id=$1', [req.user.id])).rows[0].n;
    if (n >= 5) throw new HttpError(400, 'No máximo 5 chaves.');
    const kind = req.body.kind === 'ed25519' ? 'ed25519' : 'rsa';
    const { publicKey, privateKey } = kind === 'ed25519'
      ? crypto.generateKeyPairSync('ed25519')
      : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const id = crypto.randomUUID();
    await pool.query('INSERT INTO kalshi_keys (id, user_id, public_key, kind, name) VALUES ($1,$2,$3,$4,$5)',
      [id, req.user.id, publicKey.export({ type: 'spki', format: 'pem' }), kind, String(req.body.name || '').slice(0, 60)]);
    // A chave privada é mostrada só agora (como na Kalshi); o Palpita guarda apenas a pública.
    res.status(201).json({ id, kind, private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  }));
  app.delete('/api/kalshi-keys/:id', d.auth, d.wrap(async (req, res) => {
    await pool.query('DELETE FROM kalshi_keys WHERE id=$1 AND user_id=$2', [String(req.params.id), req.user.id]);
    res.json({ ok: true });
  }));

  // ---------- WebSocket /trade-api/ws/v2 ----------
  let lastTradeId = 0;
  pool.query('SELECT COALESCE(MAX(id),0) AS m FROM trades').then(r1 => { lastTradeId = Number(r1.rows[0].m); }).catch(() => {});
  const clients = new Set();
  function attach(server) {
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', async (req, socket, head) => {
      if (!req.url.startsWith('/trade-api/ws/v2')) return socket.destroy();
      let user = null;
      try { user = await kalshiUser(req.headers, 'GET', '/trade-api/ws/v2'); } catch { user = null; }
      if (!user && !PUBLIC_SITE) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
      wss.handleUpgrade(req, socket, head, ws => {
        const c = { ws, user, subs: new Map(), nextSid: 1, books: new Map(), seq: new Map() };
        clients.add(c);
        ws.on('close', () => clients.delete(c));
        ws.on('message', raw => onMessage(c, raw).catch(() => {}));
      });
    });
    return wss;
  }
  const send = (c, obj) => { try { c.ws.send(JSON.stringify(obj)); } catch { /* conexão fechada */ } };
  const nextSeq = (c, sid) => { const n = (c.seq.get(sid) || 0) + 1; c.seq.set(sid, n); return n; };
  async function bookLevels(id) {
    const b = (await booksFor([id])).get(id) || { yes: [], no: [] };
    const m = { yes: new Map(), no: new Map() };
    for (const l of b.yes) m.yes.set(Number(l.price), Number(l.qty));
    for (const l of b.no) m.no.set(Number(l.price), Number(l.qty));
    return m;
  }
  async function onMessage(c, raw) {
    let cmd; try { cmd = JSON.parse(String(raw)); } catch { return send(c, { type: 'error', msg: { code: 1, msg: 'JSON inválido' } }); }
    const id = cmd.id || 0;
    if (cmd.cmd === 'subscribe') {
      const p = cmd.params || {};
      const tickers = p.market_tickers || (p.market_ticker ? [p.market_ticker] : []);
      const ids = tickers.map(parseM).filter(Boolean);
      for (const ch of p.channels || []) {
        if (!['orderbook_delta', 'ticker', 'trade', 'fill'].includes(ch)) { send(c, { id, type: 'error', msg: { code: 8, msg: `Canal não suportado: ${ch}` } }); continue; }
        if (ch === 'fill' && !c.user) { send(c, { id, type: 'error', msg: { code: 9, msg: 'Canal fill exige autenticação.' } }); continue; }
        const sid = c.nextSid++;
        c.subs.set(sid, { channel: ch, markets: new Set(ids) });
        send(c, { id, type: 'subscribed', msg: { channel: ch, sid } });
        if (ch === 'orderbook_delta') for (const mid of ids) {
          const lv = await bookLevels(mid); c.books.set(`${sid}:${mid}`, lv);
          const arr = mp => [...mp].sort((a, b) => a[0] - b[0]).map(([pr, q]) => [usd(pr), fp(q)]);
          const msg = { market_ticker: mTicker(mid), market_id: String(mid), clock: Date.now() };
          if (lv.yes.size) msg.yes_dollars_fp = arr(lv.yes);
          if (lv.no.size) msg.no_dollars_fp = arr(lv.no);
          send(c, { type: 'orderbook_snapshot', sid, seq: nextSeq(c, sid), msg });
        }
        if (ch === 'ticker' && p.send_initial_snapshot) for (const mid of ids) await sendTicker(c, sid, mid);
      }
    } else if (cmd.cmd === 'unsubscribe') {
      for (const sid of (cmd.params || {}).sids || []) c.subs.delete(sid);
      send(c, { id, type: 'unsubscribed', msg: {} });
    } else send(c, { id, type: 'error', msg: { code: 5, msg: 'Comando desconhecido' } });
  }
  async function sendTicker(c, sid, mid) {
    const m = (await pool.query('SELECT * FROM markets WHERE id=$1', [mid])).rows[0];
    if (!m) return;
    const b = (await booksFor([mid])).get(mid);
    const v = marketView(m, b);
    send(c, { type: 'ticker', sid, msg: { market_ticker: mTicker(mid), market_id: String(mid), price_dollars: usd(m.last_price),
      yes_bid_dollars: v.bid != null ? usd(v.bid) : null, yes_ask_dollars: v.ask != null ? usd(v.ask) : null, volume_fp: fp(m.volume), ts_ms: Date.now() } });
  }
  // Chamado a cada mudança de mercado (o servidor já avisa o site pelo broadcast)
  async function onChange(data) {
    if (!clients.size) return;
    const touched = new Set();
    if (data && data.type === 'market' && data.id) touched.add(Number(data.id));
    // negócios novos (canal trade e fill)
    const trades = (await pool.query('SELECT * FROM trades WHERE id > $1 ORDER BY id', [lastTradeId])).rows;
    if (trades.length) lastTradeId = Number(trades[trades.length - 1].id);
    for (const t of trades) touched.add(Number(t.market_id));
    if (data && data.type === 'events') for (const c of clients) for (const s of c.subs.values()) for (const mid of s.markets) touched.add(mid);
    const levelsCache = new Map();
    for (const c of clients) for (const [sid, s] of c.subs) {
      if (s.channel === 'orderbook_delta') for (const mid of s.markets) {
        if (!touched.has(mid)) continue;
        if (!levelsCache.has(mid)) levelsCache.set(mid, await bookLevels(mid));
        const now = levelsCache.get(mid), key = `${sid}:${mid}`, before = c.books.get(key) || { yes: new Map(), no: new Map() };
        for (const side of ['yes', 'no']) {
          const prices = new Set([...before[side].keys(), ...now[side].keys()]);
          for (const pr of [...prices].sort((a, b) => a - b)) {
            const dq = (now[side].get(pr) || 0) - (before[side].get(pr) || 0);
            if (Math.abs(dq) < 1e-9) continue;
            send(c, { type: 'orderbook_delta', sid, seq: nextSeq(c, sid), msg: { market_ticker: mTicker(mid), market_id: String(mid),
              clock: Date.now(), price_dollars: usd(pr), delta_fp: dq.toFixed(2), side, ts_ms: Date.now() } });
          }
        }
        c.books.set(key, now);
      }
      if (s.channel === 'ticker') for (const mid of s.markets) if (touched.has(mid)) await sendTicker(c, sid, mid);
      if (s.channel === 'trade') for (const t of trades) if (!s.markets.size || s.markets.has(Number(t.market_id)))
        send(c, { type: 'trade', sid, seq: nextSeq(c, sid), msg: tradeOut(t) });
      if (s.channel === 'fill' && c.user) for (const t of trades) if (t.taker_user === c.user.id || t.maker_user === c.user.id)
        if (!s.markets.size || s.markets.has(Number(t.market_id))) send(c, { type: 'fill', sid, msg: fillOut(t, c.user.id) });
    }
  }
  let busy = false, again = null;
  broadcastHooks.push(async data => {
    if (busy) { again = data; return; }
    busy = true;
    try { await onChange(data); while (again) { const x = again; again = null; await onChange(x); } } catch (e) { console.error('WS Kalshi:', e.message); }
    finally { busy = false; }
  });
  return { attach };
}

module.exports = { mount, mTicker, eTicker };
