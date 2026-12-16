const express = require('express');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const { pool, init } = require('./db');
const engine = require('./engine');
const U = require('./units');
const bot = require('./bot');
const settings = require('./settings');
const incentives = require('./incentives');
const kalshi = require('./kalshi');

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-troque-em-producao';
const ADMIN_EMAILS = (process.env.ADMIN_EMAIL || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
// Site fechado (padrão): tudo pede login e só se cadastra quem está na lista de convidados.
// Para abrir ao público, defina PUBLIC_SITE=true no Railway.
const PUBLIC_SITE = process.env.PUBLIC_SITE === 'true';
const ENV_ALLOWED = (process.env.ALLOWED_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
const IS_PROD = process.env.NODE_ENV === 'production';
const BOT_ENABLED = process.env.BOT_ENABLED !== 'false';
// v4.4: o robô e o formador de combos só agem se o admin ligar (Painel → Parâmetros). Padrão: desligados.
const BOT_ON = () => BOT_ENABLED && !!settings.get('bot_enabled');
const COMBO_BOT_ON = () => !!settings.get('combo_bot_enabled');
// Parâmetros editáveis no painel (v4.0): bônus, Fichas iniciais, rendimento, combos e prazos ficam em settings.js
const P = key => settings.get(key);
const fichas = c => (c / 100).toLocaleString('pt-BR', { maximumFractionDigits: 2 });
const welcomeText = () => `Bem-vindo ao Palpita! Você recebeu ${fichas(P('start_balance'))} Fichas para começar.`;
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
  if (!PUBLIC_SITE) res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
});
app.get('/robots.txt', (req, res) => res.type('text/plain').send(PUBLIC_SITE ? 'User-agent: *\nAllow: /\n' : 'User-agent: *\nDisallow: /\n'));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/vendor/chart.js', (req, res) => res.sendFile(path.join(__dirname, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js')));

// ---------- utilitários ----------
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const int = v => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };
// Número decimal (quantidade com até 2 casas, preço com até 1 casa). Aceita vírgula. Vazio → null.
const num = v => { if (v === undefined || v === null || v === '') return null; const n = Number(String(v).replace(',', '.')); return Number.isFinite(n) ? n : NaN; };

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const r = await fn(client); await client.query('COMMIT'); return r; }
  catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

// Site fechado: só estas rotas funcionam sem login.
const OPEN_ROUTES = new Set(['/register', '/login', '/login/code', '/login/code/resend', '/logout', '/me', '/config',
  '/password/forgot', '/password/reset', '/auth/providers', '/auth/google', '/auth/google/callback']);
app.use('/api', wrap(async (req, res, next) => {
  if (PUBLIC_SITE || OPEN_ROUTES.has(req.path)) return next();
  if (!(await currentUser(req))) throw new HttpError(401, 'Faça login para continuar.');
  next();
}));
async function signupAllowlist() {
  const r = (await pool.query("SELECT value FROM meta WHERE key='signup_allowlist'")).rows[0];
  let list = [];
  try { list = r ? JSON.parse(r.value) : []; } catch { list = []; }
  return [...new Set([...list, ...ENV_ALLOWED])];
}
async function canSignUp(email) {
  if (PUBLIC_SITE || ADMIN_EMAILS.includes(email)) return true;
  if ((await signupAllowlist()).includes(email)) return true;
  // v4.5: convite feito por outra pessoa (indicação)
  return (await pool.query('SELECT 1 FROM invites WHERE email=$1', [email])).rowCount > 0;
}
// v4.5: quem convidou esta pessoa (indicação). Fica gravado na conta nova.
async function inviterOf(email) {
  const r = (await pool.query('SELECT inviter_id FROM invites WHERE email=$1', [email])).rows[0];
  return r ? r.inviter_id : null;
}

// ---------- tempo real (Server-Sent Events) ----------
const streams = new Set();
const broadcastHooks = []; // v4.5: o WebSocket no formato da Kalshi também escuta as mudanças
function broadcast(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  for (const res of streams) res.write(msg);
  for (const h of broadcastHooks) Promise.resolve(h(data)).catch(() => {});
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
  const { rows } = await pool.query('SELECT id, name, email, balance, is_admin, is_bot, email_verified, google_sub, avatar_url, password_hash FROM users WHERE id=$1', [uid]);
  const u = rows[0];
  return u && !u.is_bot ? u : null;
}
// Como na Kalshi: quem se cadastra por e-mail precisa confirmar o código antes de negociar.
const UNVERIFIED_ALLOWED = ['/api/email/', '/api/logout', '/api/notifications/read', '/api/watchlist/'];
const auth = wrap(async (req, res, next) => {
  req.user = await currentUser(req);
  if (!req.user) throw new HttpError(401, 'Faça login para continuar.');
  if (!req.user.email_verified && req.method !== 'GET' && !UNVERIFIED_ALLOWED.some(p => req.path.startsWith(p)))
    throw new HttpError(403, 'Confirme seu e-mail para continuar. Enviamos um código de 6 dígitos para a sua caixa de entrada.');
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
  if (!(await canSignUp(email))) throw new HttpError(403, 'O Palpita está fechado para convidados. Peça um convite à administração.');
  const hash = await bcrypt.hash(password, 10);
  try {
    // Sem e-mail configurado não há como mandar o código: a conta já nasce confirmada.
    const needsCode = MAIL_ON();
    const { rows } = await pool.query(
      'INSERT INTO users (name, email, password_hash, balance, start_balance, is_admin, email_verified, referred_by) VALUES ($1,$2,$3,$4,$4,$5,$6,$7) RETURNING id',
      [name, email, hash, P('start_balance'), ADMIN_EMAILS.includes(email), !needsCode, await inviterOf(email)]);
    await pool.query('INSERT INTO notifications (user_id, text, link) VALUES ($1,$2,$3)', [rows[0].id, welcomeText(), '#/']);
    setSession(res, rows[0]);
    const out = { ok: true, verify: needsCode };
    if (needsCode) {
      const r = await sendVerifyCode({ id: rows[0].id, email, name });
      if (process.env.NODE_ENV === 'test') out.devCode = r.code; // só nos testes automáticos
    }
    res.json(out);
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
  if (u && NO_PASSWORD(u.password_hash))
    throw new HttpError(401, 'Esta conta entra pelo Google. Clique em "Continuar com Google" (ou use "Esqueci minha senha" para criar uma senha).');
  if (!u || !(await bcrypt.compare(String(req.body.password || ''), u.password_hash))) throw new HttpError(401, 'E-mail ou senha incorretos.');
  if (ADMIN_EMAILS.includes(email) && !u.is_admin) await pool.query('UPDATE users SET is_admin=TRUE WHERE id=$1', [u.id]);
  // Como na Kalshi: com e-mail e senha, além da senha é preciso o código enviado ao e-mail
  // (a não ser que este aparelho tenha sido marcado como confiável nos últimos 30 dias).
  if (MAIL_ON() && u.email_verified && !trustedDevice(req, u.id)) {
    const r = await sendVerifyCode(u, 'login');
    res.cookie('mfa', jwt.sign({ uid: u.id, p: 'mfa' }, JWT_SECRET, { expiresIn: '15m' }),
      { httpOnly: true, sameSite: 'lax', secure: IS_PROD, maxAge: 15 * 60 * 1000 });
    const out = { ok: true, mfa: true, email: maskEmail(u.email) };
    if (process.env.NODE_ENV === 'test') out.devCode = r.code;
    return res.json(out);
  }
  setSession(res, u);
  res.json({ ok: true });
}));

// ---------- código de segurança no login ----------
const NO_PASSWORD = h => /^(google|oauth):/.test(h || '');
function maskEmail(e) { const [a, d] = String(e).split('@'); return (a.length <= 2 ? a[0] + '*' : a.slice(0, 2) + '*'.repeat(Math.min(a.length - 2, 6))) + '@' + d; }
function trustedDevice(req, uid) {
  try { const t = jwt.verify(req.cookies.trusted || '', JWT_SECRET); return t.p === 'trust' && t.uid === uid; } catch { return false; }
}
async function mfaUser(req) {
  let uid = null;
  try { const t = jwt.verify(req.cookies.mfa || '', JWT_SECRET); if (t.p === 'mfa') uid = t.uid; } catch { uid = null; }
  if (!uid) throw new HttpError(401, 'A etapa de login expirou. Digite seu e-mail e senha de novo.');
  return (await pool.query('SELECT * FROM users WHERE id=$1 AND is_bot=FALSE', [uid])).rows[0];
}
app.post('/api/login/code', wrap(async (req, res) => {
  rateLimit(req);
  const u = await mfaUser(req);
  const code = String(req.body.code || '').replace(/\D/g, '');
  if (!u.email_code_hash || new Date(u.email_code_expires) <= new Date()) throw new HttpError(400, 'O código venceu. Peça um novo.');
  if (u.email_code_attempts >= 5) throw new HttpError(429, 'Muitas tentativas erradas. Peça um novo código.');
  if (codeHash(u.id, code) !== u.email_code_hash) {
    await pool.query('UPDATE users SET email_code_attempts=email_code_attempts+1 WHERE id=$1', [u.id]);
    throw new HttpError(400, 'Código incorreto. Confira o e-mail e tente de novo.');
  }
  await pool.query('UPDATE users SET email_code_hash=NULL, email_code_expires=NULL WHERE id=$1', [u.id]);
  res.clearCookie('mfa');
  if (req.body.remember) res.cookie('trusted', jwt.sign({ uid: u.id, p: 'trust' }, JWT_SECRET, { expiresIn: '30d' }),
    { httpOnly: true, sameSite: 'lax', secure: IS_PROD, maxAge: 30 * 24 * 3600 * 1000 });
  setSession(res, u);
  res.json({ ok: true });
}));
app.post('/api/login/code/resend', wrap(async (req, res) => {
  rateLimit(req);
  const u = await mfaUser(req);
  if (u.email_code_sent_at && Date.now() - new Date(u.email_code_sent_at).getTime() < 60000)
    throw new HttpError(429, 'Aguarde 1 minuto para pedir outro código.');
  const r = await sendVerifyCode(u, 'login');
  const out = { ok: true, sent: r.sent };
  if (process.env.NODE_ENV === 'test') out.devCode = r.code;
  res.json(out);
}));

app.post('/api/logout', (req, res) => { res.clearCookie('session'); res.json({ ok: true }); });

// ---------- confirmação de e-mail por código ----------
app.post('/api/email/verify', auth, wrap(async (req, res) => {
  const u = (await pool.query('SELECT * FROM users WHERE id=$1', [req.user.id])).rows[0];
  if (u.email_verified) return res.json({ ok: true, already: true });
  const code = String(req.body.code || '').replace(/\D/g, '');
  if (!u.email_code_hash || new Date(u.email_code_expires) <= new Date()) throw new HttpError(400, 'O código venceu. Peça um novo.');
  if (u.email_code_attempts >= 5) throw new HttpError(429, 'Muitas tentativas erradas. Peça um novo código.');
  if (codeHash(u.id, code) !== u.email_code_hash) {
    await pool.query('UPDATE users SET email_code_attempts=email_code_attempts+1 WHERE id=$1', [u.id]);
    throw new HttpError(400, 'Código incorreto. Confira o e-mail e tente de novo.');
  }
  await pool.query('UPDATE users SET email_verified=TRUE, email_code_hash=NULL, email_code_expires=NULL WHERE id=$1', [u.id]);
  res.json({ ok: true });
}));
app.post('/api/email/resend', auth, wrap(async (req, res) => {
  const u = (await pool.query('SELECT * FROM users WHERE id=$1', [req.user.id])).rows[0];
  if (u.email_verified) return res.json({ ok: true, already: true });
  if (u.email_code_sent_at && Date.now() - new Date(u.email_code_sent_at).getTime() < 60000)
    throw new HttpError(429, 'Aguarde 1 minuto para pedir outro código.');
  const r = await sendVerifyCode(u);
  const out = { ok: true, sent: r.sent };
  if (process.env.NODE_ENV === 'test') out.devCode = r.code;
  res.json(out);
}));

// ---------- entrar com Google (OpenID Connect, fluxo pelo servidor) ----------
const GOOGLE_ID = process.env.GOOGLE_CLIENT_ID || '', GOOGLE_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const googleRedirect = req => `${baseUrl(req)}/api/auth/google/callback`;
app.get('/api/auth/providers', (req, res) => res.json({ google: !!(GOOGLE_ID && GOOGLE_SECRET), email_code: MAIL_ON() }));
app.get('/api/auth/google', (req, res) => {
  if (!GOOGLE_ID || !GOOGLE_SECRET) return res.redirect('/#/entrar?erro=google_off');
  const state = crypto.randomBytes(16).toString('hex');
  res.cookie('g_state', state, { httpOnly: true, sameSite: 'lax', secure: IS_PROD, maxAge: 10 * 60 * 1000 });
  const back = typeof req.query.voltar === 'string' && req.query.voltar.startsWith('#/') ? req.query.voltar.slice(0, 200) : '#/';
  res.cookie('g_back', back, { httpOnly: true, sameSite: 'lax', secure: IS_PROD, maxAge: 10 * 60 * 1000 });
  const q = new URLSearchParams({ client_id: GOOGLE_ID, redirect_uri: googleRedirect(req), response_type: 'code',
    scope: 'openid email profile', state, prompt: 'select_account' });
  res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + q);
});
app.get('/api/auth/google/callback', wrap(async (req, res) => {
  const fail = why => { res.clearCookie('g_state'); return res.redirect('/#/entrar?erro=' + why); };
  if (!GOOGLE_ID || !GOOGLE_SECRET) return fail('google_off');
  if (req.query.error) return fail('google_cancelado');
  if (!req.query.state || req.query.state !== req.cookies.g_state) return fail('google_estado');
  // Troca o código direto com o Google (canal HTTPS + segredo do cliente), como manda a documentação do Google.
  const tr = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code: String(req.query.code || ''), client_id: GOOGLE_ID, client_secret: GOOGLE_SECRET,
      redirect_uri: googleRedirect(req), grant_type: 'authorization_code' }),
  });
  if (!tr.ok) { console.error('Google token:', tr.status, await tr.text().catch(() => '')); return fail('google_falhou'); }
  const claims = jwt.decode((await tr.json()).id_token) || {};
  const okIss = ['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss);
  if (!okIss || claims.aud !== GOOGLE_ID || !claims.sub || Number(claims.exp) * 1000 < Date.now()) return fail('google_falhou');
  if (!claims.email || !(claims.email_verified === true || claims.email_verified === 'true')) return fail('google_email');
  const u = await oauthUser('google_sub', claims.sub, claims.email, claims.name, claims.picture);
  if (!u) return fail('google_convite');
  setSession(res, u);
  const back = typeof req.cookies.g_back === 'string' && req.cookies.g_back.startsWith('#/') ? req.cookies.g_back : '#/';
  res.clearCookie('g_state'); res.clearCookie('g_back');
  res.redirect('/' + back);
}));

