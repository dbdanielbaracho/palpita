// Formador de mercado LMSR (Logarithmic Market Scoring Rule)
// Cada contrato vencedor paga 1 Ficha (= 100 centavos).

function cost(qYes, qNo, b) {
  const m = Math.max(qYes, qNo) / b;
  return b * (m + Math.log(Math.exp(qYes / b - m) + Math.exp(qNo / b - m)));
}

function priceYes(qYes, qNo, b) {
  return 1 / (1 + Math.exp((qNo - qYes) / b));
}

// Custo para comprar `shares` contratos do lado `side` ('YES' | 'NO')
function buyCost(qYes, qNo, b, side, shares) {
  const after = side === 'YES' ? cost(qYes + shares, qNo, b) : cost(qYes, qNo + shares, b);
  return after - cost(qYes, qNo, b);
}

// Valor recebido ao vender `shares` contratos do lado `side`
function sellValue(qYes, qNo, b, side, shares) {
  const after = side === 'YES' ? cost(qYes - shares, qNo, b) : cost(qYes, qNo - shares, b);
  return cost(qYes, qNo, b) - after;
}

// Quantidades iniciais para começar o mercado com probabilidade p de "Sim"
function initialQ(p, b) {
  const clamped = Math.min(0.97, Math.max(0.03, p));
  return { qYes: b * Math.log(clamped / (1 - clamped)), qNo: 0 };
}

module.exports = { cost, priceYes, buyCost, sellValue, initialQ };
