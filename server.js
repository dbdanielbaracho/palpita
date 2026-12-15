const express = require('express');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const { pool, init, START_BALANCE } = require('./db');
const engine = require('./engine');
const bot = require('./bot');

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-troque-em-producao';
const ADMIN_EMAILS = (process.env.ADMIN_EMAIL || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
const IS_PROD = process.env.NODE_ENV === 'production';
const BOT_ENABLED = process.env.BOT_ENABLED !== 'false';
const DAILY_BONUS = 5000; // 50 Fichas por dia
const APP_URL = (process.env.APP_URL || '').replace(/\/$/, '');
const CATEGORIES = ['Esportes', 'Política', 'Economia', 'Entretenimento', 'Música', 'Clima'];

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '50kb' }));
app.use(cookieParser());
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
app.get('/vendor/chart.js', (req, res) => res.sendFile(path.join(__dirname, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js')));

// ---------- utilitários ----------
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const int = v => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const r = await fn(client); await client.query('COMMIT'); return r; }
  catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

// ---------- tempo real (Server-Sent Events) ----------
const streams = new Set();
function broadcast(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  for (const res of streams) res.write(msg);
}
app.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  streams.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); streams.delete(res); });
});

// ---------- sessão e autenticação ----------
function setSession(res, user) {
  const token = jwt.sign({ uid: user.id }, JWT_SECRET, { expiresIn: '30d' });
  res.cookie('session', token, { httpOnly: true, sameSite: 'lax', secure: IS_PROD, maxAge: 30 * 24 * 3600 * 1000 });
}
const hashKey = k => crypto.createHash('sha256').update(k).digest('hex');

async function currentUser(req) {
  let uid = null;
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    const r = await pool.query('UPDATE api_keys SET last_used_at=NOW() WHERE key_hash=$1 RETURNING user_id', [hashKey(auth.slice(7).trim())]);
    uid = r.rows[0]?.user_id || null;
  } else if (req.cookies.session) {
    try { uid = jwt.verify(req.cookies.session, JWT_SECRET).uid; } catch { uid = null; }
  }
  if (!uid) return null;
  const { rows } = await pool.query('SELECT id, name, email, balance, is_admin, is_bot FROM users WHERE id=$1', [uid]);
  const u = rows[0];
  return u && !u.is_bot ? u : null;
}
const auth = wrap(async (req, res, next) => {
  req.user = await currentUser(req);
  if (!req.user) throw new HttpError(401, 'Faça login para continuar.');
  next();
});
const adminOnly = (req, res, next) => req.user?.is_admin ? next() : next(new HttpError(403, 'Apenas administradores.'));

// Limite de tentativas de login/cadastro (proteção contra força bruta)
const attempts = new Map();
function rateLimit(req) {
  const key = req.ip, now = Date.now();
  const list = (attempts.get(key) || []).filter(t => now - t < 15 * 60 * 1000);
  if (list.length >= 20) throw new HttpError(429, 'Muitas tentativas. Aguarde alguns minutos.');
  list.push(now); attempts.set(key, list);
}

