const { Pool } = require('pg');
const { initialQ, priceYes } = require('./lmsr');

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('DATABASE_URL não definida.');
  process.exit(1);
}

const pool = new Pool({
  connectionString,
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false,
});

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  balance NUMERIC(16,4) NOT NULL DEFAULT 1000,
  is_admin BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS markets (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  rules TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  close_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',          -- open | closed | resolved
  outcome TEXT,                                 -- YES | NO
  q_yes DOUBLE PRECISION NOT NULL DEFAULT 0,
  q_no DOUBLE PRECISION NOT NULL DEFAULT 0,
  b DOUBLE PRECISION NOT NULL DEFAULT 100,
  volume NUMERIC(16,4) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS positions (
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  market_id INT NOT NULL REFERENCES markets(id) ON DELETE CASCADE,
  side TEXT NOT NULL,                           -- YES | NO
  shares DOUBLE PRECISION NOT NULL DEFAULT 0,
  cost_basis NUMERIC(16,4) NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, market_id, side)
);

CREATE TABLE IF NOT EXISTS trades (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  market_id INT NOT NULL REFERENCES markets(id) ON DELETE CASCADE,
  side TEXT NOT NULL,
  action TEXT NOT NULL,                         -- BUY | SELL | PAYOUT
  shares DOUBLE PRECISION NOT NULL,
  amount NUMERIC(16,4) NOT NULL,
  price_after DOUBLE PRECISION NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS price_history (
  id SERIAL PRIMARY KEY,
  market_id INT NOT NULL REFERENCES markets(id) ON DELETE CASCADE,
  p_yes DOUBLE PRECISION NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_trades_user ON trades(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_history_market ON price_history(market_id, created_at);
`;

const SEED = [
  { title: 'O dólar vai fechar 2027 abaixo de R$ 5,50?', category: 'Economia', p: 0.45, close: '2027-12-31',
    rules: 'Resolve como SIM se a cotação PTAX de venda do último dia útil de 2027, divulgada pelo Banco Central, for menor que R$ 5,50.' },
  { title: 'O IPCA acumulado de 2027 ficará abaixo de 4%?', category: 'Economia', p: 0.38, close: '2028-01-15',
    rules: 'Resolve como SIM se o IPCA acumulado de janeiro a dezembro de 2027, divulgado pelo IBGE, for menor que 4,00%.' },
  { title: 'O Bitcoin vai passar de US$ 150 mil até 30/06/2027?', category: 'Economia', p: 0.30, close: '2027-06-30',
    rules: 'Resolve como SIM se o preço do Bitcoin atingir ou superar US$ 150.000 em qualquer momento até 30/06/2027, segundo a CoinMarketCap.' },
  { title: 'Um clube brasileiro vai ganhar a Libertadores 2027?', category: 'Esportes', p: 0.72, close: '2027-11-30',
    rules: 'Resolve como SIM se o campeão da Copa Libertadores 2027 for um clube brasileiro.' },
  { title: 'O Flamengo será campeão do Brasileirão 2027?', category: 'Esportes', p: 0.25, close: '2027-12-15',
    rules: 'Resolve como SIM se o Flamengo terminar o Campeonato Brasileiro Série A 2027 em primeiro lugar.' },
  { title: 'O Congresso vai aprovar uma lei de regulação de IA até dez/2027?', category: 'Política', p: 0.40, close: '2027-12-31',
    rules: 'Resolve como SIM se uma lei específica de regulação de inteligência artificial for aprovada pelas duas casas do Congresso Nacional até 31/12/2027.' },
  { title: 'Um filme brasileiro será indicado ao Oscar 2027 de Filme Internacional?', category: 'Entretenimento', p: 0.28, close: '2027-01-31',
    rules: 'Resolve como SIM se um filme brasileiro estiver entre os indicados a Melhor Filme Internacional no Oscar 2027.' },
  { title: 'Um artista brasileiro vai ganhar um Grammy em 2027?', category: 'Música', p: 0.35, close: '2027-02-28',
    rules: 'Resolve como SIM se um artista brasileiro vencer qualquer categoria do Grammy Awards (não Latin Grammy) na cerimônia de 2027.' },
  { title: 'O Rock in Rio 2028 terá ingressos esgotados em menos de 1 hora?', category: 'Música', p: 0.55, close: '2027-12-31',
    rules: 'Resolve como SIM se a organização ou a imprensa confirmar que os ingressos da venda geral esgotaram em menos de 60 minutos.' },
  { title: 'São Paulo vai registrar 37°C ou mais em 2027?', category: 'Clima', p: 0.42, close: '2027-12-31',
    rules: 'Resolve como SIM se a estação do INMET no Mirante de Santana registrar temperatura máxima de 37,0°C ou mais em qualquer dia de 2027.' },
];

async function init() {
  await pool.query(SCHEMA);
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM markets');
  if (rows[0].n === 0) {
    for (const m of SEED) {
      const b = 100;
      const { qYes, qNo } = initialQ(m.p, b);
      const r = await pool.query(
        `INSERT INTO markets (title, description, rules, category, close_at, q_yes, q_no, b)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [m.title, '', m.rules, m.category, m.close + 'T23:59:00-03:00', qYes, qNo, b]
      );
      await pool.query('INSERT INTO price_history (market_id, p_yes) VALUES ($1,$2)',
        [r.rows[0].id, priceYes(qYes, qNo, b)]);
    }
    console.log('Mercados de exemplo criados.');
  }
}

module.exports = { pool, init };
