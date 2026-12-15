// Parâmetros da plataforma editáveis no painel (v4.0).
// Cada parâmetro tem um valor padrão, limites e unidade. O valor atual fica na tabela `settings`
// e num cache em memória; toda mudança é registrada em `settings_changes` (quem, quando, de quanto para quanto).
const envNum = (name, def) => {
  const v = Number(process.env[name]);
  return process.env[name] !== undefined && process.env[name] !== '' && Number.isFinite(v) ? v : def;
};

// unit: 'fichas' = guardado em centavos e mostrado em Fichas; 'pct' = fração (0,035) mostrada como %; 'seg' = segundos; 'bool' = 0 desligado / 1 ligado
const DEFS = {
  start_balance:           { label: 'Fichas ao criar a conta', unit: 'fichas', def: 100000, min: 0, max: 100000000 },
  daily_bonus:             { label: 'Bônus diário', unit: 'fichas', def: 5000, min: 0, max: 10000000 },
  // Proteção da plataforma (v4.4): por padrão a Palpita só intermedeia e nunca fica do outro lado de ninguém.
  bot_enabled:             { label: 'Robô formador de mercado ligado', unit: 'bool', def: 0, min: 0, max: 1,
    help: 'Desligado (padrão): a Palpita não compra nem vende; só pessoas negociam entre si. Ligado: o robô deixa ofertas dos dois lados com Fichas da plataforma e pode perder.' },
  combo_bot_enabled:       { label: 'Formador automático de combos ligado', unit: 'bool', def: 0, min: 0, max: 1,
    help: 'Desligado (padrão): combos só com cotação de outras pessoas ("Pedir cotação"). Ligado: a plataforma cota e fica com o outro lado do combo, e pode perder.' },
  bot_loss_cap_pct:        { label: 'Perda máxima do robô e do formador de combos (% da receita de taxas)', unit: 'pct', def: 0, min: 0, max: 1 },
  interest_enabled:        { label: 'Rendimento das Fichas (APY) ligado', unit: 'bool', def: 0, min: 0, max: 1,
    help: 'Desligado (padrão): ninguém recebe rendimento e o assunto some do site. Ligado: saldo, garantias e posições rendem a taxa abaixo, calculada todo dia e paga no último dia do mês.' },
  interest_apy:            { label: 'Rendimento ao ano (APY)', unit: 'pct', def: envNum('INTEREST_APY', 0.035), min: 0, max: 0.5 },
  interest_min_avg:        { label: 'Saldo médio mínimo para render', unit: 'fichas', def: 25000, min: 0, max: 100000000 },
  combo_spread:            { label: 'Margem do formador nos combos', unit: 'pct', def: 0.05, min: 0, max: 0.5 },
  combo_max_loss:          { label: 'Perda máxima por pessoa em combos iguais', unit: 'fichas', def: 2500000, min: 100, max: 1000000000 },
  combo_quote_seconds:     { label: 'Validade da cotação do formador (combos)', unit: 'seg', def: 15, min: 5, max: 600 },
  settlement_timer_seconds:{ label: 'Prazo padrão de contestação', unit: 'seg', def: envNum('SETTLEMENT_TIMER_SECONDS', 3600), min: 0, max: 30 * 86400 },
  default_max_loss:        { label: 'Limite de perda padrão por mercado', unit: 'fichas', def: 2500000, min: 100, max: 1000000000 },
};

const cache = Object.fromEntries(Object.entries(DEFS).map(([k, d]) => [k, d.def]));

function get(key) {
  if (!(key in DEFS)) throw new Error('Parâmetro desconhecido: ' + key);
  return cache[key];
}

async function load(pool) {
  const { rows } = await pool.query('SELECT key, value FROM settings');
  for (const r of rows) if (r.key in DEFS) cache[r.key] = Number(r.value);
}

function list() {
  return Object.entries(DEFS).map(([key, d]) => ({ key, label: d.label, unit: d.unit, help: d.help || '', value: cache[key], default: d.def, min: d.min, max: d.max }));
}

// Converte o valor digitado no painel (Fichas, %, segundos) para o valor guardado
function parseInput(key, raw) {
  const d = DEFS[key];
  if (!d) throw Object.assign(new Error(`Parâmetro desconhecido: ${key}`), { status: 400 });
  if (d.unit === 'bool') return raw === true || raw === 1 || raw === '1' || raw === 'true' ? 1 : 0;
  const n = Number(String(raw).replace(',', '.'));
  if (!Number.isFinite(n)) throw Object.assign(new Error(`Valor inválido para "${d.label}".`), { status: 400 });
  const v = d.unit === 'fichas' ? Math.round(n * 100) : d.unit === 'pct' ? n / 100 : Math.round(n);
  if (v < d.min || v > d.max) {
    const show = x => d.unit === 'fichas' ? (x / 100).toLocaleString('pt-BR') + ' Fichas' : d.unit === 'pct' ? (x * 100).toLocaleString('pt-BR') + '%' : x + ' s';
    throw Object.assign(new Error(`"${d.label}" precisa ficar entre ${show(d.min)} e ${show(d.max)}.`), { status: 400 });
  }
  return v;
}

// Grava vários parâmetros de uma vez, dentro da transação recebida
async function setMany(client, values, userId) {
  const changed = [];
  for (const [key, v] of Object.entries(values)) {
    const old = cache[key];
    if (old === v) continue;
    await client.query(`INSERT INTO settings (key, value, updated_at) VALUES ($1,$2,NOW())
      ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=NOW()`, [key, v]);
    await client.query('INSERT INTO settings_changes (key, old_value, new_value, user_id) VALUES ($1,$2,$3,$4)', [key, old, v, userId || null]);
    changed.push({ key, old, value: v });
  }
  return changed;
}
// Só depois do COMMIT: atualiza o cache
function applyCache(changed) { for (const c of changed) cache[c.key] = c.value; }

module.exports = { DEFS, get, load, list, parseInput, setMany, applyCache };
