// Frações de contrato e preços abaixo de 1 centavo (v4.2), como na Kalshi.
//
// Quantidade: até 2 casas decimais (0,01 contrato é o mínimo, como o count_fp da Kalshi).
// Preço: em centavos com até 1 casa decimal (0,1¢). Cada mercado tem uma ESTRUTURA DE PREÇO, como o
// price_level_structure da Kalshi: faixas de preço com o passo (tick) permitido em cada uma. Centavos inteiros
// valem em qualquer estrutura. As estruturas da Kalshi com passo de 0,01¢ não existem aqui (o mínimo é 0,1¢).
// Dinheiro continua em centavos inteiros (BIGINT). Quantidade × preço é calculado de forma exata em
// milésimos de centavo e arredondado como a Kalshi faz para contas comuns (ver engine.applySide).

const STRUCTURES = {
  linear_cent:                 { label: 'Centavo inteiro em toda a faixa', bands: [[0, 100, 1]] },
  deci_cent:                   { label: 'Décimo de centavo em toda a faixa', bands: [[0, 100, 0.1]] },
  tapered_deci_cent:           { label: 'Décimo de centavo nas pontas, centavo no meio', bands: [[0, 10, 0.1], [10, 90, 1], [90, 100, 0.1]] },
  center_whole_edge_half_cent: { label: 'Meio centavo nas pontas, centavo no meio', bands: [[0, 10, 0.5], [10, 90, 1], [90, 100, 0.5]] },
  center_whole_edge_quint_cent:{ label: '0,2¢ nas pontas, centavo no meio', bands: [[0, 10, 0.2], [10, 90, 1], [90, 100, 0.2]] },
  center_half_edge_half_cent:  { label: 'Meio centavo em toda a faixa', bands: [[0, 100, 0.5]] },
  center_half_edge_quint_cent: { label: '0,2¢ nas pontas, meio centavo no meio', bands: [[0, 10, 0.2], [10, 90, 0.5], [90, 100, 0.2]] },
  center_half_edge_deci_cent:  { label: 'Décimo de centavo nas pontas, meio centavo no meio', bands: [[0, 10, 0.1], [10, 90, 0.5], [90, 100, 0.1]] },
  center_quint_edge_quint_cent:{ label: '0,2¢ em toda a faixa', bands: [[0, 100, 0.2]] },
  center_quint_edge_deci_cent: { label: 'Décimo de centavo nas pontas, 0,2¢ no meio', bands: [[0, 10, 0.1], [10, 90, 0.2], [90, 100, 0.1]] },
};
const DEFAULT_STRUCTURE = 'linear_cent';
const structureOf = m => STRUCTURES[m && m.price_structure] ? m.price_structure : DEFAULT_STRUCTURE;

const q2 = x => Math.round(Number(x) * 100) / 100;   // quantidade com 2 casas
const p1 = x => Math.round(Number(x) * 10) / 10;     // preço com 1 casa
const comp = p => p1(100 - p);                       // preço do lado oposto
const tenths = x => Math.round(Number(x) * 10);

// Valor exato de q contratos a p¢, em milésimos de centavo (inteiro)
const milli = (q, p) => Math.round(Number(q) * 100) * Math.round(Number(p) * 10);
const costUp = (q, p) => Math.ceil(milli(q, p) / 1000);     // o que se paga (arredonda para cima)
const costDown = (q, p) => Math.floor(milli(q, p) / 1000);  // o que se recebe (arredonda para baixo)

function isQty(x, fractional = true) {
  const n = Number(x);
  if (!Number.isFinite(n) || n < 0.01 - 1e-9 || n > 1000000) return false;
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) return false;
  if (!fractional && Math.abs(n - Math.round(n)) > 1e-9) return false;
  return true;
}

// Preço válido na estrutura do mercado: entre 0 e 100 (exclusivo) e no passo da faixa onde cai.
function isPrice(x, structure = DEFAULT_STRUCTURE) {
  const n = Number(x);
  if (!Number.isFinite(n) || Math.abs(n * 10 - Math.round(n * 10)) > 1e-6) return false;
  const t = tenths(n);
  if (t < 1 || t > 999) return false;
  const bands = (STRUCTURES[structure] || STRUCTURES[DEFAULT_STRUCTURE]).bands;
  return bands.some(([a, b, s]) => t >= a * 10 && t <= b * 10 && (t - a * 10) % Math.round(s * 10) === 0);
}
function minTick(structure) { return Math.min(...(STRUCTURES[structure] || STRUCTURES[DEFAULT_STRUCTURE]).bands.map(b => b[2])); }
// Maior preço válido abaixo de 100¢ (usado na ordem a mercado) e menor acima de 0¢
function maxPrice(structure) {
  const bands = (STRUCTURES[structure] || STRUCTURES[DEFAULT_STRUCTURE]).bands;
  const top = bands.find(b => b[1] === 100);
  return p1(100 - top[2]);
}
function minPrice(structure) { return p1(100 - maxPrice(structure)); }

// Metade de q para tentar de novo com menos (sem saldo): no passo de 0,01 ou de 1 contrato
function halve(q, fractional = true) { return fractional ? Math.floor(q * 50) / 100 : Math.floor(q / 2); }

// Número no formato brasileiro, sem zeros sobrando: 1,5 / 12 / 0,25
function br(x) { return String(Number(x)).replace('.', ','); }

function priceError(structure) {
  const s = STRUCTURES[structure] || STRUCTURES[DEFAULT_STRUCTURE];
  if (structure === DEFAULT_STRUCTURE || !STRUCTURES[structure]) return 'Preço inválido: use de 1¢ a 99¢, em centavos inteiros.';
  return `Preço fora da grade deste mercado (${s.label.toLowerCase()}): ` +
    s.bands.map(([a, b, t]) => `de ${br(a)}¢ a ${br(b)}¢ em passos de ${br(t)}¢`).join('; ') + '.';
}

module.exports = { STRUCTURES, DEFAULT_STRUCTURE, structureOf, q2, p1, comp, milli, costUp, costDown, isQty, isPrice,
  minTick, maxPrice, minPrice, halve, br, priceError };
