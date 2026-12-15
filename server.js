const express = require('express');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const { pool, init } = require('./db');
const L = require('./lmsr');

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-troque-em-producao';
const ADMIN_EMAILS = (process.env.ADMIN_EMAIL || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
const IS_PROD = process.env.NODE_ENV === 'production';
const CATEGORIES = ['Esportes', 'Política', 'Economia', 'Entretenimento', 'Música', 'Clima'];
const START_BALANCE = 1000;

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

// ---------- helpers ----------
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

function setSession(res, user) {
  const token = jwt.sign({ uid: user.id }, JWT_SECRET, { expiresIn: '30d' });
  res.cookie('session', token, { httpOnly: true, sameSite: 'lax', secure: IS_PROD, maxAge: 30 * 24 * 3600 * 1000 });
}

async function currentUser(req) {
  const token = req.cookies.session;
  if (!token) return null;
  try {
    const { uid } = jwt.verify(token, JWT_SECRET);
    const { rows } = await pool.query('SELECT id, name, email, balance::float AS balance, is_admin FROM users WHERE id=$1', [uid]);
    return rows[0] || null;
  } catch { return null; }
}

const auth = wrap(async (req, res, next) => {
  req.user = await currentUser(req);
  if (!req.user) throw new HttpError(401, 'Faça login para continuar.');
  next();
});
const adminOnly = (req, res, next) => req.user?.is_admin ? next() : next(new HttpError(403, 'Apenas administradores.'));

function marketView(m) {
  const p = L.priceYes(m.q_yes, m.q_no, m.b);
  const closed = m.status === 'open' && new Date(m.close_at) <= new Date();
  return {
    id: m.id, title: m.title, description: m.description, rules: m.rules, category: m.category,
    close_at: m.close_at, status: closed ? 'closed' : m.status, outcome: m.outcome,
    yes: Math.round(p * 1000) / 10, // centavos com 1 casa
    volume: Number(m.volume), created_at: m.created_at, resolved_at: m.resolved_at,
  };
}

// ---------- auth ----------
app.post('/api/register', wrap(async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  const email = String(req.body.email || '').trim().toLowerCase().slice(0, 120);
  const password = String(req.body.password || '');
  if (name.length < 2) throw new HttpError(400, 'Informe seu nome.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'E-mail inválido.');
  if (password.length < 6) throw new HttpError(400, 'A senha precisa ter pelo menos 6 caracteres.');
  const hash = await bcrypt.hash(password, 10);
  const isAdmin = ADMIN_EMAILS.includes(email);
  try {
    const { rows } = await pool.query(
      'INSERT INTO users (name, email, password_hash, balance, is_admin) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [name, email, hash, START_BALANCE, isAdmin]);
    setSession(res, rows[0]);
    res.json({ ok: true });
  } catch (e) {
    if (e.code === '23505') throw new HttpError(409, 'Este e-mail já está cadastrado.');
    throw e;
  }
}));

app.post('/api/login', wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const { rows } = await pool.query('SELECT * FROM users WHERE email=$1', [email]);
  const u = rows[0];
  if (!u || !(await bcrypt.compare(String(req.body.password || ''), u.password_hash)))
    throw new HttpError(401, 'E-mail ou senha incorretos.');
  if (ADMIN_EMAILS.includes(email) && !u.is_admin) await pool.query('UPDATE users SET is_admin=TRUE WHERE id=$1', [u.id]);
  setSession(res, u);
  res.json({ ok: true });
}));

app.post('/api/logout', (req, res) => { res.clearCookie('session'); res.json({ ok: true }); });

app.get('/api/me', wrap(async (req, res) => res.json({ user: await currentUser(req) })));

// ---------- mercados ----------
app.get('/api/categories', (req, res) => res.json(CATEGORIES));

app.get('/api/markets', wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM markets ORDER BY (status=\'resolved\'), volume DESC, id');
  res.json(rows.map(marketView));
}));