app.post('/api/register', wrap(async (req, res) => {
  rateLimit(req);
  const name = String(req.body.name || '').trim().slice(0, 60);
  const email = String(req.body.email || '').trim().toLowerCase().slice(0, 120);
  const password = String(req.body.password || '');
  if (name.length < 2) throw new HttpError(400, 'Informe seu nome.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.endsWith('.local')) throw new HttpError(400, 'E-mail inválido.');
  if (password.length < 6) throw new HttpError(400, 'A senha precisa ter pelo menos 6 caracteres.');
  const hash = await bcrypt.hash(password, 10);
  try {
    const { rows } = await pool.query(
      'INSERT INTO users (name, email, password_hash, balance, is_admin) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [name, email, hash, START_BALANCE, ADMIN_EMAILS.includes(email)]);
    await pool.query('INSERT INTO notifications (user_id, text, link) VALUES ($1,$2,$3)',
      [rows[0].id, 'Bem-vindo ao Palpita! Você recebeu 1.000 Fichas para começar.', '#/']);
    setSession(res, rows[0]);
    res.json({ ok: true });
  } catch (e) {
    if (e.code === '23505') throw new HttpError(409, 'Este e-mail já está cadastrado.');
    throw e;
  }
}));

app.post('/api/login', wrap(async (req, res) => {
  rateLimit(req);
  const email = String(req.body.email || '').trim().toLowerCase();
  const { rows } = await pool.query('SELECT * FROM users WHERE email=$1 AND is_bot=FALSE', [email]);
  const u = rows[0];
  if (!u || !(await bcrypt.compare(String(req.body.password || ''), u.password_hash))) throw new HttpError(401, 'E-mail ou senha incorretos.');
  if (ADMIN_EMAILS.includes(email) && !u.is_admin) await pool.query('UPDATE users SET is_admin=TRUE WHERE id=$1', [u.id]);
  setSession(res, u);
  res.json({ ok: true });
}));

app.post('/api/logout', (req, res) => { res.clearCookie('session'); res.json({ ok: true }); });

app.get('/api/me', wrap(async (req, res) => {
  const u = await currentUser(req);
  if (!u) return res.json({ user: null });
  const n = await pool.query('SELECT COUNT(*)::int AS n FROM notifications WHERE user_id=$1 AND read=FALSE', [u.id]);
  const r = await pool.query(`SELECT COALESCE(SUM(reserved),0)::bigint AS r FROM orders WHERE user_id=$1 AND status='open'`, [u.id]);
  const bonus = (await pool.query(`SELECT (last_bonus_on IS NULL OR last_bonus_on < (NOW() AT TIME ZONE 'America/Sao_Paulo')::date) AS ok FROM users WHERE id=$1`, [u.id])).rows[0].ok;
  res.json({ user: { id: u.id, name: u.name, email: u.email, balance: u.balance, reserved: r.rows[0].r, is_admin: u.is_admin, unread: n.rows[0].n, bonus_available: bonus } });
}));

// ---------- bônus diário ----------
app.post('/api/bonus', auth, wrap(async (req, res) => {
  const r = await pool.query(
    `UPDATE users SET balance=balance+$2, bonus_total=bonus_total+$2, last_bonus_on=(NOW() AT TIME ZONE 'America/Sao_Paulo')::date
     WHERE id=$1 AND (last_bonus_on IS NULL OR last_bonus_on < (NOW() AT TIME ZONE 'America/Sao_Paulo')::date) RETURNING balance`,
    [req.user.id, DAILY_BONUS]);
  if (!r.rowCount) throw new HttpError(400, 'Você já pegou o bônus de hoje. Volte amanhã!');
  res.json({ ok: true, amount: DAILY_BONUS, balance: r.rows[0].balance });
}));

// ---------- favoritos ----------
app.post('/api/watchlist/:eventId', auth, wrap(async (req, res) => {
  await pool.query('INSERT INTO watchlist (user_id, event_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [req.user.id, int(req.params.eventId)]);
  res.json({ ok: true });
}));
app.delete('/api/watchlist/:eventId', auth, wrap(async (req, res) => {
  await pool.query('DELETE FROM watchlist WHERE user_id=$1 AND event_id=$2', [req.user.id, int(req.params.eventId)]);
  res.json({ ok: true });
}));

// ---------- recuperação de senha ----------
function baseUrl(req) { return APP_URL || `${req.protocol}://${req.get('host')}`; }
async function createResetLink(req, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await pool.query(`INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES ($1,$2, NOW() + INTERVAL '1 hour')`, [hashKey(token), userId]);
  return `${baseUrl(req)}/#/redefinir?token=${token}`;
}
async function sendResetEmail(to, link) {
  // Envio opcional pelo Resend (https://resend.com). Sem RESEND_API_KEY, o admin gera o link no painel.
  if (!process.env.RESEND_API_KEY || !process.env.MAIL_FROM) return false;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'User-Agent': 'palpita/2.1' },
    body: JSON.stringify({ from: process.env.MAIL_FROM, to: [to], subject: 'Palpita — redefinir sua senha',
      html: `<p>Para criar uma nova senha no Palpita, clique no link abaixo (vale por 1 hora):</p><p><a href="${link}">${link}</a></p><p>Se você não pediu, ignore este e-mail.</p>` }),
  });
  if (!r.ok) console.error('Resend:', r.status, await r.text().catch(() => ''));
  return r.ok;
}
app.post('/api/password/forgot', wrap(async (req, res) => {
  rateLimit(req);
  const email = String(req.body.email || '').trim().toLowerCase();
  const u = (await pool.query('SELECT id FROM users WHERE email=$1 AND is_bot=FALSE', [email])).rows[0];
  if (u) { const link = await createResetLink(req, u.id); await sendResetEmail(email, link).catch(e => console.error('E-mail:', e.message)); }
  // Resposta sempre igual, para não revelar quais e-mails existem
  res.json({ ok: true, email_enabled: !!(process.env.RESEND_API_KEY && process.env.MAIL_FROM) });
}));
app.post('/api/password/reset', wrap(async (req, res) => {
  rateLimit(req);
  const token = String(req.body.token || ''), password = String(req.body.password || '');
  if (password.length < 6) throw new HttpError(400, 'A senha precisa ter pelo menos 6 caracteres.');
  const hash = await bcrypt.hash(password, 10);
  const r = await tx(async client => {
    const t = (await client.query(`SELECT * FROM password_resets WHERE token_hash=$1 AND used=FALSE AND expires_at > NOW() FOR UPDATE`, [hashKey(token)])).rows[0];
    if (!t) throw new HttpError(400, 'Link inválido ou expirado. Peça um novo.');
    await client.query('UPDATE password_resets SET used=TRUE WHERE token_hash=$1', [t.token_hash]);
    await client.query('UPDATE users SET password_hash=$2 WHERE id=$1', [t.user_id, hash]);
    return t.user_id;
  });
  setSession(res, { id: r });
  res.json({ ok: true });
}));