// Encontra ou cria a conta de quem entrou pelo Google.
// O Google já confirmou o e-mail, então a conta nasce confirmada (como na Kalshi).
async function oauthUser(col, sub, emailRaw, nameRaw, picture) {
  if (col !== 'google_sub') throw new Error('coluna inválida');
  const email = String(emailRaw).toLowerCase(), name = String(nameRaw || email.split('@')[0]).trim().slice(0, 60) || 'Palpiteiro';
  let u = (await pool.query(`SELECT * FROM users WHERE ${col}=$1 AND is_bot=FALSE`, [sub])).rows[0];
  if (!u) {
    u = (await pool.query('SELECT * FROM users WHERE email=$1 AND is_bot=FALSE', [email])).rows[0];
    if (u) {
      // Conta que já existia com esse e-mail: liga ao provedor e marca o e-mail como confirmado
      u = (await pool.query(`UPDATE users SET ${col}=$2, email_verified=TRUE, avatar_url=COALESCE(avatar_url,$3) WHERE id=$1 RETURNING *`,
        [u.id, sub, picture || null])).rows[0];
    } else {
      if (!(await canSignUp(email))) return null; // site fechado: Google não cria conta de quem não foi convidado
      u = (await pool.query(
        `INSERT INTO users (name, email, password_hash, balance, start_balance, is_admin, email_verified, ${col}, avatar_url, referred_by)
         VALUES ($1,$2,$3,$4,$4,$5,TRUE,$6,$7,$8) RETURNING *`,
        [name, email, 'oauth:' + crypto.randomBytes(16).toString('hex'), P('start_balance'), ADMIN_EMAILS.includes(email), sub, picture || null, await inviterOf(email)])).rows[0];
      await pool.query('INSERT INTO notifications (user_id, text, link) VALUES ($1,$2,$3)', [u.id, welcomeText(), '#/']);
    }
  }
  if (ADMIN_EMAILS.includes(email) && !u.is_admin) await pool.query('UPDATE users SET is_admin=TRUE WHERE id=$1', [u.id]);
  return u;
}


app.get('/api/me', wrap(async (req, res) => {
  const u = await currentUser(req);
  const exchange = await engine.exchangeStatus(pool);
  if (!u) return res.json({ user: null, exchange, private: !PUBLIC_SITE });
  const n = await pool.query('SELECT COUNT(*)::int AS n FROM notifications WHERE user_id=$1 AND read=FALSE', [u.id]);
  const r = await pool.query(`SELECT COALESCE(SUM(reserved),0)::bigint AS r FROM orders WHERE user_id=$1 AND status='open'`, [u.id]);
  const bonus = (await pool.query(`SELECT (last_bonus_on IS NULL OR last_bonus_on < (NOW() AT TIME ZONE 'America/Sao_Paulo')::date) AS ok FROM users WHERE id=$1`, [u.id])).rows[0].ok;
  res.json({ user: { id: u.id, name: u.name, email: u.email, balance: u.balance, reserved: r.rows[0].r, is_admin: u.is_admin, unread: n.rows[0].n, bonus_available: bonus,
    email_verified: u.email_verified, google: !!u.google_sub, avatar_url: u.avatar_url, has_password: !NO_PASSWORD(u.password_hash) }, exchange, private: !PUBLIC_SITE });
}));