app.get('/api/markets/:id', wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { rows } = await pool.query('SELECT * FROM markets WHERE id=$1', [id]);
  if (!rows[0]) throw new HttpError(404, 'Mercado não encontrado.');
  const hist = await pool.query('SELECT p_yes, created_at FROM price_history WHERE market_id=$1 ORDER BY created_at', [id]);
  const recent = await pool.query(
    `SELECT t.side, t.action, t.shares, t.amount::float AS amount, t.created_at, u.name
     FROM trades t JOIN users u ON u.id=t.user_id WHERE t.market_id=$1 AND t.action<>'PAYOUT'
     ORDER BY t.created_at DESC LIMIT 15`, [id]);
  const user = await currentUser(req);
  let positions = [];
  if (user) {
    const p = await pool.query('SELECT side, shares, cost_basis::float AS cost_basis FROM positions WHERE user_id=$1 AND market_id=$2 AND shares>0.0001', [user.id, id]);
    positions = p.rows;
  }
  res.json({
    market: marketView(rows[0]),
    history: hist.rows.map(h => ({ t: h.created_at, p: Math.round(h.p_yes * 1000) / 10 })),
    recent: recent.rows, positions,
  });
}));

// Prévia de ordem (sem executar)
app.get('/api/markets/:id/quote', wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM markets WHERE id=$1', [parseInt(req.params.id, 10)]);
  const m = rows[0];
  if (!m) throw new HttpError(404, 'Mercado não encontrado.');
  const side = req.query.side === 'NO' ? 'NO' : 'YES';
  const shares = Math.max(0, Math.min(100000, Number(req.query.shares) || 0));
  const action = req.query.action === 'SELL' ? 'SELL' : 'BUY';
  const amount = action === 'BUY' ? L.buyCost(m.q_yes, m.q_no, m.b, side, shares) : L.sellValue(m.q_yes, m.q_no, m.b, side, shares);
  res.json({ amount, avgPrice: shares ? amount / shares : 0 });
}));

app.post('/api/markets/:id/trade', auth, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const side = req.body.side === 'NO' ? 'NO' : req.body.side === 'YES' ? 'YES' : null;
  const action = req.body.action === 'SELL' ? 'SELL' : req.body.action === 'BUY' ? 'BUY' : null;
  const shares = Number(req.body.shares);
  if (!side || !action) throw new HttpError(400, 'Ordem inválida.');
  if (!Number.isFinite(shares) || shares <= 0 || shares > 100000) throw new HttpError(400, 'Quantidade inválida.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const mr = await client.query('SELECT * FROM markets WHERE id=$1 FOR UPDATE', [id]);
    const m = mr.rows[0];
    if (!m) throw new HttpError(404, 'Mercado não encontrado.');
    if (m.status !== 'open' || new Date(m.close_at) <= new Date()) throw new HttpError(400, 'Este mercado está encerrado.');
    const ur = await client.query('SELECT balance::float AS balance FROM users WHERE id=$1 FOR UPDATE', [req.user.id]);
    const balance = ur.rows[0].balance;
    const pr = await client.query('SELECT shares, cost_basis::float AS cost_basis FROM positions WHERE user_id=$1 AND market_id=$2 AND side=$3 FOR UPDATE',
      [req.user.id, id, side]);
    const pos = pr.rows[0] || { shares: 0, cost_basis: 0 };

    let qYes = m.q_yes, qNo = m.q_no, amount;
    if (action === 'BUY') {
      amount = L.buyCost(qYes, qNo, m.b, side, shares);
      if (amount > balance + 1e-9) throw new HttpError(400, `Saldo insuficiente. Custo: ${amount.toFixed(2)} Fichas.`);
      side === 'YES' ? qYes += shares : qNo += shares;
      await client.query('UPDATE users SET balance=balance-$1 WHERE id=$2', [amount, req.user.id]);
      await client.query(
        `INSERT INTO positions (user_id, market_id, side, shares, cost_basis) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (user_id, market_id, side) DO UPDATE SET shares=positions.shares+$4, cost_basis=positions.cost_basis+$5`,
        [req.user.id, id, side, shares, amount]);
    } else {
      if (shares > pos.shares + 1e-9) throw new HttpError(400, 'Você não tem contratos suficientes para vender.');
      amount = L.sellValue(qYes, qNo, m.b, side, shares);
      side === 'YES' ? qYes -= shares : qNo -= shares;
      const basisOut = pos.shares > 0 ? pos.cost_basis * (shares / pos.shares) : 0;
      await client.query('UPDATE users SET balance=balance+$1 WHERE id=$2', [amount, req.user.id]);
      await client.query('UPDATE positions SET shares=shares-$1, cost_basis=GREATEST(cost_basis-$2,0) WHERE user_id=$3 AND market_id=$4 AND side=$5',
        [shares, basisOut, req.user.id, id, side]);
    }
    const pAfter = L.priceYes(qYes, qNo, m.b);
    await client.query('UPDATE markets SET q_yes=$1, q_no=$2, volume=volume+$3 WHERE id=$4', [qYes, qNo, amount, id]);
    await client.query('INSERT INTO trades (user_id, market_id, side, action, shares, amount, price_after) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [req.user.id, id, side, action, shares, amount, pAfter]);
    await client.query('INSERT INTO price_history (market_id, p_yes) VALUES ($1,$2)', [id, pAfter]);
    await client.query('COMMIT');
    res.json({ ok: true, amount, yes: Math.round(pAfter * 1000) / 10 });
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally { client.release(); }
}));