// ---------- chaves de API ----------
app.get('/api/keys', auth, wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT id, prefix, created_at, last_used_at FROM api_keys WHERE user_id=$1 ORDER BY id DESC', [req.user.id]);
  res.json(rows);
}));
app.post('/api/keys', auth, wrap(async (req, res) => {
  const n = (await pool.query('SELECT COUNT(*)::int AS n FROM api_keys WHERE user_id=$1', [req.user.id])).rows[0].n;
  if (n >= 5) throw new HttpError(400, 'Máximo de 5 chaves. Apague uma antes.');
  const key = 'plp_' + crypto.randomBytes(24).toString('hex');
  await pool.query('INSERT INTO api_keys (user_id, key_hash, prefix) VALUES ($1,$2,$3)', [req.user.id, hashKey(key), key.slice(0, 10)]);
  res.json({ key });
}));
app.delete('/api/keys/:id', auth, wrap(async (req, res) => {
  await pool.query('DELETE FROM api_keys WHERE id=$1 AND user_id=$2', [int(req.params.id), req.user.id]);
  res.json({ ok: true });
}));

// ---------- mercados e eventos ----------
function bestPrices(book) {
  const bid = book.yes[0]?.price ?? null;                     // melhor compra de SIM
  const ask = book.no[0] ? 100 - book.no[0].price : null;     // melhor venda de SIM (= 100 − melhor compra de NÃO)
  return { bid, ask };
}
function marketStatus(m) {
  if (m.status === 'open' && new Date(m.close_at) <= new Date()) return 'closed';
  return m.status;
}
function chance(m, bid, ask) {
  if (m.status === 'settled') return m.yes_payout ?? (m.outcome === 'YES' ? 100 : 0);
  if (bid != null && ask != null && ask - bid <= 10) return Math.round((bid + ask) / 2);
  return m.last_price ?? m.initial_price;
}
async function booksFor(ids) {
  const map = new Map(ids.map(id => [id, { yes: [], no: [] }]));
  if (!ids.length) return map;
  const { rows } = await pool.query(
    `SELECT market_id, side, price, SUM(remaining)::int AS qty FROM orders WHERE market_id = ANY($1) AND status='open'
     GROUP BY market_id, side, price ORDER BY price DESC`, [ids]);
  for (const r of rows) map.get(r.market_id)[r.side === 'YES' ? 'yes' : 'no'].push({ price: r.price, qty: r.qty });
  return map;
}
function marketView(m, book) {
  const { bid, ask } = bestPrices(book);
  return {
    id: m.id, event_id: m.event_id, title: m.title, rules: m.rules, source: m.source, close_at: m.close_at,
    status: marketStatus(m), paused: m.paused, under_review: m.under_review, outcome: m.outcome,
    chance: chance(m, bid, ask), last_price: m.last_price, bid, ask, volume: m.volume,
    taker_fee_rate: m.taker_fee_rate, maker_fee_rate: m.maker_fee_rate, position_limit: m.position_limit,
    recurrence: m.recurrence, settled_at: m.settled_at,
    kind: m.kind || 'binary', floor_value: m.floor_value, cap_value: m.cap_value, unit: m.unit || '',
    settle_value: m.settle_value, yes_payout: m.yes_payout,
  };
}

app.get('/api/categories', (req, res) => res.json(CATEGORIES));