// ---------- bônus diário ----------
app.post('/api/bonus', auth, wrap(async (req, res) => {
  const r = await pool.query(
    `UPDATE users SET balance=balance+$2, bonus_total=bonus_total+$2, last_bonus_on=(NOW() AT TIME ZONE 'America/Sao_Paulo')::date
     WHERE id=$1 AND (last_bonus_on IS NULL OR last_bonus_on < (NOW() AT TIME ZONE 'America/Sao_Paulo')::date) RETURNING balance`,
    [req.user.id, P('daily_bonus')]);
  if (!r.rowCount) throw new HttpError(400, 'Você já pegou o bônus de hoje. Volte amanhã!');
  res.json({ ok: true, amount: P('daily_bonus'), balance: r.rows[0].balance });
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
const MAIL_ON = () => !!(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
async function sendMail(to, subject, html) {
  if (!MAIL_ON()) return false;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'User-Agent': 'palpita/3.9' },
    body: JSON.stringify({ from: process.env.MAIL_FROM, to: [to], subject, html }),
  });
  if (!r.ok) console.error('Resend:', r.status, await r.text().catch(() => ''));
  return r.ok;
}
const codeHash = (userId, code) => hashKey(`${userId}:${code}:${JWT_SECRET}`);
// Gera e envia o código de confirmação (6 dígitos, vale 15 minutos, no máximo 5 tentativas)
async function sendVerifyCode(user, purpose = 'verify') {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await pool.query(`UPDATE users SET email_code_hash=$2, email_code_expires=NOW() + INTERVAL '15 minutes', email_code_attempts=0,
    email_code_sent_at=NOW() WHERE id=$1`, [user.id, codeHash(user.id, code)]);
  const login = purpose === 'login';
  const sent = await sendMail(user.email, login ? `Palpita — código de acesso: ${code}` : `Palpita — seu código: ${code}`,
    `<p>Olá, ${String(user.name).replace(/[<>&]/g, '')}!</p><p>${login ? 'Alguém (esperamos que você) digitou sua senha no Palpita. Para entrar, use o código' : 'Seu código de confirmação do Palpita é'}:</p>
     <p style="font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p><p>Ele vale por 15 minutos. ${login ? 'Se não foi você, troque sua senha agora em "Esqueci minha senha".' : 'Se não foi você, ignore este e-mail.'}</p>`)
    .catch(e => { console.error('E-mail:', e.message); return false; });
  return { sent, code };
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
  res.json({ ok: true, email_enabled: MAIL_ON() });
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
    await client.query('UPDATE users SET password_hash=$2, email_verified=TRUE WHERE id=$1', [t.user_id, hash]); // o link veio por e-mail: confirma o e-mail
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
  const ask = book.no[0] ? U.comp(book.no[0].price) : null;    // melhor venda de SIM (= 100 − melhor compra de NÃO)
  return { bid, ask };
}
function marketStatus(m) {
  if (m.status === 'open' && new Date(m.close_at) <= new Date()) return 'closed';
  return m.status;
}
function chance(m, bid, ask) {
  if (['settled', 'determined', 'disputed', 'amended'].includes(m.status)) return m.yes_payout ?? (m.outcome === 'YES' ? 100 : 0);
  if (bid != null && ask != null && ask - bid <= 10) return U.p1((bid + ask) / 2);
  return m.last_price ?? m.initial_price;
}
async function booksFor(ids) {
  const map = new Map(ids.map(id => [id, { yes: [], no: [] }]));
  if (!ids.length) return map;
  const { rows } = await pool.query(
    `SELECT market_id, side, price, SUM(remaining)::float8 AS qty FROM orders WHERE market_id = ANY($1) AND status='open'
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
    taker_fee_rate: m.taker_fee_rate, maker_fee_rate: m.maker_fee_rate, max_loss_limit: m.max_loss_limit,
    recurrence: m.recurrence, settled_at: m.settled_at,
    kind: m.kind || 'binary', floor_value: m.floor_value, cap_value: m.cap_value, unit: m.unit || '',
    settle_value: m.settle_value, yes_payout: m.yes_payout, settlement_floor: m.settlement_floor || 0, determined_at: m.determined_at, settle_after: m.settle_after,
    price_structure: U.structureOf(m), fractional: m.fractional !== false, tick: U.minTick(U.structureOf(m)),
    price_ranges: U.STRUCTURES[U.structureOf(m)].bands.map(([start, end, step]) => ({ start, end, step })),
  };
}

app.get('/api/categories', (req, res) => res.json(CATEGORIES));
// Parâmetros públicos (os textos do site usam estes valores, não números fixos)
app.get('/api/config', (req, res) => res.json({ start_balance: P('start_balance'), daily_bonus: P('daily_bonus'), bot_enabled: BOT_ON(), combo_bot_enabled: COMBO_BOT_ON(), interest_enabled: !!P('interest_enabled'), interest_apy: P('interest_apy'),
  interest_min_avg: P('interest_min_avg'), default_max_loss: P('default_max_loss'), settlement_timer_seconds: P('settlement_timer_seconds'),
  lip_enabled: !!P('lip_enabled'), referral_enabled: !!P('referral_enabled'), referral_share_pct: P('referral_share_pct'), referral_days: P('referral_days') }));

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
      series_id: e.series_id, fee_type_override: e.fee_type_override, fee_multiplier_override: e.fee_multiplier_override,
      watched: watched.has(e.id), description: e.description,
      markets: ms.sort((a, b) => e.mutually_exclusive ? b.chance - a.chance : 0) };
  }).filter(e => e.markets.length);
  out.sort((a, b) => (b.open - a.open) || (b.volume - a.volume) || (a.id - b.id));
  res.json(out);
}));

// ---------- séries e taxas (API no formato da Kalshi) ----------
const seriesView = s => ({ id: s.id, ticker: s.ticker, title: s.title, category: s.category, fee_type: s.fee_type,
  fee_multiplier: Number(s.fee_multiplier), ...engine.feeRates(s.fee_type, s.fee_multiplier), events: s.events ?? undefined });
app.get('/api/series', wrap(async (req, res) => {
  const rows = (await pool.query(`SELECT s.*, (SELECT COUNT(*)::int FROM events e WHERE e.series_id=s.id) AS events FROM series s ORDER BY s.title`)).rows;
  res.json({ series: rows.map(seriesView), fee_types: engine.FEE_TYPES.map(t => ({ id: t, label: engine.FEE_TYPE_LABEL[t] })) });
}));
app.get('/api/series/fee_changes', wrap(async (req, res) => {
  const hist = req.query.show_historical === 'true';
  const rows = (await pool.query(
    `SELECT c.id, s.ticker AS series_ticker, c.fee_type, c.fee_multiplier, c.scheduled_at AS scheduled_ts, c.applied_at, c.cancelled
     FROM fee_changes c JOIN series s ON s.id=c.series_id
     WHERE ($1::text IS NULL OR s.ticker=$1) AND ($2 OR (c.applied_at IS NULL AND c.cancelled=FALSE)) ORDER BY c.scheduled_at DESC, c.id DESC LIMIT 200`,
    [req.query.series_ticker || null, hist])).rows;
  res.json({ series_fee_change_arr: rows });
}));
app.get('/api/series/:ticker', wrap(async (req, res) => {
  const s = (await pool.query('SELECT * FROM series WHERE ticker=$1', [String(req.params.ticker).toUpperCase()])).rows[0];
  if (!s) throw new HttpError(404, 'Série não encontrada.');
  const events = (await pool.query('SELECT id, title, fee_type_override, fee_multiplier_override FROM events WHERE series_id=$1 ORDER BY id DESC LIMIT 200', [s.id])).rows;
  res.json({ series: seriesView(s), events });
}));
app.get('/api/events/fee_changes', wrap(async (req, res) => {
  const hist = req.query.show_historical === 'true';
  const rows = (await pool.query(
    `SELECT c.id, c.event_id, e.title AS event_title, s.ticker AS series_ticker, c.fee_type AS fee_type_override,
       c.fee_multiplier AS fee_multiplier_override, c.scheduled_at AS scheduled_ts, c.applied_at, c.cancelled
     FROM fee_changes c JOIN events e ON e.id=c.event_id LEFT JOIN series s ON s.id=e.series_id
     WHERE ($1 OR (c.applied_at IS NULL AND c.cancelled=FALSE)) ORDER BY c.scheduled_at DESC, c.id DESC LIMIT 200`, [hist])).rows;
  res.json({ event_fee_changes: rows });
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
    orders = (await pool.query(`SELECT id, side, price, qty, remaining, type, tif, expires_at, post_only, client_order_id, created_at FROM orders WHERE user_id=$1 AND market_id=$2 AND status='open' ORDER BY id DESC`, [user.id, m.id])).rows;
  }
  const watched = user ? (await pool.query('SELECT 1 FROM watchlist WHERE user_id=$1 AND event_id=$2', [user.id, e.id])).rowCount > 0 : false;
  const fee = await engine.eventFee(pool, e.id);
  const upcoming = (await pool.query(
    `SELECT id, series_id, event_id, fee_type, fee_multiplier, scheduled_at FROM fee_changes
     WHERE applied_at IS NULL AND cancelled=FALSE AND (event_id=$1 OR series_id=$2) ORDER BY scheduled_at`, [e.id, e.series_id])).rows;
  res.json({ event: e, market: marketView(m, book), fee, fee_changes: upcoming.map(c => ({ ...c, ...(c.fee_type || c.fee_multiplier != null ? engine.feeRates(c.fee_type || fee?.type || 'quadratic', c.fee_multiplier ?? fee?.mult ?? 1) : {}) })), book, history: history.map(h => ({ t: h.created_at, p: h.price })),
    trades, siblings, position, orders, watched });
}));

app.get('/api/markets/:id/book', wrap(async (req, res) => res.json(await engine.orderBook(pool, int(req.params.id)))));

app.get('/api/markets/:id/quote', wrap(async (req, res) => {
  const user = await currentUser(req);
  let side = req.query.side === 'NO' ? 'NO' : 'YES';
  let price = num(req.query.price);
  if (req.query.action === 'SELL') { side = side === 'YES' ? 'NO' : 'YES'; if (price != null && !isNaN(price)) price = U.comp(price); }
  const q = await engine.quote(pool, { userId: user?.id, marketId: int(req.params.id), side, price, qty: req.query.qty,
    type: req.query.type === 'market' ? 'market' : 'limit' });
  res.json(q);
}));

// ---------- ordens ----------
const botTimers = new Map();
function scheduleBot(marketId) {
  if (!BOT_ON() || botTimers.has(marketId)) return;
  botTimers.set(marketId, setTimeout(async () => {
    botTimers.delete(marketId);
    const id = await bot.botId(pool);
    if (id) { await bot.refreshMarket(pool, marketId, id); broadcast({ type: 'market', id: marketId }); }
  }, 3000));
}

// Coloca uma ordem a partir do corpo da requisição (mesmos campos da API da Kalshi). Usado na ordem única e no lote.
async function placeFromBody(userId, b) {
  const marketId = int(b.marketId ?? b.market_id);
  let side = b.side === 'NO' ? 'NO' : b.side === 'YES' ? 'YES' : null;
  const action = b.action === 'SELL' ? 'SELL' : 'BUY';
  const type = b.type === 'market' ? 'market' : 'limit';
  let price = num(b.price);
  const qty = num(b.qty);
  if (!side) throw new HttpError(400, 'Escolha Sim ou Não.');
  const result = await tx(async client => {
    if (action === 'SELL') {
      // Vender SIM a p = comprar NÃO a (100 − p). Só pode vender o que tem (e não está comprometido em outras vendas).
      const pos = (await client.query('SELECT yes_qty, no_qty FROM positions WHERE user_id=$1 AND market_id=$2', [userId, marketId])).rows[0];
      const held = pos ? (side === 'YES' ? pos.yes_qty : pos.no_qty) : 0;
      const committed = (await client.query(
        `SELECT COALESCE(SUM(covered_remaining),0)::float8 AS c FROM orders WHERE user_id=$1 AND market_id=$2 AND side=$3 AND status='open'`,
        [userId, marketId, side === 'YES' ? 'NO' : 'YES'])).rows[0].c;
      const can = Math.max(0, U.q2(held - committed));
      if (!qty || (qty > can + 1e-9 && !b.reduce_only)) throw new HttpError(400, `Você pode vender no máximo ${U.br(can)} contratos de ${side === 'YES' ? 'Sim' : 'Não'}.`);
      side = side === 'YES' ? 'NO' : 'YES';
      if (price != null && !isNaN(price)) price = U.comp(price);
    }
    return engine.placeOrder(client, { userId, marketId, side, price, qty, type,
      tif: b.tif, expiresAt: b.expires_at || null, postOnly: b.post_only, reduceOnly: b.reduce_only,
      maxCost: b.max_cost, clientOrderId: b.client_order_id, stp: b.stp, cancelOnPause: b.cancel_on_pause,
      orderGroupId: b.order_group_id });
  });
  broadcast({ type: 'market', id: marketId });
  if (result.filled > 0) scheduleBot(marketId);
  return result;
}

app.post('/api/orders', auth, wrap(async (req, res) => res.json(await placeFromBody(req.user.id, req.body))));

// Ordens em lote (como o "batch create orders" da Kalshi): cada ordem tem o próprio resultado; uma que falha não desfaz as outras.
const BATCH_MAX = 20;
app.post('/api/orders/batched', auth, wrap(async (req, res) => {
  const list = req.body.orders;
  if (!Array.isArray(list) || !list.length) throw new HttpError(400, 'Envie a lista "orders".');
  if (list.length > BATCH_MAX) throw new HttpError(400, `No máximo ${BATCH_MAX} ordens por lote.`);
  const out = [];
  for (const b of list) {
    try { out.push(await placeFromBody(req.user.id, b || {})); }
    catch (e) {
      if (!(e instanceof HttpError) && !(e instanceof engine.TradeError)) throw e;
      out.push({ error: e.message, client_order_id: b?.client_order_id ?? null });
    }
  }
  res.status(201).json({ orders: out });
}));
app.delete('/api/orders/batched', auth, wrap(async (req, res) => {
  const ids = req.body.ids;
  if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, 'Envie a lista "ids".');
  if (ids.length > BATCH_MAX) throw new HttpError(400, `No máximo ${BATCH_MAX} ordens por lote.`);
  const out = [];
  for (const raw of ids) {
    const id = int(raw);
    try {
      const o = await tx(client => engine.cancelOrder(client, id, req.user.id));
      broadcast({ type: 'market', id: o.market_id }); out.push({ order_id: id, ok: true });
    } catch (e) {
      if (!(e instanceof HttpError) && !(e instanceof engine.TradeError)) throw e;
      out.push({ order_id: id, error: e.message });
    }
  }
  res.json({ orders: out });
}));

// Grupos de ordens (como na Kalshi): limite de contratos executados em 15 segundos para um conjunto de ordens.
app.post('/api/order_groups', auth, wrap(async (req, res) =>
  res.status(201).json(await tx(c => engine.orderGroupAction(c, 'create', req.user.id, null, req.body.contracts_limit)))));
app.get('/api/order_groups', auth, wrap(async (req, res) => {
  const ids = (await pool.query('SELECT id FROM order_groups WHERE user_id=$1 ORDER BY id DESC LIMIT 100', [req.user.id])).rows;
  res.json({ order_groups: await Promise.all(ids.map(r => engine.orderGroupView(pool, r.id))) });
}));
app.get('/api/order_groups/:id', auth, wrap(async (req, res) => {
  const g = (await pool.query('SELECT id FROM order_groups WHERE id=$1 AND user_id=$2', [int(req.params.id), req.user.id])).rows[0];
  if (!g) throw new HttpError(404, 'Grupo de ordens não encontrado.');
  res.json(await engine.orderGroupView(pool, g.id));
}));
for (const action of ['trigger', 'reset', 'limit']) {
  app.put(`/api/order_groups/:id/${action}`, auth, wrap(async (req, res) => {
    const r = await tx(c => engine.orderGroupAction(c, action, req.user.id, int(req.params.id), req.body.contracts_limit));
    broadcast({ type: 'events' }); res.json(r);
  }));
}
app.delete('/api/order_groups/:id', auth, wrap(async (req, res) => {
  const r = await tx(c => engine.orderGroupAction(c, 'delete', req.user.id, int(req.params.id)));
  broadcast({ type: 'events' }); res.json(r);
}));

app.get('/api/orders', auth, wrap(async (req, res) => {
  const status = ['open', 'filled', 'cancelled'].includes(req.query.status) ? req.query.status : 'open';
  const { rows } = await pool.query(
    `SELECT o.id, o.market_id, o.side, o.price, o.qty, o.remaining, o.type, o.tif, o.expires_at, o.post_only, o.reduce_only, o.client_order_id,
       o.stp, o.cancel_reason, o.order_group_id, o.fee_charged, o.status, o.created_at, m.title, e.title AS event_title
     FROM orders o JOIN markets m ON m.id=o.market_id JOIN events e ON e.id=m.event_id
     WHERE o.user_id=$1 AND o.status=$2 ORDER BY o.id DESC LIMIT 200`, [req.user.id, status]);
  res.json(rows);
}));

app.post('/api/orders/:id/amend', auth, wrap(async (req, res) => {
  const r = await tx(client => engine.amendOrder(client, int(req.params.id), req.user.id, { price: req.body.price, qty: req.body.qty }));
  const mid = (await pool.query('SELECT market_id FROM orders WHERE id=$1', [int(req.params.id)])).rows[0]?.market_id;
  if (mid) broadcast({ type: 'market', id: mid });
  res.json(r);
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
    const fl = side === 'YES' && mv.kind === 'scalar' ? (mv.settlement_floor || 0) : 0; // piso já pago ao dono do Sim
    const price = side === 'YES' ? Math.max(0, U.p1(mv.chance - fl)) : U.comp(mv.chance);
    const value = U.costDown(qty, price);
    return { market_id: p.market_id, event_id: p.event_id, title: p.title, event_title: p.event_title, status: mv.status,
      side, qty, cost, avg: cost / qty, price, value, pnl: value - cost, payout: U.costDown(qty, 100 - fl) };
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
  const combos = await combosWithValue(req.user.id);
  const comboValue = combos.filter(c => c.status === 'open').reduce((s, c) => s + c.value, 0);
  const invested = positions.reduce((s, p) => s + p.value, 0) + comboValue;
  const total = req.user.balance + reserved + invested;
  const u = (await pool.query('SELECT bonus_total, interest_total, interest_accrued, start_balance FROM users WHERE id=$1', [req.user.id])).rows[0];
  const extras = u.bonus_total + u.interest_total;
  const comboFees = (await pool.query('SELECT COALESCE(SUM(fee),0)::bigint AS f FROM combos WHERE COALESCE(fee_payer, user_id)=$1', [req.user.id])).rows[0].f;
  res.json({ balance: req.user.balance, reserved, invested, total, bonus: u.bonus_total, interest_total: u.interest_total,
    interest_accrued: Math.floor(u.interest_accrued), interest_enabled: !!P('interest_enabled'), interest_apy: P('interest_apy'), start_balance: Number(u.start_balance), pnl: total - Number(u.start_balance) - extras,
    fees: fees + comboFees, positions, trades, settlements, combos });
}));

app.get('/api/leaderboard', wrap(async (req, res) => {
  const users = (await pool.query('SELECT id, name, balance, start_balance, bonus_total + interest_total AS bonus FROM users WHERE is_bot=FALSE')).rows;
  const comboVal = await comboValuesByUser();
  const reserved = (await pool.query(`SELECT user_id, SUM(reserved)::bigint AS r FROM orders WHERE status='open' GROUP BY user_id`)).rows;
  const pos = (await pool.query(
    `SELECT p.user_id, p.yes_qty, p.no_qty, m.id, m.status, m.close_at, m.last_price, m.initial_price, m.outcome, m.yes_payout, m.kind, m.settlement_floor
     FROM positions p JOIN markets m ON m.id=p.market_id WHERE p.yes_qty>0 OR p.no_qty>0`)).rows;
  const books = await booksFor([...new Set(pos.map(p => p.id))]);
  const val = {};
  for (const p of pos) {
    const c = marketView(p, books.get(p.id)).chance;
    const fl = p.kind === 'scalar' ? (p.settlement_floor || 0) : 0;
    val[p.user_id] = (val[p.user_id] || 0) + U.costDown(p.yes_qty, Math.max(0, U.p1(c - fl))) + U.costDown(p.no_qty, U.comp(c));
  }
  const resv = Object.fromEntries(reserved.map(r => [r.user_id, r.r]));
  const list = users.map(u => ({ name: u.name, bonus: u.bonus, start: Number(u.start_balance), total: u.balance + (resv[u.id] || 0) + (val[u.id] || 0) + (comboVal.get(u.id) || 0) }))
    .map(u => ({ name: u.name, total: u.total, pnl: u.total - u.start - u.bonus })).sort((a, b) => b.pnl - a.pnl).slice(0, 100);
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

// ---------- preços atuais (para combos, rendimento e carteira) ----------
async function chancesFor(ids) {
  if (!ids.length) return new Map();
  const ms = (await pool.query('SELECT * FROM markets WHERE id = ANY($1)', [ids])).rows;
  const books = await booksFor(ms.map(m => m.id));
  return new Map(ms.map(m => [m.id, { m, view: marketView(m, books.get(m.id)) }]));
}
function comboFair(legs, chances) {
  let p = 1;
  for (const l of legs) {
    const c = chances.get(l.market_id)?.view;
    if (!c) return 0;
    if (c.status === 'settled') { p *= (c.outcome === l.side ? 1 : 0); continue; }
    const py = Math.min(0.99, Math.max(0.01, c.chance / 100));
    p *= l.side === 'YES' ? py : 1 - py;
  }
  return p;
}
// Um combo tem dois lados: quem tem o Sim (user_id) e quem tem o Não (maker_id).
async function combosWithValue(userId) {
  const rows = (await pool.query('SELECT * FROM combos WHERE user_id=$1 OR maker_id=$1 ORDER BY id DESC LIMIT 100', [userId])).rows;
  const botId = await bot.botId(pool);
  const ids = [...new Set(rows.flatMap(c => c.legs.map(l => l.market_id)))];
  const ch = await chancesFor(ids);
  return rows.map(c => {
    const fair = comboFair(c.legs, ch), mine = c.user_id === userId ? 'YES' : 'NO';
    const pf = mine === 'YES' ? fair : 1 - fair;
    const paid = mine === 'YES' ? c.price : 100 - c.price;
    const myFee = (c.fee_payer || c.user_id) === userId ? Number(c.fee) : 0;
    const payout = mine === 'YES' ? Number(c.payout) : (c.status === 'lost' ? 100 * c.qty : c.status === 'voided' ? (100 - c.price) * c.qty + myFee : c.status === 'sold' ? (100 - c.price) * c.qty : 0);
    const { user_id, maker_id, fee_payer, ...rest } = c;
    return { ...rest, my_side: mine, price: paid, fee: myFee, payout, fair: Math.round(fair * 1000) / 10,
      value: c.status === 'open' ? Math.round(pf * 100 * c.qty) : 0, sellable: mine === 'YES' && c.status === 'open' && c.maker_id === botId && COMBO_BOT_ON(),
      won: mine === 'YES' ? c.status === 'won' : c.status === 'lost',
      legs: c.legs.map(l => ({ ...l, status: ch.get(l.market_id)?.view.status, outcome: ch.get(l.market_id)?.view.outcome })) };
  });
}
async function comboValuesByUser() {
  const rows = (await pool.query(`SELECT * FROM combos WHERE status='open'`)).rows;
  const ch = await chancesFor([...new Set(rows.flatMap(c => c.legs.map(l => l.market_id)))]);
  const map = new Map();
  for (const c of rows) {
    const f = comboFair(c.legs, ch);
    map.set(c.user_id, (map.get(c.user_id) || 0) + Math.round(f * 100 * c.qty));
    map.set(c.maker_id, (map.get(c.maker_id) || 0) + Math.round((1 - f) * 100 * c.qty));
  }
  return map;
}

// ---------- combos (RFQ: o formador de mercado cota um preço para várias pernas juntas) ----------
async function validateLegs(rawLegs) {
  if (!Array.isArray(rawLegs) || rawLegs.length < 2 || rawLegs.length > 10) throw new HttpError(400, 'Um combo precisa de 2 a 10 pernas.');
  const legs = rawLegs.map(l => ({ market_id: int(l.marketId ?? l.market_id), side: l.side === 'NO' ? 'NO' : 'YES' }));
  const ch = await chancesFor(legs.map(l => l.market_id));
  const events = new Set();
  for (const l of legs) {
    const x = ch.get(l.market_id);
    if (!x) throw new HttpError(404, 'Mercado de uma das pernas não encontrado.');
    if (x.view.status !== 'open' || x.m.paused || x.m.under_review) throw new HttpError(400, `"${x.m.title}" não está aberto para negociação.`);
    if (x.m.kind === 'scalar') throw new HttpError(400, 'Mercados escalares não entram em combos.');
    if (events.has(x.m.event_id)) throw new HttpError(400, 'Cada perna precisa ser de um evento diferente.');
    events.add(x.m.event_id);
    const ev = (await pool.query('SELECT title FROM events WHERE id=$1', [x.m.event_id])).rows[0];
    l.title = x.m.title; l.event_title = ev.title;
  }
  return { legs, ch };
}
// Limite de perda máxima em combos com as mesmas pernas (decisão do Palpita: a Kalshi não publica o limite de combos).
function legsKey(legs) { return legs.map(l => `${l.market_id}:${l.side}`).sort().join('|'); }
async function checkComboLimit(db, userId, legs, addCost) {
  const key = legsKey(legs);
  const open = (await db.query(`SELECT * FROM combos WHERE (user_id=$1 OR maker_id=$1) AND status='open'`, [userId])).rows;
  const used = open.filter(c => legsKey(c.legs) === key).reduce((s, c) =>
    s + (c.user_id === userId ? c.price : 100 - c.price) * c.qty + ((c.fee_payer || c.user_id) === userId ? Number(c.fee) : 0), 0);
  if (used + addCost > P('combo_max_loss'))
    throw new HttpError(400, `Limite de perda máxima neste combo: ${(P('combo_max_loss') / 100).toLocaleString('pt-BR')} Fichas por pessoa.`);
}
const COMBO_BOT_OFF_MSG = 'O formador automático de combos está desligado. Use "Pedir cotação" para outras pessoas cotarem este combo.';
app.post('/api/combos/quote', auth, wrap(async (req, res) => {
  if (!COMBO_BOT_ON()) throw new HttpError(400, COMBO_BOT_OFF_MSG);
  const qty = int(req.body.qty);
  if (!qty || qty < 1 || qty > 100000) throw new HttpError(400, 'Quantidade inválida.');
  const { legs, ch } = await validateLegs(req.body.legs);
  const fair = comboFair(legs, ch);
  const price = Math.min(99, Math.max(1, Math.ceil(fair * 100 * (1 + P('combo_spread')) + 1)));
  const feeC = engine.fee(0.07, qty, price);
  await checkComboLimit(pool, req.user.id, legs, price * qty + feeC);
  const id = crypto.randomBytes(12).toString('hex');
  const expires = new Date(Date.now() + P('combo_quote_seconds') * 1000);
  await pool.query(`INSERT INTO combo_quotes (id, user_id, side, legs, qty, price, fee, expires_at) VALUES ($1,$2,'BUY',$3,$4,$5,$6,$7)`,
    [id, req.user.id, JSON.stringify(legs), qty, price, feeC, expires]);
  res.json({ quoteId: id, price, qty, fee: feeC, cost: price * qty + feeC, payout: 100 * qty, fair: Math.round(fair * 1000) / 10, expires_at: expires, legs });
}));
app.post('/api/combos/:id/sell-quote', auth, wrap(async (req, res) => {
  const c = (await pool.query(`SELECT * FROM combos WHERE id=$1 AND user_id=$2 AND status='open'`, [int(req.params.id), req.user.id])).rows[0];
  if (!c) throw new HttpError(404, 'Combo aberto não encontrado.');
  if (c.maker_id !== await bot.botId(pool)) throw new HttpError(400, 'Este combo foi fechado com outro participante. Ele fica até o resultado.');
  if (!COMBO_BOT_ON()) throw new HttpError(400, 'O formador automático de combos está desligado: este combo fica até o resultado.');
  const ch = await chancesFor(c.legs.map(l => l.market_id));
  const fair = comboFair(c.legs, ch);
  const price = Math.min(99, Math.max(0, Math.floor(fair * 100 * (1 - P('combo_spread')) - 1)));
  if (price < 1) throw new HttpError(400, 'O formador de mercado não tem oferta de compra para este combo agora.');
  const feeC = engine.fee(0.07, c.qty, price);
  const id = crypto.randomBytes(12).toString('hex');
  const expires = new Date(Date.now() + P('combo_quote_seconds') * 1000);
  await pool.query(`INSERT INTO combo_quotes (id, user_id, combo_id, side, legs, qty, price, fee, expires_at) VALUES ($1,$2,$3,'SELL',$4,$5,$6,$7,$8)`,
    [id, req.user.id, c.id, JSON.stringify(c.legs), c.qty, price, feeC, expires]);
  res.json({ quoteId: id, price, qty: c.qty, fee: feeC, receive: price * c.qty - feeC, expires_at: expires });
}));
app.post('/api/combos/accept', auth, wrap(async (req, res) => {
  const r = await tx(async client => {
    await engine.lock(client);
    await engine.checkExchange(client);
    const q = (await client.query(`SELECT * FROM combo_quotes WHERE id=$1 AND user_id=$2 FOR UPDATE`, [String(req.body.quoteId || ''), req.user.id])).rows[0];
    if (!q || q.used) throw new HttpError(400, 'Cotação inválida ou já usada.');
    if (new Date(q.expires_at) <= new Date()) throw new HttpError(400, 'A cotação venceu. Peça uma nova.');
    await client.query('UPDATE combo_quotes SET used=TRUE WHERE id=$1', [q.id]);
    if (!COMBO_BOT_ON()) throw new HttpError(400, COMBO_BOT_OFF_MSG);
    const botId = await bot.botId(pool);
    if (q.side === 'BUY') {
      const ms = (await client.query('SELECT id, status, paused, under_review, close_at FROM markets WHERE id = ANY($1)', [q.legs.map(l => l.market_id)])).rows;
      if (ms.length !== q.legs.length || ms.some(m => m.status !== 'open' || m.paused || m.under_review || new Date(m.close_at) <= new Date()))
        throw new HttpError(400, 'Uma das pernas não está mais aberta. Monte o combo de novo.');
      await checkComboLimit(client, req.user.id, q.legs, q.price * q.qty + q.fee);
      if (!(await engine.moveBalance(client, req.user.id, -(q.price * q.qty + q.fee)))) throw new HttpError(400, 'Saldo insuficiente para este combo.');
      if (!(await engine.moveBalance(client, botId, -((100 - q.price) * q.qty)))) throw new HttpError(400, 'O formador de mercado não pode cobrir este combo agora.');
      const c = (await client.query(`INSERT INTO combos (user_id, maker_id, legs, qty, price, fee) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [req.user.id, botId, JSON.stringify(q.legs), q.qty, q.price, q.fee])).rows[0];
      return { ok: true, comboId: c.id, cost: q.price * q.qty + q.fee };
    }
    const c = (await client.query(`SELECT * FROM combos WHERE id=$1 AND user_id=$2 AND status='open' FOR UPDATE`, [q.combo_id, req.user.id])).rows[0];
    if (!c || c.maker_id !== botId) throw new HttpError(400, 'Este combo não está mais aberto.');
    const receive = q.price * c.qty - q.fee;
    await engine.moveBalance(client, req.user.id, receive);
    await engine.moveBalance(client, c.maker_id, (100 - q.price) * c.qty);
    await client.query(`UPDATE combos SET status='sold', payout=$2, fee=fee+$3, closed_at=NOW() WHERE id=$1`, [c.id, q.price * c.qty, q.fee]);
    return { ok: true, comboId: c.id, received: receive };
  });
  res.json(r);
}));
app.get('/api/combos', auth, wrap(async (req, res) => res.json(await combosWithValue(req.user.id))));