// ---------- carteira e ranking ----------
app.get('/api/portfolio', auth, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT p.side, p.shares, p.cost_basis::float AS cost_basis, m.* FROM positions p
     JOIN markets m ON m.id=p.market_id WHERE p.user_id=$1 AND p.shares>0.0001 ORDER BY m.close_at`, [req.user.id]);
  const positions = rows.map(r => {
    const p = L.priceYes(r.q_yes, r.q_no, r.b);
    const price = r.status === 'resolved' ? (r.outcome === r.side ? 1 : 0) : (r.side === 'YES' ? p : 1 - p);
    const value = r.shares * price;
    return { market_id: r.id, title: r.title, status: marketView(r).status, side: r.side, shares: r.shares,
      cost: r.cost_basis, value, pnl: value - r.cost_basis, price: Math.round(price * 1000) / 10 };
  });
  const hist = await pool.query(
    `SELECT t.side, t.action, t.shares, t.amount::float AS amount, t.created_at, m.title, m.id AS market_id
     FROM trades t JOIN markets m ON m.id=t.market_id WHERE t.user_id=$1 ORDER BY t.created_at DESC LIMIT 100`, [req.user.id]);
  const invested = positions.reduce((s, p) => s + p.value, 0);
  res.json({ balance: req.user.balance, invested, total: req.user.balance + invested,
    pnl: req.user.balance + invested - START_BALANCE, positions, history: hist.rows });
}));

app.get('/api/leaderboard', wrap(async (req, res) => {
  const users = (await pool.query('SELECT id, name, balance::float AS balance FROM users')).rows;
  const pos = (await pool.query(
    `SELECT p.user_id, p.side, p.shares, m.q_yes, m.q_no, m.b FROM positions p
     JOIN markets m ON m.id=p.market_id WHERE p.shares>0.0001 AND m.status<>'resolved'`)).rows;
  const val = {};
  for (const r of pos) {
    const p = L.priceYes(r.q_yes, r.q_no, r.b);
    val[r.user_id] = (val[r.user_id] || 0) + r.shares * (r.side === 'YES' ? p : 1 - p);
  }
  const list = users.map(u => ({ name: u.name, total: u.balance + (val[u.id] || 0) }))
    .map(u => ({ ...u, pnl: u.total - START_BALANCE }))
    .sort((a, b) => b.pnl - a.pnl).slice(0, 50);
  res.json(list);
}));

// ---------- admin ----------
app.post('/api/admin/markets', auth, adminOnly, wrap(async (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 200);
  const rules = String(req.body.rules || '').trim().slice(0, 2000);
  const description = String(req.body.description || '').trim().slice(0, 2000);
  const category = CATEGORIES.includes(req.body.category) ? req.body.category : null;
  const closeAt = new Date(req.body.close_at);
  const p = Math.min(97, Math.max(3, Number(req.body.initial) || 50)) / 100;
  const b = Math.min(10000, Math.max(10, Number(req.body.liquidity) || 100));
  if (title.length < 8) throw new HttpError(400, 'Escreva a pergunta do mercado.');
  if (!category) throw new HttpError(400, 'Escolha uma categoria.');
  if (isNaN(closeAt) || closeAt <= new Date()) throw new HttpError(400, 'A data de encerramento precisa ser no futuro.');
  const { qYes, qNo } = L.initialQ(p, b);
  const { rows } = await pool.query(
    `INSERT INTO markets (title, description, rules, category, close_at, q_yes, q_no, b) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [title, description, rules, category, closeAt, qYes, qNo, b]);
  await pool.query('INSERT INTO price_history (market_id, p_yes) VALUES ($1,$2)', [rows[0].id, L.priceYes(qYes, qNo, b)]);
  res.json({ ok: true, id: rows[0].id });
}));