app.get('/api/events', wrap(async (req, res) => {
  const events = (await pool.query('SELECT * FROM events ORDER BY id')).rows;
  const viewer = await currentUser(req);
  const watched = new Set(viewer ? (await pool.query('SELECT event_id FROM watchlist WHERE user_id=$1', [viewer.id])).rows.map(r => r.event_id) : []);
  const markets = (await pool.query('SELECT * FROM markets ORDER BY event_id, sort, id')).rows;
  const books = await booksFor(markets.map(m => m.id));
  const out = events.map(e => {
    const ms = markets.filter(m => m.event_id === e.id).map(m => marketView(m, books.get(m.id)));
    const volume = ms.reduce((s, m) => s + m.volume, 0);
    const open = ms.some(m => m.status === 'open');
    const close_at = ms.reduce((a, m) => (!a || m.close_at < a ? m.close_at : a), null);
    return { id: e.id, title: e.title, category: e.category, mutually_exclusive: e.mutually_exclusive, volume, open, close_at,
      watched: watched.has(e.id), description: e.description,
      markets: ms.sort((a, b) => e.mutually_exclusive ? b.chance - a.chance : 0) };
  }).filter(e => e.markets.length);
  out.sort((a, b) => (b.open - a.open) || (b.volume - a.volume) || (a.id - b.id));
  res.json(out);
}));

app.get('/api/events/:id', wrap(async (req, res) => {
  const e = (await pool.query('SELECT * FROM events WHERE id=$1', [int(req.params.id)])).rows[0];
  if (!e) throw new HttpError(404, 'Evento não encontrado.');
  const markets = (await pool.query('SELECT * FROM markets WHERE event_id=$1 ORDER BY sort, id', [e.id])).rows;
  const books = await booksFor(markets.map(m => m.id));
  const comments = (await pool.query(
    `SELECT c.id, c.body, c.created_at, u.name FROM comments c JOIN users u ON u.id=c.user_id WHERE c.event_id=$1 ORDER BY c.id DESC LIMIT 100`, [e.id])).rows;
  const ms = markets.map(m => marketView(m, books.get(m.id)));
  if (e.mutually_exclusive) ms.sort((a, b) => b.chance - a.chance);
  res.json({ event: e, markets: ms, comments });
}));

app.post('/api/events/:id/comments', auth, wrap(async (req, res) => {
  const body = String(req.body.body || '').trim().slice(0, 1000);
  if (body.length < 2) throw new HttpError(400, 'Escreva um comentário.');
  const e = (await pool.query('SELECT id FROM events WHERE id=$1', [int(req.params.id)])).rows[0];
  if (!e) throw new HttpError(404, 'Evento não encontrado.');
  await pool.query('INSERT INTO comments (event_id, user_id, body) VALUES ($1,$2,$3)', [e.id, req.user.id, body]);
  broadcast({ type: 'comment', event: e.id });
  res.json({ ok: true });
}));

app.get('/api/markets/:id', wrap(async (req, res) => {
  const m = (await pool.query('SELECT * FROM markets WHERE id=$1', [int(req.params.id)])).rows[0];
  if (!m) throw new HttpError(404, 'Mercado não encontrado.');
  const e = (await pool.query('SELECT * FROM events WHERE id=$1', [m.event_id])).rows[0];
  const book = await engine.orderBook(pool, m.id);
  const history = (await pool.query('SELECT price, created_at FROM price_history WHERE market_id=$1 ORDER BY id', [m.id])).rows;
  const trades = (await pool.query(
    `SELECT yes_price, qty, taker_side, created_at FROM trades WHERE market_id=$1 ORDER BY id DESC LIMIT 25`, [m.id])).rows;
  const siblings = (await pool.query('SELECT id, title FROM markets WHERE event_id=$1 ORDER BY sort, id', [m.event_id])).rows;
  const user = await currentUser(req);
  let position = null, orders = [];
  if (user) {
    position = (await pool.query('SELECT yes_qty, no_qty, yes_cost, no_cost, realized, fees_paid FROM positions WHERE user_id=$1 AND market_id=$2', [user.id, m.id])).rows[0] || null;
    orders = (await pool.query(`SELECT id, side, price, qty, remaining, type, created_at FROM orders WHERE user_id=$1 AND market_id=$2 AND status='open' ORDER BY id DESC`, [user.id, m.id])).rows;
  }
  const watched = user ? (await pool.query('SELECT 1 FROM watchlist WHERE user_id=$1 AND event_id=$2', [user.id, e.id])).rowCount > 0 : false;
  res.json({ event: e, market: marketView(m, book), book, history: history.map(h => ({ t: h.created_at, p: h.price })),
    trades, siblings, position, orders, watched });
}));

app.get('/api/markets/:id/book', wrap(async (req, res) => res.json(await engine.orderBook(pool, int(req.params.id)))));

app.get('/api/markets/:id/quote', wrap(async (req, res) => {
  const user = await currentUser(req);
  let side = req.query.side === 'NO' ? 'NO' : 'YES';
  let price = int(req.query.price);
  if (req.query.action === 'SELL') { side = side === 'YES' ? 'NO' : 'YES'; if (price != null) price = 100 - price; }
  const q = await engine.quote(pool, { userId: user?.id, marketId: int(req.params.id), side, price, qty: req.query.qty,
    type: req.query.type === 'market' ? 'market' : 'limit' });
  res.json(q);
}));