// ---------- pedido de cotação (RFQ) aberto a vários formadores, como na Kalshi ----------
// Quem pede informa as pernas e a quantidade; qualquer participante pode cotar. Cada cotação traz
// yes_bid (quanto o formador paga pelo Sim do combo) e no_bid (quanto paga pelo Não), sempre para a
// quantidade toda; um dos dois pode ser 0, os dois não, e a soma não passa de 100¢. Uma nova cotação
// do mesmo formador substitui a anterior, e cada formador só vê a própria cotação.
// Quem pede aceita um lado de uma cotação: ficar com o Sim custa 100 − no_bid; ficar com o Não custa 100 − yes_bid.
const RFQ_SECONDS = 300;          // decisão do Palpita: a Kalshi não publica a validade de um RFQ
const RFQ_MAX_OPEN = 5;           // decisão do Palpita: pedidos abertos ao mesmo tempo por pessoa
async function expireRfqs(db) {
  const r = await db.query(`UPDATE rfqs SET status='expired', closed_at=NOW() WHERE status='open' AND expires_at<=NOW() RETURNING id`);
  if (r.rowCount) await db.query(`UPDATE rfq_quotes SET status='expired' WHERE status='open' AND rfq_id = ANY($1)`, [r.rows.map(x => x.id)]);
  return r.rowCount;
}
function botRfqQuote(fair) {
  const ask = Math.min(99, Math.max(1, Math.ceil(fair * 100 * (1 + P('combo_spread')) + 1)));   // o que quem pede paga pelo Sim
  const yesBid = Math.min(99, Math.max(0, Math.floor(fair * 100 * (1 - P('combo_spread')) - 1)));
  return { yes_bid: Math.min(yesBid, ask - 1), no_bid: 100 - ask };
}
function quoteOut(q, botId, n) {
  return { id: q.id, maker: q.maker_id === botId ? 'Formador automático' : `Formador ${n}`, yes_bid: q.yes_bid, no_bid: q.no_bid,
    yes_price: q.no_bid ? 100 - q.no_bid : null, no_price: q.yes_bid ? 100 - q.yes_bid : null, created_at: q.created_at };
}
async function rfqView(r, viewerId, ch) {
  const botId = await bot.botId(pool);
  const qs = (await pool.query(`SELECT * FROM rfq_quotes WHERE rfq_id=$1 AND status IN ('open','executed') ORDER BY id`, [r.id])).rows;
  const mine = r.user_id === viewerId;
  const out = { id: r.id, legs: r.legs, qty: r.qty, status: r.status, expires_at: r.expires_at, combo_id: r.combo_id, created_at: r.created_at,
    mine, fair: Math.round(comboFair(r.legs, ch) * 1000) / 10 };
  if (mine) {
    const list = qs.map((q, i) => quoteOut(q, botId, i + 1));
    out.quotes = list.sort((a, b) => (b.no_bid - a.no_bid) || (b.yes_bid - a.yes_bid));
  } else {
    const q = qs.find(x => x.maker_id === viewerId);
    out.my_quote = q ? { id: q.id, yes_bid: q.yes_bid, no_bid: q.no_bid, status: q.status } : null;
  }
  return out;
}
app.post('/api/rfqs', auth, wrap(async (req, res) => {
  const qty = int(req.body.qty);
  if (!qty || qty < 1 || qty > 100000) throw new HttpError(400, 'Quantidade inválida.');
  const { legs, ch } = await validateLegs(req.body.legs);
  await expireRfqs(pool);
  const r = await tx(async client => {
    await engine.lock(client);
    await engine.checkExchange(client);
    const open = (await client.query(`SELECT legs_key FROM rfqs WHERE user_id=$1 AND status='open'`, [req.user.id])).rows;
    if (open.some(o => o.legs_key === legsKey(legs))) throw new HttpError(409, 'Você já tem um pedido de cotação aberto para este combo.');
    if (open.length >= RFQ_MAX_OPEN) throw new HttpError(400, `No máximo ${RFQ_MAX_OPEN} pedidos de cotação abertos ao mesmo tempo.`);
    const row = (await client.query(`INSERT INTO rfqs (user_id, legs, legs_key, qty, expires_at) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [req.user.id, JSON.stringify(legs), legsKey(legs), qty, new Date(Date.now() + RFQ_SECONDS * 1000)])).rows[0];
    if (COMBO_BOT_ON()) {
      const b = botRfqQuote(comboFair(legs, ch));
      await client.query(`INSERT INTO rfq_quotes (rfq_id, maker_id, yes_bid, no_bid) VALUES ($1,$2,$3,$4)`, [row.id, await bot.botId(pool), b.yes_bid, b.no_bid]);
    }
    return row;
  });
  broadcast({ type: 'rfq', id: r.id });
  res.status(201).json(await rfqView(r, req.user.id, ch));
}));
// Pedidos do próprio usuário (com as cotações recebidas) ou, com ?role=maker, pedidos de outros para cotar.
app.get('/api/rfqs', auth, wrap(async (req, res) => {
  await expireRfqs(pool);
  const maker = req.query.role === 'maker';
  const rows = maker
    ? (await pool.query(`SELECT * FROM rfqs WHERE status='open' AND user_id<>$1 ORDER BY id DESC LIMIT 50`, [req.user.id])).rows
    : (await pool.query(`SELECT * FROM rfqs WHERE user_id=$1 ORDER BY id DESC LIMIT 20`, [req.user.id])).rows;
  const ch = await chancesFor([...new Set(rows.flatMap(r => r.legs.map(l => l.market_id)))]);
  res.json(await Promise.all(rows.map(r => rfqView(r, req.user.id, ch))));
}));
async function getRfq(id) {
  const r = (await pool.query('SELECT * FROM rfqs WHERE id=$1', [id])).rows[0];
  if (!r) throw new HttpError(404, 'Pedido de cotação não encontrado.');
  return r;
}
app.get('/api/rfqs/:id', auth, wrap(async (req, res) => {
  await expireRfqs(pool);
  const r = await getRfq(int(req.params.id));
  res.json(await rfqView(r, req.user.id, await chancesFor(r.legs.map(l => l.market_id))));
}));
app.delete('/api/rfqs/:id', auth, wrap(async (req, res) => {
  const r = await tx(async client => {
    const x = (await client.query(`UPDATE rfqs SET status='cancelled', closed_at=NOW() WHERE id=$1 AND user_id=$2 AND status='open' RETURNING id`,
      [int(req.params.id), req.user.id])).rows[0];
    if (!x) throw new HttpError(404, 'Pedido de cotação aberto não encontrado.');
    await client.query(`UPDATE rfq_quotes SET status='expired' WHERE rfq_id=$1 AND status='open'`, [x.id]);
    return { ok: true };
  });
  res.json(r);
}));
app.post('/api/rfqs/:id/quotes', auth, wrap(async (req, res) => {
  const yes = req.body.yes_bid === undefined ? 0 : int(req.body.yes_bid), no = req.body.no_bid === undefined ? 0 : int(req.body.no_bid);
  if (![yes, no].every(v => Number.isInteger(v) && v >= 0 && v <= 99)) throw new HttpError(400, 'Preços de 0 a 99¢ (0 = não cota aquele lado).');
  if (!yes && !no) throw new HttpError(400, 'Cote pelo menos um lado.');
  if (yes + no > 100) throw new HttpError(400, 'A soma do Sim e do Não não pode passar de 100¢.');
  await expireRfqs(pool);
  const out = await tx(async client => {
    await engine.lock(client);
    await engine.checkExchange(client);
    const r = (await client.query('SELECT * FROM rfqs WHERE id=$1 FOR UPDATE', [int(req.params.id)])).rows[0];
    if (!r || r.status !== 'open') throw new HttpError(400, 'Este pedido de cotação não está mais aberto.');
    if (r.user_id === req.user.id) throw new HttpError(400, 'Você não pode cotar o próprio pedido.');
    const need = Math.max(yes, no) * r.qty;
    const balance = (await client.query('SELECT balance FROM users WHERE id=$1', [req.user.id])).rows[0].balance;
    if (balance < need) throw new HttpError(400, 'Saldo insuficiente para cobrir esta cotação.');
    await client.query(`UPDATE rfq_quotes SET status='replaced' WHERE rfq_id=$1 AND maker_id=$2 AND status='open'`, [r.id, req.user.id]);
    return (await client.query(`INSERT INTO rfq_quotes (rfq_id, maker_id, yes_bid, no_bid) VALUES ($1,$2,$3,$4) RETURNING *`,
      [r.id, req.user.id, yes, no])).rows[0];
  });
  broadcast({ type: 'rfq', id: out.rfq_id });
  res.status(201).json({ id: out.id, rfq_id: out.rfq_id, yes_bid: out.yes_bid, no_bid: out.no_bid, status: out.status });
}));
app.delete('/api/rfqs/:id/quotes', auth, wrap(async (req, res) => {
  const r = await pool.query(`UPDATE rfq_quotes SET status='withdrawn' WHERE rfq_id=$1 AND maker_id=$2 AND status='open' RETURNING id`,
    [int(req.params.id), req.user.id]);
  if (!r.rowCount) throw new HttpError(404, 'Você não tem cotação aberta neste pedido.');
  broadcast({ type: 'rfq', id: int(req.params.id) });
  res.json({ ok: true });
}));
// Aceite: quem pede escolhe uma cotação e o lado com que fica. As cotações são firmes (veja o documento mestre).
app.post('/api/rfqs/:id/accept', auth, wrap(async (req, res) => {
  const side = String(req.body.side || 'YES').toUpperCase() === 'NO' ? 'NO' : 'YES';
  await expireRfqs(pool);
  const out = await tx(async client => {
    await engine.lock(client);
    await engine.checkExchange(client);
    const r = (await client.query('SELECT * FROM rfqs WHERE id=$1 AND user_id=$2 FOR UPDATE', [int(req.params.id), req.user.id])).rows[0];
    if (!r) throw new HttpError(404, 'Pedido de cotação não encontrado.');
    if (r.status !== 'open') throw new HttpError(400, 'Este pedido de cotação não está mais aberto.');
    const q = (await client.query(`SELECT * FROM rfq_quotes WHERE id=$1 AND rfq_id=$2 AND status='open' FOR UPDATE`, [int(req.body.quoteId), r.id])).rows[0];
    if (!q) throw new HttpError(400, 'Esta cotação não está mais disponível.');
    if (!COMBO_BOT_ON() && q.maker_id === await bot.botId(pool)) throw new HttpError(400, 'A cotação do formador automático foi retirada. Escolha outra cotação.');
    const bid = side === 'YES' ? q.no_bid : q.yes_bid;           // o formador compra o lado oposto
    if (!bid) throw new HttpError(400, 'O formador não cotou este lado.');
    const price = 100 - bid;                                      // preço de quem pede, pelo lado escolhido
    const ms = (await client.query('SELECT id, status, paused, under_review, close_at FROM markets WHERE id = ANY($1)', [r.legs.map(l => l.market_id)])).rows;
    if (ms.length !== r.legs.length || ms.some(m => m.status !== 'open' || m.paused || m.under_review || new Date(m.close_at) <= new Date()))
      throw new HttpError(400, 'Uma das pernas não está mais aberta. Monte o combo de novo.');
    const feeC = engine.fee(0.07, r.qty, price);
    await checkComboLimit(client, req.user.id, r.legs, price * r.qty + feeC);
    if (q.maker_id !== await bot.botId(pool)) {
      try { await checkComboLimit(client, q.maker_id, r.legs, bid * r.qty); }
      catch { throw new HttpError(400, 'O formador desta cotação atingiu o limite de perda neste combo. Escolha outra cotação.'); }
    }
    if (!(await engine.moveBalance(client, req.user.id, -(price * r.qty + feeC)))) throw new HttpError(400, 'Saldo insuficiente para este combo.');
    if (!(await engine.moveBalance(client, q.maker_id, -(bid * r.qty)))) throw new HttpError(400, 'O formador desta cotação não tem saldo agora. Escolha outra cotação.');
    // combos.price é sempre o preço do Sim do combo; user_id tem o Sim e maker_id tem o Não.
    const yesId = side === 'YES' ? req.user.id : q.maker_id, noId = side === 'YES' ? q.maker_id : req.user.id;
    const yesPrice = side === 'YES' ? price : bid;
    const c = (await client.query(`INSERT INTO combos (user_id, maker_id, legs, qty, price, fee, rfq_id, fee_payer) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [yesId, noId, JSON.stringify(r.legs), r.qty, yesPrice, feeC, r.id, req.user.id])).rows[0];
    await client.query(`UPDATE rfq_quotes SET status=CASE WHEN id=$2 THEN 'executed' ELSE 'expired' END WHERE rfq_id=$1 AND status='open'`, [r.id, q.id]);
    await client.query(`UPDATE rfqs SET status='executed', combo_id=$2, closed_at=NOW() WHERE id=$1`, [r.id, c.id]);
    await engine.notify(client, q.maker_id, `Sua cotação no pedido #${r.id} foi aceita: você ficou com o ${side === 'YES' ? 'Não' : 'Sim'} de ${r.qty} contratos do combo #${c.id} a ${bid}¢.`, '#/carteira');
    return { ok: true, comboId: c.id, side, price, fee: feeC, cost: price * r.qty + feeC };
  });
  broadcast({ type: 'rfq', id: int(req.params.id) });
  res.json(out);
}));