app.post('/api/admin/markets/:id/close', auth, adminOnly, wrap(async (req, res) => {
  const r = await pool.query(`UPDATE markets SET status='closed' WHERE id=$1 AND status='open'`, [parseInt(req.params.id, 10)]);
  if (!r.rowCount) throw new HttpError(400, 'Mercado não está aberto.');
  res.json({ ok: true });
}));

app.post('/api/admin/markets/:id/resolve', auth, adminOnly, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const outcome = req.body.outcome === 'YES' ? 'YES' : req.body.outcome === 'NO' ? 'NO' : null;
  if (!outcome) throw new HttpError(400, 'Escolha SIM ou NÃO.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const m = (await client.query('SELECT * FROM markets WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!m) throw new HttpError(404, 'Mercado não encontrado.');
    if (m.status === 'resolved') throw new HttpError(400, 'Mercado já resolvido.');
    const winners = (await client.query('SELECT user_id, shares FROM positions WHERE market_id=$1 AND side=$2 AND shares>0.0001', [id, outcome])).rows;
    let paid = 0;
    for (const w of winners) {
      await client.query('UPDATE users SET balance=balance+$1 WHERE id=$2', [w.shares, w.user_id]);
      await client.query(`INSERT INTO trades (user_id, market_id, side, action, shares, amount, price_after) VALUES ($1,$2,$3,'PAYOUT',$4,$5,$6)`,
        [w.user_id, id, outcome, w.shares, w.shares, outcome === 'YES' ? 1 : 0]);
      paid += w.shares;
    }
    // Posições encerradas: o valor já foi pago (vencedores) ou zerado (perdedores)
    await client.query('UPDATE positions SET shares=0, cost_basis=0 WHERE market_id=$1', [id]);
    const final = outcome === 'YES' ? 1 : 0;
    await client.query(`UPDATE markets SET status='resolved', outcome=$1, resolved_at=NOW() WHERE id=$2`, [outcome, id]);
    await client.query('INSERT INTO price_history (market_id, p_yes) VALUES ($1,$2)', [id, final]);
    await client.query('COMMIT');
    res.json({ ok: true, winners: winners.length, paid });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

// ---------- erros e SPA ----------
app.use('/api', (req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));
app.get('/{*splat}', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.use((err, req, res, next) => {
  if (!err.status) console.error(err);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Erro interno. Tente novamente.' });
});

init().then(() => app.listen(PORT, () => console.log(`Palpita rodando na porta ${PORT}`)))
  .catch(e => { console.error('Falha ao iniciar:', e); process.exit(1); });