// ---------- ordens ----------
const botTimers = new Map();
function scheduleBot(marketId) {
  if (!BOT_ENABLED || botTimers.has(marketId)) return;
  botTimers.set(marketId, setTimeout(async () => {
    botTimers.delete(marketId);
    const id = await bot.botId(pool);
    if (id) { await bot.refreshMarket(pool, marketId, id); broadcast({ type: 'market', id: marketId }); }
  }, 3000));
}

app.post('/api/orders', auth, wrap(async (req, res) => {
  const marketId = int(req.body.marketId);
  let side = req.body.side === 'NO' ? 'NO' : req.body.side === 'YES' ? 'YES' : null;
  const action = req.body.action === 'SELL' ? 'SELL' : 'BUY';
  const type = req.body.type === 'market' ? 'market' : 'limit';
  let price = int(req.body.price);
  const qty = int(req.body.qty);
  if (!side) throw new HttpError(400, 'Escolha Sim ou Não.');
  const result = await tx(async client => {
    if (action === 'SELL') {
      // Vender SIM a p = comprar NÃO a (100 − p). Só pode vender o que tem (e não está comprometido em outras vendas).
      const pos = (await client.query('SELECT yes_qty, no_qty FROM positions WHERE user_id=$1 AND market_id=$2', [req.user.id, marketId])).rows[0];
      const held = pos ? (side === 'YES' ? pos.yes_qty : pos.no_qty) : 0;
      const committed = (await client.query(
        `SELECT COALESCE(SUM(covered_remaining),0)::int AS c FROM orders WHERE user_id=$1 AND market_id=$2 AND side=$3 AND status='open'`,
        [req.user.id, marketId, side === 'YES' ? 'NO' : 'YES'])).rows[0].c;
      if (!qty || qty > held - committed) throw new HttpError(400, `Você pode vender no máximo ${Math.max(0, held - committed)} contratos de ${side === 'YES' ? 'Sim' : 'Não'}.`);
      side = side === 'YES' ? 'NO' : 'YES';
      if (price != null) price = 100 - price;
    }
    return engine.placeOrder(client, { userId: req.user.id, marketId, side, price, qty, type });
  });
  broadcast({ type: 'market', id: marketId });
  if (result.filled > 0) scheduleBot(marketId);
  res.json(result);
}));

app.get('/api/orders', auth, wrap(async (req, res) => {
  const status = ['open', 'filled', 'cancelled'].includes(req.query.status) ? req.query.status : 'open';
  const { rows } = await pool.query(
    `SELECT o.id, o.market_id, o.side, o.price, o.qty, o.remaining, o.type, o.status, o.created_at, m.title, e.title AS event_title
     FROM orders o JOIN markets m ON m.id=o.market_id JOIN events e ON e.id=m.event_id
     WHERE o.user_id=$1 AND o.status=$2 ORDER BY o.id DESC LIMIT 200`, [req.user.id, status]);
  res.json(rows);
}));

app.delete('/api/orders/:id', auth, wrap(async (req, res) => {
  const o = await tx(client => engine.cancelOrder(client, int(req.params.id), req.user.id));
  broadcast({ type: 'market', id: o.market_id });
  res.json({ ok: true });
}));