// ---------- rendimento (APY), igual à Kalshi: sobre saldo + posições, diário, pago no fim do mês ----------
async function portfolioValueAll(bots = false) {
  const users = (await pool.query('SELECT id, balance FROM users WHERE is_bot=$1', [bots])).rows;
  const resv = new Map((await pool.query(`SELECT user_id, SUM(reserved)::bigint AS r FROM orders WHERE status='open' GROUP BY user_id`)).rows.map(r => [r.user_id, r.r]));
  const pos = (await pool.query(`SELECT user_id, market_id, yes_qty, no_qty FROM positions WHERE yes_qty>0 OR no_qty>0`)).rows;
  const ch = await chancesFor([...new Set(pos.map(p => p.market_id))]);
  const val = new Map();
  for (const p of pos) {
    const v = ch.get(p.market_id).view, c = v.chance, fl = v.kind === 'scalar' ? (v.settlement_floor || 0) : 0;
    val.set(p.user_id, (val.get(p.user_id) || 0) + U.costDown(p.yes_qty, Math.max(0, U.p1(c - fl))) + U.costDown(p.no_qty, U.comp(c)));
  }
  const cv = await comboValuesByUser();
  return users.map(u => ({ id: u.id, value: u.balance + (resv.get(u.id) || 0) + (val.get(u.id) || 0) + (cv.get(u.id) || 0) }));
}
async function runInterestDay(day) {           // day = 'AAAA-MM-DD' (fechamento daquele dia)
  const list = await portfolioValueAll();
  let accrued = 0;
  for (const u of list) {
    // Rendimento é opção do administrador (Painel → Parâmetros). Desligado: registra o valor do dia, sem acumular.
    const a = P('interest_enabled') ? u.value * P('interest_apy') / 365 : 0;
    const r = await pool.query(`INSERT INTO portfolio_daily (user_id, day, value, accrued) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [u.id, day, u.value, a]);
    if (r.rowCount) { await pool.query('UPDATE users SET interest_accrued=interest_accrued+$2 WHERE id=$1', [u.id, a]); accrued++; }
  }
  const d = new Date(day + 'T12:00:00Z');
  const lastOfMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate() === d.getUTCDate();
  let paid = 0;
  if (lastOfMonth) {
    const month = day.slice(0, 7), key = 'interest_paid_' + month;
    const done = (await pool.query('SELECT 1 FROM meta WHERE key=$1', [key])).rowCount;
    if (!done) {
      await tx(async client => {
        await client.query(`INSERT INTO meta (key, value) VALUES ($1, NOW()::text)`, [key]);
        const rows = (await client.query(
          `SELECT u.id, u.interest_accrued, AVG(pd.value) AS avg FROM users u JOIN portfolio_daily pd ON pd.user_id=u.id
           AND to_char(pd.day,'YYYY-MM')=$1 WHERE u.is_bot=FALSE GROUP BY u.id, u.interest_accrued`, [month])).rows;
        for (const u of rows) {
          const amount = Math.floor(u.interest_accrued);
          // Desligado no fim do mês: nada é pago e o acumulado do mês é zerado logo abaixo
          if (P('interest_enabled') && Number(u.avg) >= P('interest_min_avg') && amount > 0) {
            await client.query('UPDATE users SET balance=balance+$2, interest_total=interest_total+$2 WHERE id=$1', [u.id, amount]);
            await client.query('INSERT INTO notifications (user_id, text, link) VALUES ($1,$2,$3)',
              [u.id, `Rendimento de ${month}: você recebeu ${(amount / 100).toFixed(2)} Fichas (${(P('interest_apy') * 100).toFixed(2)}% ao ano sobre saldo e posições).`, '#/carteira']);
            paid++;
          }
        }
        await client.query('UPDATE users SET interest_accrued=0');
      });
    }
  }
  await pool.query(`INSERT INTO meta (key, value) VALUES ('interest_last_day', $1) ON CONFLICT (key) DO UPDATE SET value=$1`, [day]);
  return { day, users: accrued, paid };
}
async function interestCatchUp() {
  const y = (await pool.query(`SELECT to_char((NOW() AT TIME ZONE 'America/Sao_Paulo')::date - 1, 'YYYY-MM-DD') AS d`)).rows[0].d;
  const last = (await pool.query(`SELECT value FROM meta WHERE key='interest_last_day'`)).rows[0]?.value;
  if (last && last >= y) return;
  // Começa a contar a partir de ontem (sem retroativo na primeira execução); cobre até 40 dias sem servidor.
  let day = last ? new Date(new Date(last + 'T12:00:00Z').getTime() + 864e5).toISOString().slice(0, 10) : y;
  for (let i = 0; i < 40 && day <= y; i++) { await runInterestDay(day); day = new Date(new Date(day + 'T12:00:00Z').getTime() + 864e5).toISOString().slice(0, 10); }
}

// ---------- v4.5: formadores designados, prêmio por ordens no livro e indicação ----------
async function loadFeeDiscounts() {
  const rows = (await pool.query('SELECT user_id, fee_discount FROM market_makers WHERE active=TRUE')).rows;
  engine.setFeeDiscounts(new Map(rows.map(r => [r.user_id, Number(r.fee_discount)])));
}
async function runIncentives() {
  const botId = await bot.botId(pool);
  await incentives.snapshot(pool, botId);
  if (!P('lip_enabled') && !P('referral_enabled')) return;
  const yesterday = incentives.addDays(incentives.spDay(), -1);
  let through = (await pool.query(`SELECT value FROM meta WHERE key='incentives_through'`)).rows[0]?.value;
  if (!through) { // primeira vez ligado: começa a contar de hoje, sem pagar dias passados
    await pool.query(`INSERT INTO meta (key, value) VALUES ('incentives_through', $1) ON CONFLICT (key) DO UPDATE SET value=$1`, [yesterday]);
    return;
  }
  while (through < yesterday) {
    const day = incentives.addDays(through, 1);
    await tx(async client => {
      await engine.lock(client);
      await incentives.payDay(client, botId, day, engine.notify);
      await client.query(`UPDATE meta SET value=$1 WHERE key='incentives_through'`, [day]);
    });
    through = day;
  }
}
// Admin: formadores designados
app.get('/api/admin/market-makers', auth, adminOnly, wrap(async (req, res) => {
  const rows = (await pool.query(
    `SELECT mm.*, u.name, u.email,
       COALESCE((SELECT SUM(snapshots) FROM mm_compliance c WHERE c.user_id=mm.user_id AND c.day > CURRENT_DATE - 7),0)::int AS snaps7,
       COALESCE((SELECT SUM(quoted) FROM mm_compliance c WHERE c.user_id=mm.user_id AND c.day > CURRENT_DATE - 7),0)::int AS quoted7,
       COALESCE((SELECT SUM(market_quotes) FROM mm_compliance c WHERE c.user_id=mm.user_id AND c.day > CURRENT_DATE - 7),0)::int AS mq7
     FROM market_makers mm JOIN users u ON u.id=mm.user_id ORDER BY u.name`)).rows;
  res.json(rows.map(r => ({ user_id: r.user_id, name: r.name, email: r.email, fee_discount: Number(r.fee_discount), max_spread: Number(r.max_spread),
    min_qty: Number(r.min_qty), active: r.active, note: r.note,
    presence_7d: r.snaps7 ? r.quoted7 / r.snaps7 : null, markets_avg_7d: r.snaps7 ? r.mq7 / r.snaps7 : null })));
}));
app.post('/api/admin/market-makers', auth, adminOnly, wrap(async (req, res) => {
  const b = req.body;
  const u = (await pool.query('SELECT id FROM users WHERE email=$1 AND is_bot=FALSE', [String(b.email || '').trim().toLowerCase()])).rows[0];
  if (!u) throw new HttpError(404, 'Ninguém cadastrado com esse e-mail.');
  const d = Number(b.fee_discount), sp = Number(b.max_spread), mq = Number(b.min_qty);
  if (!(d >= 0 && d <= 1)) throw new HttpError(400, 'Desconto de 0 a 100%.');
  if (!(sp >= 1 && sp <= 50)) throw new HttpError(400, 'Spread máximo de 1 a 50¢.');
  if (!(mq > 0 && mq <= 100000)) throw new HttpError(400, 'Quantidade mínima inválida.');
  await pool.query(`INSERT INTO market_makers (user_id, fee_discount, max_spread, min_qty, active, note) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (user_id) DO UPDATE SET fee_discount=$2, max_spread=$3, min_qty=$4, active=$5, note=$6`,
    [u.id, d, sp, mq, b.active !== false, String(b.note || '').slice(0, 200)]);
  await loadFeeDiscounts();
  await engine.notify(pool, u.id, `Você agora é formador designado do Palpita: ${Math.round(d * 100)}% de desconto na taxa, mantendo compra e venda a no máximo ${sp}¢ de distância com pelo menos ${mq} contratos de cada lado.`, '#/premios');
  res.status(201).json({ ok: true });
}));
app.delete('/api/admin/market-makers/:userId', auth, adminOnly, wrap(async (req, res) => {
  await pool.query('DELETE FROM market_makers WHERE user_id=$1', [int(req.params.userId)]);
  await loadFeeDiscounts();
  res.json({ ok: true });
}));
// Admin: prêmios pagos e teto
app.get('/api/admin/incentives', auth, adminOnly, wrap(async (req, res) => {
  const botId = await bot.botId(pool);
  const revenue = (await incentives.feeRevenue(pool, botId)).total;
  const paid = await incentives.totalPaid(pool);
  const days = (await pool.query(`SELECT to_char(day,'YYYY-MM-DD') AS day, kind, COUNT(*)::int AS people, SUM(amount)::bigint AS total
    FROM incentive_payouts WHERE kind<>'marker' GROUP BY day, kind ORDER BY day DESC, kind LIMIT 60`)).rows.map(r => ({ ...r, total: Number(r.total) }));
  res.json({ revenue, paid, cap: Math.floor(P('incentive_cap_pct') * revenue), cap_pct: P('incentive_cap_pct'), days });
}));
// Para testes e para pagar um dia na mão
app.post('/api/admin/incentives/snapshot', auth, adminOnly, wrap(async (req, res) => res.json(await incentives.snapshot(pool, await bot.botId(pool)))));
app.post('/api/admin/incentives/run', auth, adminOnly, wrap(async (req, res) => {
  const day = String(req.body.day || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, 'Informe o dia no formato AAAA-MM-DD.');
  const botId = await bot.botId(pool);
  const r = await tx(async client => { await engine.lock(client); return incentives.payDay(client, botId, day, engine.notify); });
  res.json(r);
}));
// Pessoa: meus prêmios, meus convites
app.get('/api/me/rewards', auth, wrap(async (req, res) => {
  const day = incentives.spDay();
  const mine = (await pool.query('SELECT score FROM lip_scores WHERE day=$1 AND user_id=$2', [day, req.user.id])).rows[0];
  const all = (await pool.query('SELECT COALESCE(SUM(score),0)::float8 AS s FROM lip_scores WHERE day=$1', [day])).rows[0].s;
  const payouts = (await pool.query(`SELECT to_char(day,'YYYY-MM-DD') AS day, kind, amount, detail FROM incentive_payouts
    WHERE user_id=$1 AND kind<>'marker' ORDER BY day DESC, id DESC LIMIT 100`, [req.user.id])).rows.map(r => ({ ...r, amount: Number(r.amount) }));
  const invites = (await pool.query(`SELECT i.email, i.created_at, u.name AS joined_name, u.created_at AS joined_at FROM invites i
    LEFT JOIN users u ON u.email=i.email WHERE i.inviter_id=$1 ORDER BY i.created_at DESC`, [req.user.id])).rows;
  const mm = (await pool.query('SELECT fee_discount, max_spread, min_qty FROM market_makers WHERE user_id=$1 AND active=TRUE', [req.user.id])).rows[0] || null;
  res.json({ lip_enabled: !!P('lip_enabled'), lip_share_today: all > 0 && mine ? Number(mine.score) / all : 0, lip_max_distance: P('lip_max_distance'),
    referral_enabled: !!P('referral_enabled'), referral_share_pct: P('referral_share_pct'), referral_days: P('referral_days'),
    invites_left: Math.max(0, P('referral_invites') - invites.length), invites, payouts,
    total: payouts.reduce((a, p) => a + p.amount, 0), market_maker: mm && { ...mm, fee_discount: Number(mm.fee_discount) } });
}));
app.post('/api/invites', auth, wrap(async (req, res) => {
  if (!P('referral_enabled')) throw new HttpError(400, 'A indicação está desligada.');
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'E-mail inválido.');
  if ((await pool.query('SELECT 1 FROM users WHERE email=$1', [email])).rowCount) throw new HttpError(409, 'Essa pessoa já tem conta no Palpita.');
  const n = (await pool.query('SELECT COUNT(*)::int AS n FROM invites WHERE inviter_id=$1', [req.user.id])).rows[0].n;
  if (n >= P('referral_invites')) throw new HttpError(400, 'Você já usou todos os seus convites.');
  const r = await pool.query('INSERT INTO invites (email, inviter_id) VALUES ($1,$2) ON CONFLICT (email) DO NOTHING', [email, req.user.id]);
  if (!r.rowCount) throw new HttpError(409, 'Esse e-mail já foi convidado.');
  if (MAIL_ON()) sendMail(email, `${req.user.name} convidou você para o Palpita`,
    `<p>${String(req.user.name).replace(/[<>&]/g, '')} convidou você para o Palpita, um mercado de previsões com Fichas virtuais.</p>
     <p><a href="${process.env.APP_URL || ''}/#/entrar">Criar minha conta</a> (use este mesmo e-mail ou entre com o Google).</p>`).catch(() => {});
  res.status(201).json({ ok: true });
}));

// ---------- proteção da plataforma (v4.4): só intermediar, nunca perder ----------
// Receita = taxas pagas por pessoas (não pelo robô) em mercados não anulados + taxas de combos não desfeitos.
// Mercado anulado devolve as taxas, então elas saem da receita. Resultado do robô = valor da conta dele − base.
async function platformResult() {
  const botId = await bot.botId(pool);
  const q = async (sql, p = []) => Number((await pool.query(sql, p)).rows[0].v || 0);
  const feesTrades = await q(`SELECT COALESCE(SUM(CASE WHEN t.taker_user<>$1 THEN t.taker_fee ELSE 0 END + CASE WHEN t.maker_user<>$1 THEN t.maker_fee ELSE 0 END),0)::bigint AS v
    FROM trades t JOIN markets m ON m.id=t.market_id WHERE m.status<>'voided'`, [botId]);
  const feesCombos = await q(`SELECT COALESCE(SUM(fee),0)::bigint AS v FROM combos WHERE status<>'voided' AND COALESCE(fee_payer, user_id)<>$1`, [botId]);
  const revenue = feesTrades + feesCombos;
  const botVal = (await portfolioValueAll(true)).find(u => u.id === botId)?.value ?? 0;
  const baseRow = (await pool.query(`SELECT value FROM meta WHERE key='bot_baseline'`)).rows[0];
  const baseline = baseRow ? Number(baseRow.value) : null;
  const botPnl = baseline === null ? 0 : botVal - baseline;
  const interestPaid = await q('SELECT COALESCE(SUM(interest_total),0)::bigint AS v FROM users WHERE is_bot=FALSE');
  const bonusIssued = await q('SELECT COALESCE(SUM(bonus_total),0)::bigint AS v FROM users WHERE is_bot=FALSE');
  const cap = P('bot_loss_cap_pct');
  const incentivesPaid = await incentives.totalPaid(pool);
  return { incentives_paid: incentivesPaid, incentive_cap: Math.floor(P('incentive_cap_pct') * revenue), revenue, fees_trades: feesTrades, fees_combos: feesCombos, bot_value: botVal, bot_baseline: baseline, bot_pnl: botPnl,
    bot_loss_limit: Math.floor(cap * revenue), bot_loss_cap_pct: cap, bot_on: BOT_ON(), combo_bot_on: COMBO_BOT_ON(),
    interest_paid: interestPaid, bonus_issued: bonusIssued, net: revenue + botPnl - interestPaid - incentivesPaid };
}
// Tira o robô do livro: cancela as ofertas dele e retira as cotações automáticas de combos ainda abertas.
async function withdrawBot(reason) {
  const botId = await bot.botId(pool);
  if (!botId) return 0;
  const n = await tx(async client => {
    await engine.lock(client);
    const open = (await client.query(`SELECT * FROM orders WHERE user_id=$1 AND status='open' FOR UPDATE`, [botId])).rows;
    for (const o of open) await engine.cancelOrderRow(client, o, reason);
    await client.query(`UPDATE rfq_quotes SET status='expired' WHERE maker_id=$1 AND status='open'`, [botId]);
    await client.query(`UPDATE combo_quotes SET used=TRUE WHERE used=FALSE AND expires_at>NOW()`);
    return open.length;
  });
  broadcast({ type: 'events' });
  return n;
}
async function afterProtectionChange(changed) {
  const keys = new Set(changed.map(c => c.key));
  if (!keys.has('bot_enabled') && !keys.has('combo_bot_enabled')) return;
  // A base de comparação do robô é gravada na primeira vez que ele é ligado (o resultado conta a partir dali)
  if (P('bot_enabled') || P('combo_bot_enabled')) {
    const botId = await bot.botId(pool);
    const v = (await portfolioValueAll(true)).find(u => u.id === botId)?.value ?? 0;
    await pool.query(`INSERT INTO meta (key, value) VALUES ('bot_baseline', $1) ON CONFLICT (key) DO NOTHING`, [String(v)]);
  }
  if (!P('bot_enabled')) await withdrawBot('mm_off');
  else if (BOT_ENABLED) bot.refreshAll(pool).then(() => broadcast({ type: 'events' })).catch(() => {});
  if (!P('combo_bot_enabled')) {
    const botId = await bot.botId(pool);
    await pool.query(`UPDATE rfq_quotes SET status='expired' WHERE maker_id=$1 AND status='open'`, [botId]);
  }
}
// Trava: se o robô (ordens + combos) perder mais que o limite (% da receita), os dois são desligados sozinhos.
async function enforceBotLossCap() {
  if (!P('bot_enabled') && !P('combo_bot_enabled')) return null;
  const r = await platformResult();
  if (r.bot_baseline === null || r.bot_pnl >= -r.bot_loss_limit) return null;
  const changed = await tx(client => settings.setMany(client, { bot_enabled: 0, combo_bot_enabled: 0 }, null));
  settings.applyCache(changed);
  await afterProtectionChange(changed);
  const admins = (await pool.query('SELECT id FROM users WHERE is_admin=TRUE')).rows;
  for (const a of admins) await pool.query('INSERT INTO notifications (user_id, text, link) VALUES ($1,$2,$3)',
    [a.id, `Proteção da plataforma: o robô perdeu ${fichas(-r.bot_pnl)} Fichas, acima do limite de ${fichas(r.bot_loss_limit)} Fichas. O robô e o formador de combos foram desligados.`, '#/admin/parametros']);
  console.log('Proteção: robô desligado por perda', r.bot_pnl);
  return r;
}
app.get('/api/admin/revenue', auth, adminOnly, wrap(async (req, res) => {
  const r = await platformResult();
  const botId = await bot.botId(pool);
  const days = (await pool.query(`SELECT to_char((t.created_at AT TIME ZONE 'America/Sao_Paulo')::date,'YYYY-MM-DD') AS day,
      COALESCE(SUM(CASE WHEN t.taker_user<>$1 THEN t.taker_fee ELSE 0 END + CASE WHEN t.maker_user<>$1 THEN t.maker_fee ELSE 0 END),0)::bigint AS fees,
      COALESCE(SUM(t.qty),0) AS volume
    FROM trades t JOIN markets m ON m.id=t.market_id WHERE m.status<>'voided' AND t.created_at > NOW() - INTERVAL '30 days'
    GROUP BY 1 ORDER BY 1 DESC`, [botId])).rows.map(d => ({ day: d.day, fees: Number(d.fees), volume: Number(d.volume) }));
  res.json({ ...r, days });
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
  const structure = b.price_structure ? String(b.price_structure) : U.DEFAULT_STRUCTURE;
  if (!U.STRUCTURES[structure]) throw new HttpError(400, 'Estrutura de preço desconhecida.');
  const fractional = b.fractional === undefined ? true : !!b.fractional;
  const maxLoss = Math.round(Math.min(1e9, Math.max(1, Number(b.max_loss_limit) || P('default_max_loss') / 100)) * 100); // em Fichas → centavos
  const recurrence = ['daily', 'weekly'].includes(b.recurrence) ? b.recurrence : 'none';
  const seriesId = b.series_id ? int(b.series_id) : null;
  if (seriesId && !(await pool.query('SELECT 1 FROM series WHERE id=$1', [seriesId])).rowCount) throw new HttpError(400, 'Série não encontrada.');
  const id = await tx(async client => {
    const ev = await client.query('INSERT INTO events (title, description, category, mutually_exclusive, series_id) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [title, String(b.description || '').slice(0, 3000), category, exclusive, seriesId]);
    let sort = 0;
    for (const o of list) {
      let p = Math.min(97, Math.max(3, num(o.price) || 50));
      if (!U.isPrice(p, structure)) p = Math.round(p);   // preço inicial fora da grade: arredonda para o centavo
      const mTitle = String(o.title).trim().slice(0, 200);
      const unit = String(b.unit || '').slice(0, 20);
      const rules = String(b.rules || '').trim() || (kind === 'scalar'
        ? `Cada contrato de SIM paga (valor − ${floor}) ÷ (${cap} − ${floor}) × 100¢, limitado entre 0¢ e 100¢; cada NÃO paga o restante.`
        : outcomes.length ? `Resolve como SIM se o resultado for "${mTitle}".` : 'Resolve como SIM se o evento acontecer.');
      const m = await client.query(
        `INSERT INTO markets (event_id, title, rules, source, close_at, initial_price, last_price, taker_fee_rate, maker_fee_rate, position_limit, recurrence, sort, kind, floor_value, cap_value, unit, max_loss_limit, price_structure, fractional)
         VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
        [ev.rows[0].id, mTitle, rules.slice(0, 3000), String(b.source || '').slice(0, 300), closeAt, p, taker, maker, limit, recurrence, sort++, kind, floor, cap, unit, maxLoss, structure, fractional]);
      await client.query('INSERT INTO price_history (market_id, price) VALUES ($1,$2)', [m.rows[0].id, p]);
    }
    if (seriesId) await engine.refreshEventFees(client, ev.rows[0].id); // com série, a taxa vem da série (as digitadas são ignoradas)
    return ev.rows[0].id;
  });
  if (BOT_ON()) bot.refreshAll(pool).then(() => broadcast({ type: 'events' }));
  res.json({ ok: true, id });
}));

