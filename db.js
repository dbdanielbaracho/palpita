// Banco de dados do Palpita (v2 — livro de ofertas no modelo da Kalshi)
// Todos os valores em dinheiro são guardados em CENTAVOS de Ficha (inteiros). 1 Ficha = 100 centavos.
const { Pool, types } = require('pg');
const crypto = require('crypto');

types.setTypeParser(20, v => parseInt(v, 10)); // BIGINT -> number
types.setTypeParser(1700, v => parseFloat(v));  // NUMERIC -> number (v4.2: frações de contrato e décimos de centavo)

const connectionString = process.env.DATABASE_URL;
if (!connectionString) { console.error('DATABASE_URL não definida.'); process.exit(1); }

const pool = new Pool({ connectionString, ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false });

const SCHEMA_VERSION = 14;
const START_BALANCE = 100000; // 1.000 Fichas
const BOT_EMAIL = 'formador@palpita.local';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  balance BIGINT NOT NULL DEFAULT ${START_BALANCE},   -- saldo disponível (centavos)
  is_admin BOOLEAN NOT NULL DEFAULT FALSE,
  is_bot BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS api_keys (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_hash TEXT UNIQUE NOT NULL,
  prefix TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS events (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  mutually_exclusive BOOLEAN NOT NULL DEFAULT FALSE,  -- só um resultado pode ser SIM
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS markets (
  id SERIAL PRIMARY KEY,
  event_id INT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  title TEXT NOT NULL,                                -- resultado (ex.: "Flamengo") ou a própria pergunta
  rules TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',                    -- fonte oficial de resolução
  close_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',                -- open | closed | determined | disputed | amended | settled | voided
  paused BOOLEAN NOT NULL DEFAULT FALSE,
  under_review BOOLEAN NOT NULL DEFAULT FALSE,
  outcome TEXT,                                       -- YES | NO
  initial_price INT NOT NULL DEFAULT 50,              -- centavos (1–99)
  last_price INT,                                     -- último preço negociado do SIM
  volume BIGINT NOT NULL DEFAULT 0,                   -- contratos negociados
  taker_fee_rate DOUBLE PRECISION NOT NULL DEFAULT 0.07,
  maker_fee_rate DOUBLE PRECISION NOT NULL DEFAULT 0,
  position_limit INT NOT NULL DEFAULT 25000,          -- contratos por usuário
  recurrence TEXT NOT NULL DEFAULT 'none',            -- none | daily | weekly
  sort INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  market_id INT NOT NULL REFERENCES markets(id) ON DELETE CASCADE,
  side TEXT NOT NULL,                                 -- YES | NO (lado comprado)
  price INT NOT NULL,                                 -- preço limite em centavos (1–99)
  qty INT NOT NULL,
  remaining INT NOT NULL,
  covered_remaining INT NOT NULL DEFAULT 0,           -- parte coberta por posição oposta (venda)
  reserved BIGINT NOT NULL DEFAULT 0,                 -- colateral travado (centavos)
  type TEXT NOT NULL DEFAULT 'limit',                 -- limit | market
  status TEXT NOT NULL DEFAULT 'open',                -- open | filled | cancelled
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS positions (
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  market_id INT NOT NULL REFERENCES markets(id) ON DELETE CASCADE,
  yes_qty INT NOT NULL DEFAULT 0,
  no_qty INT NOT NULL DEFAULT 0,
  yes_cost BIGINT NOT NULL DEFAULT 0,
  no_cost BIGINT NOT NULL DEFAULT 0,
  realized BIGINT NOT NULL DEFAULT 0,                 -- lucro realizado (centavos)
  fees_paid BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, market_id)
);

CREATE TABLE IF NOT EXISTS trades (
  id SERIAL PRIMARY KEY,
  market_id INT NOT NULL REFERENCES markets(id) ON DELETE CASCADE,
  taker_user INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  maker_user INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  taker_order INT NOT NULL,
  maker_order INT NOT NULL,
  taker_side TEXT NOT NULL,
  yes_price INT NOT NULL,                             -- preço do SIM no negócio
  qty INT NOT NULL,
  taker_fee BIGINT NOT NULL DEFAULT 0,
  maker_fee BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS price_history (
  id SERIAL PRIMARY KEY,
  market_id INT NOT NULL REFERENCES markets(id) ON DELETE CASCADE,
  price INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS settlements (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  market_id INT NOT NULL REFERENCES markets(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL,
  yes_qty INT NOT NULL,
  no_qty INT NOT NULL,
  payout BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  link TEXT NOT NULL DEFAULT '',
  read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS comments (
  id SERIAL PRIMARY KEY,
  event_id INT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_orders_book ON orders(market_id, side, status, price DESC, id);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, status);
CREATE INDEX IF NOT EXISTS idx_trades_market ON trades(market_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_history_market ON price_history(market_id, created_at);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_markets_event ON markets(event_id);
`;

// Eventos de exemplo. Um evento com 1 mercado = pergunta Sim/Não; com vários = múltiplos resultados.
const SEED = [
  { title: 'Quanto o dólar vai fechar em 2027?', category: 'Economia', exclusive: true, close: '2027-12-31',
    description: 'Cotação PTAX de venda do último dia útil de 2027 (Banco Central). Contratos por faixa: só uma faixa resolve como SIM.',
    source: 'Banco Central do Brasil — PTAX',
    markets: [['Abaixo de R$ 5,00', 10], ['R$ 5,00 a R$ 5,49', 30], ['R$ 5,50 a R$ 5,99', 35], ['R$ 6,00 ou mais', 25]] },
  { title: 'O IPCA acumulado de 2027 ficará abaixo de 4%?', category: 'Economia', close: '2028-01-15', p: 38,
    source: 'IBGE — IPCA', rules: 'Resolve como SIM se o IPCA acumulado de janeiro a dezembro de 2027 for menor que 4,00%.' },
  { title: 'O Bitcoin vai passar de US$ 150 mil até 30/06/2027?', category: 'Economia', close: '2027-06-30', p: 30,
    source: 'CoinMarketCap', rules: 'Resolve como SIM se o preço do Bitcoin atingir ou superar US$ 150.000 em qualquer momento até 30/06/2027.' },
  { title: 'Quem será o campeão do Brasileirão 2027?', category: 'Esportes', exclusive: true, close: '2027-12-15',
    description: 'Campeão do Campeonato Brasileiro Série A 2027.', source: 'CBF — classificação oficial',
    markets: [['Flamengo', 26], ['Palmeiras', 24], ['Botafogo', 12], ['Cruzeiro', 9], ['Fluminense', 7], ['Outro clube', 22]] },
  { title: 'Um clube brasileiro vai ganhar a Libertadores 2027?', category: 'Esportes', close: '2027-11-30', p: 72,
    source: 'CONMEBOL', rules: 'Resolve como SIM se o campeão da Copa Libertadores 2027 for um clube brasileiro.' },
  { title: 'O Congresso vai aprovar uma lei de regulação de IA até dez/2027?', category: 'Política', close: '2027-12-31', p: 40,
    source: 'Portal da Câmara e do Senado', rules: 'Resolve como SIM se uma lei específica de regulação de inteligência artificial for aprovada pelas duas casas do Congresso até 31/12/2027.' },
  { title: 'Um filme brasileiro será indicado ao Oscar 2027 de Filme Internacional?', category: 'Entretenimento', close: '2027-01-31', p: 28,
    source: 'Academia (oscars.org)', rules: 'Resolve como SIM se um filme brasileiro estiver entre os indicados a Melhor Filme Internacional no Oscar 2027.' },
  { title: 'Um artista brasileiro vai ganhar um Grammy em 2027?', category: 'Música', close: '2027-02-28', p: 35,
    source: 'Recording Academy (grammy.com)', rules: 'Resolve como SIM se um artista brasileiro vencer qualquer categoria do Grammy Awards (não Latin Grammy) na cerimônia de 2027.' },
  { title: 'O Rock in Rio 2028 terá ingressos esgotados em menos de 1 hora?', category: 'Música', close: '2027-12-31', p: 55,
    source: 'Organização do Rock in Rio / imprensa', rules: 'Resolve como SIM se for confirmado que os ingressos da venda geral esgotaram em menos de 60 minutos.' },
  { title: 'Qual será a temperatura máxima em São Paulo em 2027?', category: 'Clima', exclusive: true, close: '2027-12-31',
    description: 'Maior temperatura registrada na estação Mirante de Santana (INMET) em 2027.', source: 'INMET — Mirante de Santana',
    markets: [['Abaixo de 35°C', 15], ['35°C a 36,9°C', 43], ['37°C ou mais', 42]] },
];

// v3: contratos escalares, bônus diário, recuperação de senha, favoritos. Migração SEM apagar dados.
const SCHEMA_V3 = `
ALTER TABLE markets ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'binary';      -- binary | scalar
ALTER TABLE markets ADD COLUMN IF NOT EXISTS floor_value DOUBLE PRECISION;            -- escalar: valor que paga 0¢ ao Sim
ALTER TABLE markets ADD COLUMN IF NOT EXISTS cap_value DOUBLE PRECISION;              -- escalar: valor que paga 100¢ ao Sim
ALTER TABLE markets ADD COLUMN IF NOT EXISTS unit TEXT NOT NULL DEFAULT '';
ALTER TABLE markets ADD COLUMN IF NOT EXISTS settle_value DOUBLE PRECISION;           -- escalar: valor apurado
ALTER TABLE markets ADD COLUMN IF NOT EXISTS yes_payout INT;                          -- quanto cada Sim pagou (0–100)
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_bonus_on DATE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_total BIGINT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  used BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS watchlist (
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_id INT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, event_id)
);
UPDATE markets SET yes_payout = CASE outcome WHEN 'YES' THEN 100 WHEN 'NO' THEN 0 END WHERE status='settled' AND yes_payout IS NULL;
`;

// v4: regras completas da Kalshi — tipos de ordem, limite por perda máxima, taxa arredondada por ordem,
// rendimento (APY) e combos. Também só acrescenta.
const SCHEMA_V4 = `
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tif TEXT NOT NULL DEFAULT 'gtc';                 -- gtc | ioc | fok
ALTER TABLE orders ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS post_only BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS reduce_only BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS max_cost BIGINT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS client_order_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS stp TEXT NOT NULL DEFAULT 'taker_at_cross';     -- taker_at_cross | maker
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_on_pause BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS fee_exact DOUBLE PRECISION NOT NULL DEFAULT 0;   -- taxa exata acumulada (centavos)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS fee_charged BIGINT NOT NULL DEFAULT 0;           -- taxa cobrada (arredondada p/ cima)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_client_id ON orders(user_id, client_order_id) WHERE client_order_id IS NOT NULL;
ALTER TABLE markets ADD COLUMN IF NOT EXISTS max_loss_limit BIGINT NOT NULL DEFAULT 2500000;  -- limite de perda máxima (centavos)
ALTER TABLE users ADD COLUMN IF NOT EXISTS interest_accrued DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS interest_total BIGINT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS portfolio_daily (
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  value BIGINT NOT NULL,
  accrued DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (user_id, day)
);
CREATE TABLE IF NOT EXISTS combo_quotes (
  id TEXT PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  combo_id INT,                                   -- preenchido em cotações de venda
  side TEXT NOT NULL,                             -- BUY | SELL
  legs JSONB NOT NULL,
  qty INT NOT NULL,
  price INT NOT NULL,
  fee BIGINT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS combos (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  maker_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  legs JSONB NOT NULL,                            -- [{market_id, side, title, event_title}]
  qty INT NOT NULL,
  price INT NOT NULL,                             -- preço pago por contrato (centavos)
  fee BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',            -- open | won | lost | sold
  payout BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_combos_user ON combos(user_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_expiry ON orders(expires_at) WHERE status='open' AND expires_at IS NOT NULL;
`;

// v5: preço de referência próprio do robô formador (só acrescenta)
const SCHEMA_V5 = `
ALTER TABLE markets ADD COLUMN IF NOT EXISTS bot_fair INT;                             -- preço justo usado pelo formador
`;

const SCHEMA_V6 = `
CREATE TABLE IF NOT EXISTS order_groups (                 -- grupos de ordens (como na Kalshi)
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id),
  contracts_limit INT NOT NULL,                           -- máximo de contratos executados em 15 segundos
  triggered BOOLEAN NOT NULL DEFAULT false,               -- disparado: ordens canceladas e novas recusadas até reiniciar
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS order_group_fills (
  group_id INT NOT NULL REFERENCES order_groups(id) ON DELETE CASCADE,
  qty INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_group_fills_idx ON order_group_fills (group_id, created_at);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_group_id INT REFERENCES order_groups(id) ON DELETE SET NULL;
`;

const SCHEMA_V7 = `
ALTER TABLE markets ADD COLUMN IF NOT EXISTS determined_at TIMESTAMPTZ;    -- quando o resultado foi determinado
ALTER TABLE markets ADD COLUMN IF NOT EXISTS settle_after TIMESTAMPTZ;     -- fim do prazo de contestação (pagamento)
CREATE TABLE IF NOT EXISTS disputes (                     -- contestações de resultado (como na Kalshi)
  id SERIAL PRIMARY KEY,
  market_id INT NOT NULL REFERENCES markets(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',                    -- open | upheld (resultado corrigido) | rejected
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS disputes_market_idx ON disputes (market_id, status);
`;

const SCHEMA_V8 = `
ALTER TABLE markets ADD COLUMN IF NOT EXISTS settlement_floor INT NOT NULL DEFAULT 0;  -- piso de liquidação (escalar, como na Kalshi)
`;

// v10: entrar com Google e confirmação de e-mail por código, como na Kalshi. Só acrescenta.
// Contas que já existiam ficam como "e-mail confirmado" (DEFAULT TRUE); as novas por e-mail começam não confirmadas.
const SCHEMA_V10 = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_code_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_code_expires TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_code_attempts INT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_code_sent_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT;
`;

// v3.9: coluna reservada (login com Apple foi removido na v3.9.1; a coluna fica vazia)
const SCHEMA_V11 = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS apple_sub TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_apple_sub ON users(apple_sub) WHERE apple_sub IS NOT NULL;
`;

// v4.0: taxas por série (como a Kalshi: fee_type + fee_multiplier), ajuste por evento,
// mudanças de taxa agendadas e parâmetros da plataforma editáveis no painel.
const SCHEMA_V12 = `
CREATE TABLE IF NOT EXISTS series (
  id SERIAL PRIMARY KEY,
  ticker TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  fee_type TEXT NOT NULL DEFAULT 'quadratic',          -- quadratic | quadratic_with_maker_fees
  fee_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE events ADD COLUMN IF NOT EXISTS series_id INT REFERENCES series(id);
ALTER TABLE events ADD COLUMN IF NOT EXISTS fee_type_override TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS fee_multiplier_override DOUBLE PRECISION;
CREATE TABLE IF NOT EXISTS fee_changes (
  id SERIAL PRIMARY KEY,
  series_id INT REFERENCES series(id),
  event_id INT REFERENCES events(id) ON DELETE CASCADE,
  fee_type TEXT,                                       -- no evento: NULL = volta a usar o da série
  fee_multiplier DOUBLE PRECISION,
  scheduled_at TIMESTAMPTZ NOT NULL,
  applied_at TIMESTAMPTZ,
  cancelled BOOLEAN NOT NULL DEFAULT FALSE,
  created_by INT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((series_id IS NULL) <> (event_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_fee_changes_due ON fee_changes(scheduled_at) WHERE applied_at IS NULL AND cancelled = FALSE;
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value DOUBLE PRECISION NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS settings_changes (
  id SERIAL PRIMARY KEY,
  key TEXT NOT NULL,
  old_value DOUBLE PRECISION,
  new_value DOUBLE PRECISION NOT NULL,
  user_id INT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Fichas iniciais de cada pessoa (o lucro no ranking é calculado contra o valor que ELA recebeu)
ALTER TABLE users ADD COLUMN IF NOT EXISTS start_balance BIGINT NOT NULL DEFAULT ${START_BALANCE};
`;

// v4.5: o que vale a pena da Kalshi — formadores designados, prêmio por ordens no livro (pago só com a receita),
// indicação ligada aos convites e chaves de API no formato da Kalshi (RSA-PSS / Ed25519).
const SCHEMA_V14 = `
CREATE TABLE IF NOT EXISTS market_makers (
  user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  fee_discount DOUBLE PRECISION NOT NULL DEFAULT 0.5,     -- fração da taxa perdoada (0,5 = metade)
  max_spread DOUBLE PRECISION NOT NULL DEFAULT 6,         -- distância máxima entre compra e venda (¢)
  min_qty DOUBLE PRECISION NOT NULL DEFAULT 10,           -- contratos mínimos em cada lado
  active BOOLEAN NOT NULL DEFAULT TRUE,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS mm_compliance (
  day DATE NOT NULL,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  snapshots INT NOT NULL DEFAULT 0,          -- fotos do livro no dia
  quoted INT NOT NULL DEFAULT 0,             -- fotos em que cumpriu em pelo menos 1 mercado
  market_quotes INT NOT NULL DEFAULT 0,      -- soma de mercados cumpridos em todas as fotos
  PRIMARY KEY (day, user_id)
);
CREATE TABLE IF NOT EXISTS lip_scores (
  day DATE NOT NULL,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  score DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_id)
);
CREATE TABLE IF NOT EXISTS lip_days (
  day DATE PRIMARY KEY,
  snapshots INT NOT NULL DEFAULT 0,
  paid BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE IF NOT EXISTS incentive_payouts (
  id SERIAL PRIMARY KEY,
  day DATE NOT NULL,
  kind TEXT NOT NULL,                        -- liquidity | referral
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount BIGINT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (day, kind, user_id)
);
CREATE TABLE IF NOT EXISTS invites (
  email TEXT PRIMARY KEY,
  inviter_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by INT REFERENCES users(id);
ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE TABLE IF NOT EXISTS kalshi_keys (
  id UUID PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'rsa',
  name TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ
);
`;

// v9: pedidos de cotação (RFQ) abertos a vários formadores, como na Kalshi.
const SCHEMA_V9 = `
CREATE TABLE IF NOT EXISTS rfqs (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  legs JSONB NOT NULL,
  legs_key TEXT NOT NULL,
  qty INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',            -- open | executed | cancelled | expired
  combo_id INT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS rfqs_status_idx ON rfqs (status, expires_at);
CREATE TABLE IF NOT EXISTS rfq_quotes (
  id SERIAL PRIMARY KEY,
  rfq_id INT NOT NULL REFERENCES rfqs(id) ON DELETE CASCADE,
  maker_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  yes_bid INT NOT NULL DEFAULT 0,                 -- quanto o formador paga pelo Sim do combo (0 = não cota)
  no_bid INT NOT NULL DEFAULT 0,                  -- quanto o formador paga pelo Não do combo (0 = não cota)
  status TEXT NOT NULL DEFAULT 'open',            -- open | replaced | withdrawn | executed | expired
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS rfq_quotes_open_uq ON rfq_quotes (rfq_id, maker_id) WHERE status='open';
ALTER TABLE combos ADD COLUMN IF NOT EXISTS rfq_id INT;
ALTER TABLE combos ADD COLUMN IF NOT EXISTS fee_payer INT;   -- quem pagou a taxa (NULL = quem tem o Sim)
CREATE INDEX IF NOT EXISTS idx_combos_maker ON combos(maker_id, status);
`;

// v4.2: frações de contrato (0,01) e preços com décimo de centavo (0,1¢), como na Kalshi.
// Quantidades viram NUMERIC(14,2) e preços NUMERIC(6,1). Os valores guardados não mudam (5 contratos continuam 5,
// 42¢ continua 42¢); dinheiro continua em centavos inteiros. Antes de mudar, cada tabela afetada é copiada para
// uma tabela backup_v41_* no próprio banco, e os totais são conferidos antes e depois: se algo não bater, nada muda.
const V13_QTY = {
  markets: ['volume', 'position_limit'], orders: ['qty', 'remaining', 'covered_remaining'], positions: ['yes_qty', 'no_qty'],
  trades: ['qty'], settlements: ['yes_qty', 'no_qty'], order_groups: ['contracts_limit'], order_group_fills: ['qty'],
  combo_quotes: ['qty'], combos: ['qty'], rfqs: ['qty'],
};
const V13_PRICE = {
  markets: ['initial_price', 'last_price', 'bot_fair', 'yes_payout', 'settlement_floor'], orders: ['price'], trades: ['yes_price'],
  price_history: ['price'], combo_quotes: ['price'], combos: ['price'], rfq_quotes: ['yes_bid', 'no_bid'],
};
// Dinheiro e saldos (não mudam de tipo, mas são conferidos antes e depois)
const V13_MONEY = {
  users: ['balance'], orders: ['reserved', 'fee_charged'], positions: ['yes_cost', 'no_cost', 'realized', 'fees_paid'],
  trades: ['taker_fee', 'maker_fee'], settlements: ['payout'], combos: ['fee', 'payout'],
};
const V13_BACKUP = ['users', 'markets', 'orders', 'positions', 'trades', 'settlements', 'combos', 'combo_quotes', 'rfqs', 'rfq_quotes',
  'order_groups', 'order_group_fills'];

async function v13Totals(client, groups) {
  const out = {};
  for (const g of groups) for (const [t, cols] of Object.entries(g)) {
    const r = (await client.query(`SELECT COUNT(*)::text AS n, ${cols.map(c => `COALESCE(SUM(${c}),0)::text AS "${c}"`).join(', ')} FROM ${t}`)).rows[0];
    for (const c of cols) out[`${t}.${c}`] = r[c];
    out[`${t}.linhas`] = r.n;
  }
  return out;
}

async function migrateV13(current) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const types = (await client.query(
      `SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema='public'`)).rows;
    const typeOf = (t, c) => types.find(r => r.table_name === t && r.column_name === c)?.data_type;
    const todo = [];
    for (const [t, cols] of Object.entries(V13_QTY)) for (const c of cols) if (typeOf(t, c) && typeOf(t, c) !== 'numeric') todo.push([t, c, 'NUMERIC(14,2)']);
    for (const [t, cols] of Object.entries(V13_PRICE)) for (const c of cols) if (typeOf(t, c) && typeOf(t, c) !== 'numeric') todo.push([t, c, 'NUMERIC(6,1)']);
    if (todo.length) {
      const groups = [V13_QTY, V13_PRICE, V13_MONEY];
      const before = await v13Totals(client, groups);
      for (const t of current > 0 ? V13_BACKUP : []) {
        const exists = (await client.query('SELECT to_regclass($1) AS r', [`public.backup_v41_${t}`])).rows[0].r;
        if (!exists) await client.query(`CREATE TABLE backup_v41_${t} AS SELECT * FROM ${t}`);
      }
      for (const [t, c, ty] of todo) await client.query(`ALTER TABLE ${t} ALTER COLUMN ${c} TYPE ${ty} USING ${c}::numeric`);
      const after = await v13Totals(client, groups);
      const diff = Object.keys(before).filter(k => Number(before[k]) !== Number(after[k]));
      if (diff.length) throw new Error('Migração v4.2: totais diferentes depois da mudança: ' + diff.map(k => `${k} ${before[k]} -> ${after[k]}`).join('; '));
      const show = k => `${k}=${after[k]}`;
      console.log(`Migração v4.2 conferida (${todo.length} colunas convertidas, cópia em backup_v41_*): ` +
        ['users.linhas', 'users.balance', 'orders.reserved', 'positions.linhas', 'positions.yes_qty', 'positions.no_qty',
         'positions.yes_cost', 'positions.no_cost', 'orders.remaining', 'trades.qty', 'markets.volume'].map(show).join(', ') + '. Antes e depois iguais.');
    }
    await client.query(`ALTER TABLE markets ADD COLUMN IF NOT EXISTS price_structure TEXT NOT NULL DEFAULT 'linear_cent'`);
    await client.query(`ALTER TABLE markets ADD COLUMN IF NOT EXISTS fractional BOOLEAN NOT NULL DEFAULT TRUE`);
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS rounding_acc INT NOT NULL DEFAULT 0`);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

async function createEvent(e) {
  const ev = await pool.query(
    'INSERT INTO events (title, description, category, mutually_exclusive) VALUES ($1,$2,$3,$4) RETURNING id',
    [e.title, e.description || '', e.category, !!e.exclusive]);
  const list = e.markets || [[e.title, e.p]];
  let sort = 0;
  for (const [title, p] of list) {
    const rules = e.rules || `Resolve como SIM se o resultado for "${title}". ${e.description || ''}`.trim();
    const m = await pool.query(
      `INSERT INTO markets (event_id, title, rules, source, close_at, initial_price, last_price, sort, kind, floor_value, cap_value, unit)
       VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [ev.rows[0].id, title, rules, e.source || '', e.close + 'T23:59:00-03:00', p, sort++,
       e.kind || 'binary', e.floor ?? null, e.cap ?? null, e.unit || '']);
    await pool.query('INSERT INTO price_history (market_id, price) VALUES ($1,$2)', [m.rows[0].id, p]);
  }
}

const SCALAR_EXAMPLE = {
  title: 'Qual será a taxa Selic no fim de 2027?', category: 'Economia', close: '2027-12-31', p: 50,
  kind: 'scalar', floor: 8, cap: 16, unit: '%',
  description: 'Contrato escalar: paga de forma proporcional ao valor final, entre 8% e 16%.',
  source: 'Banco Central do Brasil — meta da Selic (Copom)',
  rules: 'Valor apurado: meta da taxa Selic vigente em 31/12/2027. Cada contrato de SIM paga (valor − 8) ÷ (16 − 8) × 100¢, limitado entre 0¢ e 100¢; cada contrato de NÃO paga o restante. Ex.: Selic de 12% → SIM recebe 50¢ e NÃO recebe 50¢.',
};

async function init() {
  await pool.query('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const v = await pool.query("SELECT value FROM meta WHERE key='schema_version'");
  const hasUsers = (await pool.query("SELECT to_regclass('public.users') AS t")).rows[0].t;
  const current = v.rows[0] ? parseInt(v.rows[0].value, 10) : (hasUsers ? 1 : 0);
  if (current === 1) {
    // v1 (formador automático LMSR) -> v2 (livro de ofertas): estrutura incompatível, recria.
    console.log('Migrando banco da versão 1 para a 2...');
    await pool.query(`DROP TABLE IF EXISTS comments, notifications, settlements, price_history, trades,
      positions, orders, markets, events, api_keys, users CASCADE`);
  }
  await pool.query(SCHEMA);
  await pool.query(SCHEMA_V3);
  await pool.query(SCHEMA_V4);
  await pool.query(SCHEMA_V5);
  await pool.query(SCHEMA_V6);
  await pool.query(SCHEMA_V7);
  await pool.query(SCHEMA_V8);
  await pool.query(SCHEMA_V9);
  await pool.query(SCHEMA_V10);
  await pool.query(SCHEMA_V11);
  await pool.query(SCHEMA_V12);
  await migrateV13(current);
  await pool.query(SCHEMA_V14);
  if (current >= 2 && current < 3) {
    console.log('Migrando banco da versão 2 para a 3 (sem apagar dados)...');
    await createEvent(SCALAR_EXAMPLE);
  }
  await pool.query(`INSERT INTO meta (key, value) VALUES ('schema_version', $1)
    ON CONFLICT (key) DO UPDATE SET value=$1`, [String(SCHEMA_VERSION)]);

  // Usuário robô formador de mercado (não faz login; serve para dar liquidez)
  await pool.query(`INSERT INTO users (name, email, password_hash, balance, is_bot)
    VALUES ('Formador de Mercado', $1, $2, 1000000000, TRUE) ON CONFLICT (email) DO NOTHING`,
    [BOT_EMAIL, 'bot:' + crypto.randomBytes(16).toString('hex')]);

  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM events');
  if (rows[0].n === 0) { for (const e of [...SEED, SCALAR_EXAMPLE]) await createEvent(e); console.log('Eventos de exemplo criados.'); }
}

module.exports = { pool, init, START_BALANCE, BOT_EMAIL };