// ---------- carteira, ranking, notificações ----------
app.get('/api/portfolio', auth, wrap(async (req, res) => {
  const pos = (await pool.query(
    `SELECT p.*, m.title, m.status, m.close_at, m.last_price, m.initial_price, m.outcome, e.title AS event_title, e.id AS event_id
     FROM positions p JOIN markets m ON m.id=p.market_id JOIN events e ON e.id=m.event_id
     WHERE p.user_id=$1 AND (p.yes_qty>0 OR p.no_qty>0) ORDER BY m.close_at`, [req.user.id])).rows;
  const books = await booksFor(pos.map(p => p.market_id));
  const positions = pos.map(p => {
    const mv = marketView({ ...p, id: p.market_id }, books.get(p.market_id));
    const side = p.yes_qty > 0 ? 'YES' : 'NO';
    const qty = side === 'YES' ? p.yes_qty : p.no_qty;
    const cost = side === 'YES' ? p.yes_cost : p.no_cost;
    const price = side === 'YES' ? mv.chance : 100 - mv.chance;
    const value = qty * price;
    return { market_id: p.market_id, event_id: p.event_id, title: p.title, event_title: p.event_title, status: mv.status,
      side, qty, cost, avg: cost / qty, price, value, pnl: value - cost, payout: qty * 100 };
  });
  const reserved = (await pool.query(`SELECT COALESCE(SUM(reserved),0)::bigint AS r FROM orders WHERE user_id=$1 AND status='open'`, [req.user.id])).rows[0].r;
  const trades = (await pool.query(
    `SELECT t.id, t.market_id, m.title, e.title AS event_title, t.qty, t.yes_price, t.created_at,
       CASE WHEN t.taker_user=$1 THEN t.taker_side ELSE (CASE WHEN t.taker_side='YES' THEN 'NO' ELSE 'YES' END) END AS side,
       CASE WHEN t.taker_user=$1 THEN t.taker_fee ELSE t.maker_fee END AS fee,
       CASE WHEN t.taker_user=$1 THEN 'taker' ELSE 'maker' END AS role
     FROM trades t JOIN markets m ON m.id=t.market_id JOIN events e ON e.id=m.event_id
     WHERE t.taker_user=$1 OR t.maker_user=$1 ORDER BY t.id DESC LIMIT 100`, [req.user.id])).rows;
  const settlements = (await pool.query(
    `SELECT s.*, m.title, e.title AS event_title FROM settlements s JOIN markets m ON m.id=s.market_id JOIN events e ON e.id=m.event_id
     WHERE s.user_id=$1 ORDER BY s.id DESC LIMIT 50`, [req.user.id])).rows;
  const fees = (await pool.query('SELECT COALESCE(SUM(fees_paid),0)::bigint AS f FROM positions WHERE user_id=$1', [req.user.id])).rows[0].f;
  const invested = positions.reduce((s, p) => s + p.value, 0);
  const total = req.user.balance + reserved + invested;
  const bonusTotal = (await pool.query('SELECT bonus_total FROM users WHERE id=$1', [req.user.id])).rows[0].bonus_total;
  res.json({ balance: req.user.balance, reserved, invested, total, bonus: bonusTotal, pnl: total - START_BALANCE - bonusTotal, fees, positions, trades, settlements });
}));

app.get('/api/leaderboard', wrap(async (req, res) => {
  const users = (await pool.query('SELECT id, name, balance, bonus_total FROM users WHERE is_bot=FALSE')).rows;
  const reserved = (await pool.query(`SELECT user_id, SUM(reserved)::bigint AS r FROM orders WHERE status='open' GROUP BY user_id`)).rows;
  const pos = (await pool.query(
    `SELECT p.user_id, p.yes_qty, p.no_qty, m.id, m.status, m.close_at, m.last_price, m.initial_price, m.outcome, m.yes_payout
     FROM positions p JOIN markets m ON m.id=p.market_id WHERE p.yes_qty>0 OR p.no_qty>0`)).rows;
  const books = await booksFor([...new Set(pos.map(p => p.id))]);
  const val = {};
  for (const p of pos) {
    const c = marketView(p, books.get(p.id)).chance;
    val[p.user_id] = (val[p.user_id] || 0) + p.yes_qty * c + p.no_qty * (100 - c);
  }
  const resv = Object.fromEntries(reserved.map(r => [r.user_id, r.r]));
  const list = users.map(u => ({ name: u.name, bonus: u.bonus_total, total: u.balance + (resv[u.id] || 0) + (val[u.id] || 0) }))
    .map(u => ({ name: u.name, total: u.total, pnl: u.total - START_BALANCE - u.bonus })).sort((a, b) => b.pnl - a.pnl).slice(0, 100);
  res.json(list);
}));

app.get('/api/notifications', auth, wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT id, text, link, read, created_at FROM notifications WHERE user_id=$1 ORDER BY id DESC LIMIT 50', [req.user.id]);
  res.json(rows);
}));
app.post('/api/notifications/read', auth, wrap(async (req, res) => {
  await pool.query('UPDATE notifications SET read=TRUE WHERE user_id=$1', [req.user.id]);
  res.json({ ok: true });
}));