// ---------- admin: séries, mudanças de taxa (imediatas ou agendadas) e parâmetros ----------
app.post('/api/admin/series', auth, adminOnly, wrap(async (req, res) => {
  const b = req.body;
  const ticker = String(b.ticker || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 30);
  const title = String(b.title || '').trim().slice(0, 120);
  const type = b.fee_type || 'quadratic', mult = b.fee_multiplier ?? 1;
  if (ticker.length < 2) throw new HttpError(400, 'Código da série: letras e números, como ESPORTES ou DOLAR.');
  if (title.length < 3) throw new HttpError(400, 'Dê um nome à série.');
  try { engine.checkFee(type, mult); } catch (e) { throw new HttpError(400, e.message); }
  try {
    const s = (await pool.query('INSERT INTO series (ticker, title, category, fee_type, fee_multiplier) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [ticker, title, String(b.category || '').slice(0, 40), type, Number(mult)])).rows[0];
    res.status(201).json({ ok: true, series: seriesView(s) });
  } catch (e) { if (e.code === '23505') throw new HttpError(409, 'Já existe uma série com esse código.'); throw e; }
}));
app.post('/api/admin/series/:id', auth, adminOnly, wrap(async (req, res) => {
  const title = String(req.body.title || '').trim().slice(0, 120);
  if (title.length < 3) throw new HttpError(400, 'Dê um nome à série.');
  const r = await pool.query('UPDATE series SET title=$2, category=$3 WHERE id=$1 RETURNING *', [int(req.params.id), title, String(req.body.category || '').slice(0, 40)]);
  if (!r.rowCount) throw new HttpError(404, 'Série não encontrada.');
  res.json({ ok: true, series: seriesView(r.rows[0]) });
}));
// Coloca um evento numa série (ou tira, com series_id vazio). A taxa dos mercados passa a seguir a série.
app.post('/api/admin/events/:id/series', auth, adminOnly, wrap(async (req, res) => {
  const evId = int(req.params.id), sid = req.body.series_id ? int(req.body.series_id) : null;
  const r = await tx(async client => {
    await engine.lock(client);
    if (sid && !(await client.query('SELECT 1 FROM series WHERE id=$1', [sid])).rowCount) throw new HttpError(400, 'Série não encontrada.');
    const u = await client.query('UPDATE events SET series_id=$2 WHERE id=$1', [evId, sid]);
    if (!u.rowCount) throw new HttpError(404, 'Evento não encontrado.');
    return engine.refreshEventFees(client, evId);
  });
  broadcast({ type: 'events' }); res.json({ ok: true, ...r });
}));
// Mudança de taxa: série (tipo + multiplicador) ou evento (ajuste; vazio = volta para a taxa da série).
// Sem data = vale agora. Com data futura = fica agendada e o agendador aplica na hora marcada.
app.post('/api/admin/fee_changes', auth, adminOnly, wrap(async (req, res) => {
  const b = req.body;
  const sid = b.series_id ? int(b.series_id) : null, eid = b.event_id ? int(b.event_id) : null;
  if (!!sid === !!eid) throw new HttpError(400, 'Escolha uma série ou um evento.');
  const empty = v => v === undefined || v === null || v === '';
  let type = empty(b.fee_type) ? null : String(b.fee_type), mult = empty(b.fee_multiplier) ? null : Number(String(b.fee_multiplier).replace(',', '.'));
  try { engine.checkFee(type, mult, !!eid); } catch (e) { throw new HttpError(400, e.message); }
  if (sid && (type === null || mult === null)) throw new HttpError(400, 'Na série, informe o tipo e o multiplicador.');
  const when = empty(b.scheduled_at) ? new Date() : new Date(b.scheduled_at);
  if (isNaN(when)) throw new HttpError(400, 'Data inválida.');
  const now = when <= new Date(Date.now() + 1000);
  const r = await tx(async client => {
    await engine.lock(client);
    if (sid && !(await client.query('SELECT 1 FROM series WHERE id=$1', [sid])).rowCount) throw new HttpError(404, 'Série não encontrada.');
    if (eid && !(await client.query('SELECT 1 FROM events WHERE id=$1', [eid])).rowCount) throw new HttpError(404, 'Evento não encontrado.');
    const c = (await client.query(
      `INSERT INTO fee_changes (series_id, event_id, fee_type, fee_multiplier, scheduled_at, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [sid, eid, type, mult, now ? new Date() : when, req.user.id])).rows[0];
    return now ? { id: c.id, applied: true, ...(await engine.applyFeeChange(client, c.id)) } : { id: c.id, applied: false, scheduled_at: when };
  });
  if (r.applied) broadcast({ type: 'events' });
  res.status(201).json({ ok: true, ...r });
}));
app.post('/api/admin/fee_changes/:id/cancel', auth, adminOnly, wrap(async (req, res) => {
  const r = await pool.query('UPDATE fee_changes SET cancelled=TRUE WHERE id=$1 AND applied_at IS NULL AND cancelled=FALSE', [int(req.params.id)]);
  if (!r.rowCount) throw new HttpError(400, 'Essa mudança já foi aplicada ou cancelada.');
  res.json({ ok: true });
}));
app.get('/api/admin/fee_changes', auth, adminOnly, wrap(async (req, res) => {
  const rows = (await pool.query(
    `SELECT c.*, s.ticker AS series_ticker, s.title AS series_title, e.title AS event_title, u.name AS created_by_name
     FROM fee_changes c LEFT JOIN series s ON s.id=c.series_id LEFT JOIN events e ON e.id=c.event_id LEFT JOIN users u ON u.id=c.created_by
     ORDER BY (c.applied_at IS NULL AND NOT c.cancelled) DESC, c.scheduled_at DESC, c.id DESC LIMIT 200`)).rows;
  res.json(rows);
}));
app.get('/api/admin/settings', auth, adminOnly, wrap(async (req, res) => {
  const log = (await pool.query(
    `SELECT c.key, c.old_value, c.new_value, c.created_at, u.name FROM settings_changes c LEFT JOIN users u ON u.id=c.user_id ORDER BY c.id DESC LIMIT 100`)).rows;
  res.json({ settings: settings.list(), log });
}));
app.post('/api/admin/settings', auth, adminOnly, wrap(async (req, res) => {
  const values = {};
  for (const [k, v] of Object.entries(req.body || {})) {
    try { values[k] = settings.parseInput(k, v); } catch (e) { throw new HttpError(400, e.message); }
  }
  if (!Object.keys(values).length) throw new HttpError(400, 'Nada para mudar.');
  const changed = await tx(client => settings.setMany(client, values, req.user.id));
  settings.applyCache(changed);
  await afterProtectionChange(changed);
  res.json({ ok: true, changed: changed.length, settings: settings.list() });
}));

app.get('/api/exchange/status', wrap(async (req, res) => res.json(await engine.exchangeStatus(pool))));
app.post('/api/admin/exchange/pause', auth, adminOnly, wrap(async (req, res) => {
  const resume = req.body.resume_at ? new Date(req.body.resume_at) : null;
  if (resume && isNaN(resume)) throw new HttpError(400, 'Horário de volta inválido.');
  const r = await tx(client => engine.setExchangePause(client, !!req.body.paused, resume));
  if (!r.paused && BOT_ON()) bot.refreshAll(pool).catch(() => {});
  broadcast({ type: 'events' }); res.json({ ok: true, ...r, ...(await engine.exchangeStatus(pool)) });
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
    if (paused) await engine.cancelAllOrders(client, id, 'paused', true); // como na Kalshi: só as ordens marcadas "cancelar ao pausar"
  });
  if (!paused) scheduleBot(id);
  broadcast({ type: 'market', id }); res.json({ ok: true });
}));
app.post('/api/admin/markets/:id/review', auth, adminOnly, wrap(async (req, res) => {
  const id = int(req.params.id);
  await pool.query('UPDATE markets SET under_review=$2 WHERE id=$1', [id, !!req.body.under_review]);
  broadcast({ type: 'market', id }); res.json({ ok: true });
}));
// Estrutura de preço e frações de um mercado (como o price_level_structure e o fractional_trading_enabled da Kalshi).
// Ordens abertas que ficariam fora da nova grade (ou fracionadas, se as frações forem desligadas) são canceladas.
app.get('/api/price-structures', (req, res) => res.json(Object.entries(U.STRUCTURES).map(([id, s]) => ({ id, label: s.label,
  price_ranges: s.bands.map(([start, end, step]) => ({ start, end, step })) }))));
app.post('/api/admin/markets/:id/structure', auth, adminOnly, wrap(async (req, res) => {
  const id = int(req.params.id);
  const structure = String(req.body.price_structure || '');
  if (!U.STRUCTURES[structure]) throw new HttpError(400, 'Estrutura de preço desconhecida.');
  const fractional = req.body.fractional === undefined ? null : !!req.body.fractional;
  const r = await tx(async client => {
    await engine.lock(client);
    const m = (await client.query('SELECT * FROM markets WHERE id=$1', [id])).rows[0];
    if (!m) throw new HttpError(404, 'Mercado não encontrado.');
    const frac = fractional === null ? m.fractional !== false : fractional;
    await client.query('UPDATE markets SET price_structure=$2, fractional=$3 WHERE id=$1', [id, structure, frac]);
    const open = (await client.query(`SELECT * FROM orders WHERE market_id=$1 AND status='open'`, [id])).rows;
    let cancelled = 0;
    for (const o of open) {
      if (U.isPrice(o.price, structure) && (frac || U.isQty(o.remaining, false))) continue;
      if (o.reserved > 0) await engine.moveBalance(client, o.user_id, o.reserved);
      await client.query(`UPDATE orders SET status='cancelled', reserved=0, cancel_reason='tick_size_change', updated_at=NOW() WHERE id=$1`, [o.id]);
      await engine.notify(client, o.user_id, `Sua ordem em "${m.title}" foi cancelada: a grade de preço do mercado mudou.`, `#/mercado/${id}`);
      cancelled++;
    }
    return { price_structure: structure, fractional: frac, cancelled };
  });
  broadcast({ type: 'market', id }); res.json({ ok: true, ...r });
}));
app.post('/api/admin/markets/:id/floor', auth, adminOnly, wrap(async (req, res) => {
  const r = await tx(client => engine.raiseFloor(client, int(req.params.id), req.body.settlement_floor));
  if (BOT_ON()) scheduleBot(int(req.params.id));
  broadcast({ type: 'market', id: int(req.params.id) }); res.json({ ok: true, ...r });
}));
// Faixa ou resultado criado sob demanda num evento que já existe (como as faixas novas da Kalshi)
app.post('/api/admin/events/:id/markets', auth, adminOnly, wrap(async (req, res) => {
  const evId = int(req.params.id);
  const title = String(req.body.title || '').trim().slice(0, 200);
  const price = num(req.body.price ?? 50);
  if (!title) throw new HttpError(400, 'Dê um nome ao novo resultado ou faixa.');
  if (!U.isPrice(price, U.STRUCTURES[req.body.price_structure] ? req.body.price_structure : 'deci_cent')) throw new HttpError(400, 'Preço inicial de 0,1¢ a 99,9¢.');
  const id = await tx(async client => {
    await engine.lock(client);
    const ev = (await client.query('SELECT * FROM events WHERE id=$1', [evId])).rows[0];
    if (!ev) throw new HttpError(404, 'Evento não encontrado.');
    const sib = (await client.query('SELECT * FROM markets WHERE event_id=$1 ORDER BY sort DESC, id DESC', [evId])).rows;
    const base = sib[0];
    if (!base || base.kind === 'scalar') throw new HttpError(400, 'Só dá para adicionar resultados em eventos de Sim/Não ou de vários resultados.');
    if (sib.some(m => m.title.toLowerCase() === title.toLowerCase())) throw new HttpError(400, 'Já existe um resultado com esse nome.');
    if (sib.length >= 30) throw new HttpError(400, 'Máximo de 30 resultados por evento.');
    if (sib.some(m => !['open', 'closed'].includes(m.status))) throw new HttpError(400, 'Este evento já tem resultado definido.');
    if (new Date(base.close_at) <= new Date()) throw new HttpError(400, 'Este evento já encerrou.');
    const rules = String(req.body.rules || '').trim() || `Resolve como SIM se o resultado for "${title}".`;
    const nm = await client.query(
      `INSERT INTO markets (event_id, title, rules, source, close_at, initial_price, last_price, taker_fee_rate, maker_fee_rate, position_limit, recurrence, sort, kind, max_loss_limit, price_structure, fractional)
       VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11,'binary',$12,$13,$14) RETURNING id`,
      [evId, title, rules, base.source, base.close_at, price, base.taker_fee_rate, base.maker_fee_rate, base.position_limit, base.recurrence, (base.sort || 0) + 1, base.max_loss_limit, U.structureOf(base), base.fractional !== false]);
    await client.query('INSERT INTO price_history (market_id, price) VALUES ($1,$2)', [nm.rows[0].id, price]);
    await engine.refreshEventFees(client, evId);
    return nm.rows[0].id;
  });
  if (BOT_ON()) scheduleBot(id);
  broadcast({ type: 'events' }); res.status(201).json({ ok: true, id });
}));
app.post('/api/admin/markets/:id/void', auth, adminOnly, wrap(async (req, res) => {
  const r = await tx(client => engine.voidMarket(client, int(req.params.id), String(req.body.reason || '').slice(0, 200)));
  broadcast({ type: 'events' }); res.json({ ok: true, ...r });
}));
app.post('/api/admin/markets/:id/settle', auth, adminOnly, wrap(async (req, res) => {
  const id = int(req.params.id);
  const { outcome, value } = resultBody(req.body);
  // Como na Kalshi: determina o resultado e abre o prazo de contestação; paga ao fim do prazo (0 = paga na hora)
  const r = await tx(client => engine.determineMarket(client, id, outcome, value, req.body.settlement_timer_seconds));
  broadcast({ type: 'events' }); res.json({ ok: true, ...r });
}));
function resultBody(b) {
  const outcome = b.outcome === 'YES' ? 'YES' : b.outcome === 'NO' ? 'NO' : null;
  const value = b.value !== undefined && b.value !== '' && b.value !== null ? Number(b.value) : null;
  if (!outcome && value === null) throw new HttpError(400, 'Escolha SIM ou NÃO (ou informe o valor apurado, se for escalar).');
  return { outcome, value };
}
app.post('/api/admin/markets/:id/amend', auth, adminOnly, wrap(async (req, res) => {
  const { outcome, value } = resultBody(req.body);
  const r = await tx(client => engine.amendMarket(client, int(req.params.id), outcome, value, req.body.settlement_timer_seconds));
  broadcast({ type: 'events' }); res.json({ ok: true, ...r });
}));
app.post('/api/admin/markets/:id/disputes/reject', auth, adminOnly, wrap(async (req, res) => {
  const r = await tx(client => engine.rejectDisputes(client, int(req.params.id), req.body.settlement_timer_seconds));
  broadcast({ type: 'events' }); res.json({ ok: true, ...r });
}));
app.post('/api/admin/markets/:id/finalize', auth, adminOnly, wrap(async (req, res) => {
  const r = await tx(client => engine.finalizeMarket(client, int(req.params.id)));
  broadcast({ type: 'events' }); res.json({ ok: true, ...r });
}));
app.get('/api/admin/disputes', auth, adminOnly, wrap(async (req, res) => {
  const { rows } = await pool.query(`SELECT d.id, d.market_id, d.reason, d.status, d.created_at, u.name, m.title, e.title AS event_title
    FROM disputes d JOIN users u ON u.id=d.user_id JOIN markets m ON m.id=d.market_id JOIN events e ON e.id=m.event_id
    WHERE d.status='open' ORDER BY d.id`);
  res.json(rows);
}));
app.post('/api/markets/:id/disputes', auth, wrap(async (req, res) => {
  const r = await tx(client => engine.disputeMarket(client, int(req.params.id), req.user.id, req.body.reason));
  broadcast({ type: 'market', id: int(req.params.id) }); res.json({ ok: true, ...r });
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
app.post('/api/admin/interest/run', auth, adminOnly, wrap(async (req, res) => {
  const day = String(req.body.day || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, 'Informe o dia no formato AAAA-MM-DD.');
  if (!P('interest_enabled')) throw new HttpError(400, 'O rendimento está desligado. Ligue em Painel → Parâmetros.');
  res.json(await runInterestDay(day));
}));
app.get('/api/admin/allowlist', auth, adminOnly, wrap(async (req, res) => {
  res.json({ public_site: PUBLIC_SITE, emails: await signupAllowlist(), from_env: ENV_ALLOWED });
}));
app.put('/api/admin/allowlist', auth, adminOnly, wrap(async (req, res) => {
  const raw = Array.isArray(req.body.emails) ? req.body.emails : String(req.body.emails || '').split(/[\s,;]+/);
  const emails = [...new Set(raw.map(e => String(e).trim().toLowerCase()).filter(Boolean))];
  const bad = emails.find(e => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
  if (bad) throw new HttpError(400, `E-mail inválido: ${bad}`);
  if (emails.length > 1000) throw new HttpError(400, 'No máximo 1.000 convidados.');
  await pool.query(`INSERT INTO meta (key, value) VALUES ('signup_allowlist', $1) ON CONFLICT (key) DO UPDATE SET value=$1`, [JSON.stringify(emails)]);
  res.json({ ok: true, emails: await signupAllowlist() });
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
// v4.5: API no formato da Kalshi (/trade-api/v2) + WebSocket (/trade-api/ws/v2) + chaves assinadas
const kalshiApi = kalshi.mount(app, { pool, engine, placeFromBody, booksFor, marketView, broadcastHooks, broadcast, currentUser,
  PUBLIC_SITE, HttpError, auth, wrap, tx });
app.use('/trade-api', (req, res) => res.status(404).json({ code: 'not_found', message: 'Rota não encontrada.' }));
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
    // 0) Ordens com vencimento
    const exp = await tx(client => engine.expireOrders(client));
    for (const mid of new Set(exp.map(o => o.market_id))) broadcast({ type: 'market', id: mid });
    // 0a) Mudanças de taxa agendadas (como as fee changes da Kalshi)
    const fc = await tx(async client => { await engine.lock(client); return engine.applyDueFeeChanges(client); });
    if (fc.length) { console.log('Mudanças de taxa aplicadas:', fc.map(c => c.id).join(', ')); broadcast({ type: 'events' }); }
    // 0a2) Proteção da plataforma: trava de perda do robô
    await enforceBotLossCap();
    // 0a3) Prêmios (v4.5): foto do livro e pagamento do dia anterior
    await runIncentives();
    // 0b) Rendimento diário (APY)
    await interestCatchUp();
    // 0b2) Pedidos de cotação (RFQ) vencidos
    await expireRfqs(pool);
    // 0c) Fim do prazo de contestação: liquida e paga (como na Kalshi)
    const toPay = (await pool.query(`SELECT id FROM markets WHERE status IN ('determined','amended') AND settle_after <= NOW() ORDER BY id`)).rows;
    for (const m of toPay) {
      try { await tx(client => engine.finalizeMarket(client, m.id)); broadcast({ type: 'events' }); }
      catch (e) { console.error('Erro ao liquidar mercado', m.id, e.message); }
    }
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
          const ne = await client.query(`INSERT INTO events (title, description, category, mutually_exclusive, series_id, fee_type_override, fee_multiplier_override)
            VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
            [ev.title, ev.description, ev.category, ev.mutually_exclusive, ev.series_id, ev.fee_type_override, ev.fee_multiplier_override]);
          const siblings = (await client.query('SELECT * FROM markets WHERE event_id=$1 ORDER BY sort', [ev.id])).rows;
          for (const s of siblings) {
            const nm = await client.query(
              `INSERT INTO markets (event_id, title, rules, source, close_at, initial_price, last_price, taker_fee_rate, maker_fee_rate, position_limit, recurrence, sort, kind, floor_value, cap_value, unit, max_loss_limit, price_structure, fractional)
               VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
              [ne.rows[0].id, s.title, s.rules, s.source, next, s.initial_price, s.taker_fee_rate, s.maker_fee_rate, s.position_limit, s.recurrence, s.sort, s.kind, s.floor_value, s.cap_value, s.unit, s.max_loss_limit, U.structureOf(s), s.fractional !== false]);
            await client.query('INSERT INTO price_history (market_id, price) VALUES ($1,$2)', [nm.rows[0].id, s.initial_price]);
          }
          await engine.refreshEventFees(client, ne.rows[0].id); // a nova edição usa a taxa que vale hoje na série
        });
        broadcast({ type: 'events' });
      }
    }
  } catch (e) { console.error('Agendador:', e.message); }
}

init().then(async () => {
  await settings.load(pool);
  const server = app.listen(PORT, () => console.log(`Palpita v4.5 rodando na porta ${PORT}`));
  kalshiApi.attach(server);
  setInterval(scheduler, Number(process.env.SCHEDULER_MS) || 30000); scheduler();
  await loadFeeDiscounts();
  if (BOT_ON()) await bot.refreshAll(pool);
  else { const n = await withdrawBot('mm_off'); if (n) console.log(`Robô desligado: ${n} ofertas retiradas do livro.`); }
  if (!COMBO_BOT_ON()) await pool.query(`UPDATE rfq_quotes SET status='expired' WHERE maker_id=$1 AND status='open'`, [await bot.botId(pool)]);
  setInterval(() => { if (BOT_ON()) bot.refreshAll(pool).then(() => broadcast({ type: 'events' })).catch(() => {}); }, 90000);
}).catch(e => { console.error('Falha ao iniciar:', e); process.exit(1); });

module.exports = app;