// ---------- administrador ----------
app.post('/api/admin/events', auth, adminOnly, wrap(async (req, res) => {
  const b = req.body;
  const title = String(b.title || '').trim().slice(0, 200);
  const category = CATEGORIES.includes(b.category) ? b.category : null;
  const closeAt = new Date(b.close_at);
  const outcomes = Array.isArray(b.outcomes) ? b.outcomes.filter(o => String(o.title || '').trim()) : [];
  const exclusive = !!b.mutually_exclusive && outcomes.length > 1 && b.kind !== 'scalar';
  if (title.length < 8) throw new HttpError(400, 'Escreva a pergunta/título do evento.');
  if (!category) throw new HttpError(400, 'Escolha uma categoria.');
  if (isNaN(closeAt) || closeAt <= new Date()) throw new HttpError(400, 'O encerramento precisa ser no futuro.');
  if (outcomes.length > 30) throw new HttpError(400, 'Máximo de 30 resultados por evento.');
  const kind = b.kind === 'scalar' ? 'scalar' : 'binary';
  let floor = null, cap = null;
  if (kind === 'scalar') {
    floor = Number(b.floor_value); cap = Number(b.cap_value);
    if (!Number.isFinite(floor) || !Number.isFinite(cap) || cap <= floor) throw new HttpError(400, 'No mercado escalar, o teto precisa ser maior que o piso.');
  }
  const list = kind === 'scalar' ? [{ title, price: b.initial_price }] : (outcomes.length ? outcomes : [{ title, price: b.initial_price }]);
  const taker = Math.min(0.2, Math.max(0, Number(b.taker_fee_rate ?? 0.07)));
  const maker = Math.min(0.2, Math.max(0, Number(b.maker_fee_rate ?? 0)));
  const limit = Math.min(10000000, Math.max(1, int(b.position_limit) || 25000));
  const recurrence = ['daily', 'weekly'].includes(b.recurrence) ? b.recurrence : 'none';
  const id = await tx(async client => {
    const ev = await client.query('INSERT INTO events (title, description, category, mutually_exclusive) VALUES ($1,$2,$3,$4) RETURNING id',
      [title, String(b.description || '').slice(0, 3000), category, exclusive]);
    let sort = 0;
    for (const o of list) {
      const p = Math.min(97, Math.max(3, int(o.price) || 50));
      const mTitle = String(o.title).trim().slice(0, 200);
      const unit = String(b.unit || '').slice(0, 20);
      const rules = String(b.rules || '').trim() || (kind === 'scalar'
        ? `Cada contrato de SIM paga (valor − ${floor}) ÷ (${cap} − ${floor}) × 100¢, limitado entre 0¢ e 100¢; cada NÃO paga o restante.`
        : outcomes.length ? `Resolve como SIM se o resultado for "${mTitle}".` : 'Resolve como SIM se o evento acontecer.');
      const m = await client.query(
        `INSERT INTO markets (event_id, title, rules, source, close_at, initial_price, last_price, taker_fee_rate, maker_fee_rate, position_limit, recurrence, sort, kind, floor_value, cap_value, unit)
         VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
        [ev.rows[0].id, mTitle, rules.slice(0, 3000), String(b.source || '').slice(0, 300), closeAt, p, taker, maker, limit, recurrence, sort++, kind, floor, cap, unit]);
      await client.query('INSERT INTO price_history (market_id, price) VALUES ($1,$2)', [m.rows[0].id, p]);
    }
    return ev.rows[0].id;
  });
  if (BOT_ENABLED) bot.refreshAll(pool).then(() => broadcast({ type: 'events' }));
  res.json({ ok: true, id });
}));

app.post('/api/admin/markets/:id/close', auth, adminOnly, wrap(async (req, res) => {
  const id = int(req.params.id);
  const ok = await tx(client => engine.closeMarket(client, id));
  if (!ok) throw new HttpError(400, 'Mercado não está aberto.');
  broadcast({ type: 'market', id }); res.json({ ok: true });
}));
app.post('/api/admin/markets/:id/pause', auth, adminOnly, wrap(async (req, res) => {
  const id = int(req.params.id), paused = !!req.body.paused;
  await tx(async client => {
    await engine.lock(client);
    await client.query('UPDATE markets SET paused=$2 WHERE id=$1', [id, paused]);
    if (paused) await engine.cancelAllOrders(client, id);
  });
  if (!paused) scheduleBot(id);
  broadcast({ type: 'market', id }); res.json({ ok: true });
}));
app.post('/api/admin/markets/:id/review', auth, adminOnly, wrap(async (req, res) => {
  const id = int(req.params.id);
  await pool.query('UPDATE markets SET under_review=$2 WHERE id=$1', [id, !!req.body.under_review]);
  broadcast({ type: 'market', id }); res.json({ ok: true });
}));
app.post('/api/admin/markets/:id/settle', auth, adminOnly, wrap(async (req, res) => {
  const id = int(req.params.id);
  const outcome = req.body.outcome === 'YES' ? 'YES' : req.body.outcome === 'NO' ? 'NO' : null;
  const value = req.body.value !== undefined && req.body.value !== '' ? Number(req.body.value) : null;
  if (!outcome && value === null) throw new HttpError(400, 'Escolha SIM ou NÃO (ou informe o valor apurado, se for escalar).');
  const r = await tx(client => engine.settleMarket(client, id, outcome, true, value));
  broadcast({ type: 'events' }); res.json({ ok: true, ...r });
}));
app.get('/api/admin/users', auth, adminOnly, wrap(async (req, res) => {
  const q = '%' + String(req.query.q || '').trim().toLowerCase() + '%';
  const { rows } = await pool.query(
    `SELECT id, name, email, balance, is_admin, created_at FROM users WHERE is_bot=FALSE AND (LOWER(name) LIKE $1 OR email LIKE $1)
     ORDER BY id DESC LIMIT 100`, [q]);
  res.json(rows);
}));
app.post('/api/admin/users/:id/reset-link', auth, adminOnly, wrap(async (req, res) => {
  const u = (await pool.query('SELECT id FROM users WHERE id=$1 AND is_bot=FALSE', [int(req.params.id)])).rows[0];
  if (!u) throw new HttpError(404, 'Usuário não encontrado.');
  res.json({ link: await createResetLink(req, u.id) });
}));
app.get('/api/admin/stats', auth, adminOnly, wrap(async (req, res) => {
  const q = async s => (await pool.query(s)).rows[0];
  res.json({
    users: (await q('SELECT COUNT(*)::int AS n FROM users WHERE is_bot=FALSE')).n,
    trades: (await q('SELECT COUNT(*)::int AS n FROM trades')).n,
    volume: (await q('SELECT COALESCE(SUM(qty),0)::bigint AS n FROM trades')).n,
    fees: (await q('SELECT COALESCE(SUM(taker_fee+maker_fee),0)::bigint AS n FROM trades')).n,
    openOrders: (await q(`SELECT COUNT(*)::int AS n FROM orders WHERE status='open'`)).n,
  });
}));

// ---------- erros e SPA ----------
app.use('/api', (req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));
app.get('/{*splat}', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status < 500 ? err.message : 'Erro interno. Tente novamente.' });
});

// ---------- tarefas automáticas ----------
async function scheduler() {
  try {
    // 1) Encerramento automático no horário
    const due = (await pool.query(`SELECT * FROM markets WHERE status='open' AND close_at <= NOW()`)).rows;
    for (const m of due) {
      await tx(client => engine.closeMarket(client, m.id));
      broadcast({ type: 'market', id: m.id });
      // 2) Mercados recorrentes: cria a próxima edição
      if (m.recurrence !== 'none') {
        const ev = (await pool.query('SELECT * FROM events WHERE id=$1', [m.event_id])).rows[0];
        const step = m.recurrence === 'daily' ? 1 : 7;
        let next = new Date(new Date(m.close_at).getTime() + step * 864e5);
        while (next <= new Date()) next = new Date(next.getTime() + step * 864e5);
        await tx(async client => {
          const already = (await client.query(`SELECT 1 FROM markets WHERE event_id IN (SELECT id FROM events WHERE title=$1) AND close_at=$2`, [ev.title, next])).rowCount;
          if (already) return;
          const ne = await client.query('INSERT INTO events (title, description, category, mutually_exclusive) VALUES ($1,$2,$3,$4) RETURNING id',
            [ev.title, ev.description, ev.category, ev.mutually_exclusive]);
          const siblings = (await client.query('SELECT * FROM markets WHERE event_id=$1 ORDER BY sort', [ev.id])).rows;
          for (const s of siblings) {
            const nm = await client.query(
              `INSERT INTO markets (event_id, title, rules, source, close_at, initial_price, last_price, taker_fee_rate, maker_fee_rate, position_limit, recurrence, sort, kind, floor_value, cap_value, unit)
               VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
              [ne.rows[0].id, s.title, s.rules, s.source, next, s.initial_price, s.taker_fee_rate, s.maker_fee_rate, s.position_limit, s.recurrence, s.sort, s.kind, s.floor_value, s.cap_value, s.unit]);
            await client.query('INSERT INTO price_history (market_id, price) VALUES ($1,$2)', [nm.rows[0].id, s.initial_price]);
          }
        });
        broadcast({ type: 'events' });
      }
    }
  } catch (e) { console.error('Agendador:', e.message); }
}

init().then(async () => {
  app.listen(PORT, () => console.log(`Palpita v2.1 rodando na porta ${PORT}`));
  setInterval(scheduler, 30000); scheduler();
  if (BOT_ENABLED) {
    await bot.refreshAll(pool);
    setInterval(() => bot.refreshAll(pool).then(() => broadcast({ type: 'events' })), 90000);
  }
}).catch(e => { console.error('Falha ao iniciar:', e); process.exit(1); });

module.exports = app;
