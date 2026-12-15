// Palpita — frontend (SPA simples com rotas por hash)
const $ = (s, el = document) => el.querySelector(s);
const app = $('#app');
let me = null;
let categories = [];
let chart = null;

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n, d = 2) => Number(n).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtDate = d => new Date(d).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' });
const fmtDateTime = d => new Date(d).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const sideLabel = s => s === 'YES' ? 'Sim' : 'Não';
const actionLabel = a => ({ BUY: 'Compra', SELL: 'Venda', PAYOUT: 'Pagamento' }[a] || a);
const signed = n => (n >= 0 ? '+' : '') + fmt(n);

async function api(path, opts = {}) {
  const res = await fetch('/api' + path, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Algo deu errado.');
  return data;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 2800);
}

// ---------- tema ----------
function applyTheme(t) { document.documentElement.dataset.theme = t; try { localStorage.setItem('theme', t); } catch {} }
(function initTheme() {
  let t = null; try { t = localStorage.getItem('theme'); } catch {}
  applyTheme(t || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
})();
$('#themeBtn').onclick = () => { applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); if (chart) route(); };

// ---------- sessão ----------
async function refreshMe() {
  me = (await api('/me')).user;
  document.body.classList.toggle('logged', !!me);
  document.body.classList.toggle('admin', !!me?.is_admin);
  $('#balance').textContent = me ? `${fmt(me.balance)} Fichas` : '';
}
$('#logoutBtn').onclick = async () => { await api('/logout', { method: 'POST' }); await refreshMe(); location.hash = '#/'; };

// ---------- componentes ----------
function marketCard(m) {
  const status = m.status === 'resolved'
    ? `<span class="badge badge-${m.outcome === 'YES' ? 'yes' : 'no'}">Resolvido: ${sideLabel(m.outcome)}</span>`
    : m.status === 'closed' ? '<span class="badge">Encerrado</span>' : `<span>Encerra ${fmtDate(m.close_at)}</span>`;
  return `<a class="card mcard" href="#/m/${m.id}">
    <div class="cat">${esc(m.category)}</div>
    <div class="title">${esc(m.title)}</div>
    <div class="prob"><span class="pct">${Math.round(m.yes)}%</span><div class="bar"><i style="width:${m.yes}%"></i></div></div>
    <div class="btns"><div class="pill pill-yes">Sim ${fmt(m.yes, 0)}¢</div><div class="pill pill-no">Não ${fmt(100 - m.yes, 0)}¢</div></div>
    <div class="meta"><span>Vol. ${fmt(m.volume, 0)} Fichas</span>${status}</div>
  </a>`;
}

// ---------- páginas ----------
async function pageHome(params) {
  const cat = params.get('cat') || '';
  const markets = await api('/markets');
  const list = cat ? markets.filter(m => m.category === cat) : markets;
  app.innerHTML = `
    <h1>Preveja o futuro</h1>
    <p class="sub">Compre "Sim" ou "Não" em eventos reais. O preço mostra a chance que o público dá para cada resultado.</p>
    <div class="chips">
      <a class="chip ${!cat ? 'active' : ''}" href="#/">Todos</a>
      ${categories.map(c => `<a class="chip ${cat === c ? 'active' : ''}" href="#/?cat=${encodeURIComponent(c)}">${esc(c)}</a>`).join('')}
    </div>
    ${list.length ? `<div class="grid">${list.map(marketCard).join('')}</div>` : '<div class="empty">Nenhum mercado nesta categoria ainda.</div>'}`;
}

async function pageMarket(id) {
  const data = await api('/markets/' + id);
  const m = data.market;
  const open = m.status === 'open';
  let state = { tab: 'BUY', side: 'YES' };

  app.innerHTML = `
    <div class="market-layout">
      <div>
        <div class="card market-head">
          <div class="cat badge">${esc(m.category)}</div>
          <h1>${esc(m.title)}</h1>
          <div class="bigprob"><b>${fmt(m.yes, 1)}%</b><span>de chance de "Sim"</span></div>
          <div class="chart-box"><canvas id="chart"></canvas></div>
          <div class="meta" style="margin-top:12px"><span>Volume: ${fmt(m.volume, 0)} Fichas</span>
            <span>${m.status === 'resolved' ? 'Resolvido: ' + sideLabel(m.outcome) : (open ? 'Encerra ' : 'Encerrou ') + fmtDate(m.close_at)}</span></div>
        </div>
        ${m.description ? `<div class="card section"><h2>Sobre</h2><div class="rules">${esc(m.description)}</div></div>` : ''}
        <div class="card section"><h2>Regras de resolução</h2><div class="rules">${esc(m.rules) || 'O administrador define o resultado após o encerramento.'}</div></div>
        <div class="card section"><h2>Atividade recente</h2>
          ${data.recent.length ? `<div class="table-wrap"><table><tbody>${data.recent.map(t => `
            <tr><td>${esc(t.name)}</td><td>${actionLabel(t.action)} <b class="${t.side === 'YES' ? 'pos' : 'neg'}">${sideLabel(t.side)}</b></td>
            <td class="num">${fmt(t.shares, 0)} contratos</td><td class="num">${fmt(t.amount)} F</td><td class="num" style="color:var(--muted)">${fmtDateTime(t.created_at)}</td></tr>`).join('')}
          </tbody></table></div>` : '<div class="empty" style="padding:16px">Ninguém negociou ainda. Seja o primeiro!</div>'}
        </div>
      </div>
      <aside class="card trade" id="trade"></aside>
    </div>`;

  drawChart(data.history);

  const panel = $('#trade');
  const owned = side => data.positions.find(p => p.side === side)?.shares || 0;

  function renderPanel() {
    if (!open) {
      panel.innerHTML = `<h2>Negociação encerrada</h2><p class="sub">${m.status === 'resolved'
        ? `Este mercado foi resolvido como <b>${sideLabel(m.outcome)}</b>. Contratos vencedores já foram pagos.`
        : 'Aguardando o administrador definir o resultado.'}</p>${positionsHtml()}`;
      return;
    }
    if (!me) {
      panel.innerHTML = `<h2>Negociar</h2><p class="sub">Entre ou crie sua conta para ganhar 1.000 Fichas e começar a prever.</p>
        <a class="btn btn-primary btn-block" href="#/entrar" style="display:block;text-align:center">Entrar ou cadastrar</a>`;
      return;
    }
    const yes = m.yes, no = 100 - m.yes;
    panel.innerHTML = `
      <div class="tabs"><button data-tab="BUY" class="${state.tab === 'BUY' ? 'active' : ''}">Comprar</button>
        <button data-tab="SELL" class="${state.tab === 'SELL' ? 'active' : ''}">Vender</button></div>
      <div class="sides">
        <button class="side yes ${state.side === 'YES' ? 'active' : ''}" data-side="YES">Sim ${fmt(yes, 1)}¢</button>
        <button class="side no ${state.side === 'NO' ? 'active' : ''}" data-side="NO">Não ${fmt(no, 1)}¢</button>
      </div>
      <label for="shares">Quantidade de contratos${state.tab === 'SELL' ? ` (você tem ${fmt(owned(state.side), 2)})` : ''}</label>
      <input id="shares" type="number" min="1" step="1" value="10" inputmode="numeric">
      <div class="summary" id="summary"></div>
      <button class="btn btn-block ${state.side === 'YES' ? 'btn-yes' : 'btn-no'}" id="doTrade">
        ${state.tab === 'BUY' ? 'Comprar' : 'Vender'} ${sideLabel(state.side)}</button>
      <div class="err" id="tradeErr"></div>
      <div class="note">Cada contrato vencedor paga 1 Ficha (100¢).</div>
      ${positionsHtml()}`;

    panel.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { state.tab = b.dataset.tab; renderPanel(); });
    panel.querySelectorAll('[data-side]').forEach(b => b.onclick = () => { state.side = b.dataset.side; renderPanel(); });
    const input = $('#shares');
    if (state.tab === 'SELL') input.value = Math.floor(owned(state.side)) || '';
    let timer;
    input.oninput = () => { clearTimeout(timer); timer = setTimeout(updateQuote, 200); };
    $('#doTrade').onclick = doTrade;
    updateQuote();
  }

  function positionsHtml() {
    if (!data.positions.length) return '';
    return `<div class="section"><h2>Sua posição</h2>${data.positions.map(p => `
      <div class="summary"><div><span>${sideLabel(p.side)}</span><b>${fmt(p.shares, 2)} contratos</b></div>
      <div><span>Custo</span><b>${fmt(p.cost_basis)} F</b></div></div>`).join('')}</div>`;
  }

  async function updateQuote() {
    const shares = Number($('#shares')?.value) || 0;
    const box = $('#summary');
    if (!box) return;
    if (shares <= 0) { box.innerHTML = ''; return; }
    const q = await api(`/markets/${id}/quote?side=${state.side}&action=${state.tab}&shares=${shares}`);
    box.innerHTML = state.tab === 'BUY'
      ? `<div><span>Preço médio</span><b>${fmt(q.avgPrice * 100, 1)}¢</b></div>
         <div><span>Custo total</span><b>${fmt(q.amount)} Fichas</b></div>
         <div><span>Ganho se acertar</span><b class="pos">${fmt(shares)} Fichas (${signed(shares - q.amount)})</b></div>`
      : `<div><span>Preço médio</span><b>${fmt(q.avgPrice * 100, 1)}¢</b></div>
         <div><span>Você recebe</span><b class="pos">${fmt(q.amount)} Fichas</b></div>`;
  }

  async function doTrade() {
    const shares = Number($('#shares').value);
    const btn = $('#doTrade'); btn.disabled = true; $('#tradeErr').textContent = '';
    try {
      const r = await api(`/markets/${id}/trade`, { method: 'POST', body: { side: state.side, action: state.tab, shares } });
      toast(`${state.tab === 'BUY' ? 'Compra' : 'Venda'} feita! ${fmt(r.amount)} Fichas.`);
      await refreshMe();
      pageMarket(id);
    } catch (e) { $('#tradeErr').textContent = e.message; btn.disabled = false; }
  }

  renderPanel();
}

function drawChart(history) {
  if (!window.Chart) { setTimeout(() => drawChart(history), 150); return; }
  const ctx = $('#chart'); if (!ctx) return;
  const dark = document.documentElement.dataset.theme === 'dark';
  const color = dark ? '#34d399' : '#059669';
  const grid = dark ? 'rgba(148,163,184,.12)' : 'rgba(15,23,42,.06)';
  const muted = dark ? '#94a3b8' : '#64748b';
  const pts = history.length === 1 ? [history[0], { t: new Date().toISOString(), p: history[0].p }] : history;
  if (chart) chart.destroy();
  chart = new Chart(ctx, {
    type: 'line',
    data: { labels: pts.map(h => fmtDateTime(h.t)), datasets: [{ data: pts.map(h => h.p), borderColor: color, borderWidth: 2.5,
      backgroundColor: color + '1a', fill: true, pointRadius: 0, tension: .25, stepped: false }] },
    options: { maintainAspectRatio: false, animation: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => ` Sim: ${fmt(c.parsed.y, 1)}%` } } },
      scales: { y: { min: 0, max: 100, ticks: { callback: v => v + '%', color: muted }, grid: { color: grid } },
        x: { ticks: { maxTicksLimit: 5, color: muted }, grid: { display: false } } } },
  });
}

async function pagePortfolio() {
  if (!me) { location.hash = '#/entrar'; return; }
  const d = await api('/portfolio');
  app.innerHTML = `
    <h1>Carteira</h1><p class="sub">Suas Fichas, posições e histórico.</p>
    <div class="stats">
      <div class="card stat"><div class="lbl">Saldo disponível</div><div class="val">${fmt(d.balance)}</div></div>
      <div class="card stat"><div class="lbl">Em posições</div><div class="val">${fmt(d.invested)}</div></div>
      <div class="card stat"><div class="lbl">Patrimônio total</div><div class="val">${fmt(d.total)}</div></div>
      <div class="card stat"><div class="lbl">Lucro / prejuízo</div><div class="val ${d.pnl >= 0 ? 'pos' : 'neg'}">${signed(d.pnl)}</div></div>
    </div>
    <div class="card"><h2>Posições</h2>
      ${d.positions.length ? `<div class="table-wrap"><table><thead><tr><th>Mercado</th><th>Lado</th><th class="num">Contratos</th>
        <th class="num">Preço atual</th><th class="num">Custo</th><th class="num">Valor</th><th class="num">L/P</th></tr></thead><tbody>
        ${d.positions.map(p => `<tr><td><a href="#/m/${p.market_id}">${esc(p.title)}</a></td>
          <td><b class="${p.side === 'YES' ? 'pos' : 'neg'}">${sideLabel(p.side)}</b></td><td class="num">${fmt(p.shares)}</td>
          <td class="num">${fmt(p.price, 1)}¢</td><td class="num">${fmt(p.cost)}</td><td class="num">${fmt(p.value)}</td>
          <td class="num ${p.pnl >= 0 ? 'pos' : 'neg'}">${signed(p.pnl)}</td></tr>`).join('')}
      </tbody></table></div>` : '<div class="empty">Você ainda não tem posições. <a href="#/" style="color:var(--accent)">Veja os mercados</a>.</div>'}
    </div>
    <div class="card section"><h2>Histórico</h2>
      ${d.history.length ? `<div class="table-wrap"><table><thead><tr><th>Data</th><th>Mercado</th><th>Operação</th><th class="num">Contratos</th><th class="num">Fichas</th></tr></thead><tbody>
        ${d.history.map(t => `<tr><td>${fmtDateTime(t.created_at)}</td><td><a href="#/m/${t.market_id}">${esc(t.title)}</a></td>
          <td>${actionLabel(t.action)} ${sideLabel(t.side)}</td><td class="num">${fmt(t.shares)}</td>
          <td class="num ${t.action === 'BUY' ? 'neg' : 'pos'}">${t.action === 'BUY' ? '-' : '+'}${fmt(t.amount)}</td></tr>`).join('')}
      </tbody></table></div>` : '<div class="empty">Nenhuma operação ainda.</div>'}
    </div>`;
}

async function pageRanking() {
  const list = await api('/leaderboard');
  app.innerHTML = `<h1>Ranking</h1><p class="sub">Quem mais lucrou com suas previsões.</p>
    <div class="card">${list.length ? `<div class="table-wrap"><table><thead><tr><th>#</th><th>Jogador</th><th class="num">Patrimônio</th><th class="num">Lucro</th></tr></thead><tbody>
      ${list.map((u, i) => `<tr><td>${i < 3 ? ['🥇', '🥈', '🥉'][i] : i + 1}</td><td>${esc(u.name)}</td>
        <td class="num">${fmt(u.total)}</td><td class="num ${u.pnl >= 0 ? 'pos' : 'neg'}">${signed(u.pnl)}</td></tr>`).join('')}
    </tbody></table></div>` : '<div class="empty">Ainda não há jogadores.</div>'}</div>`;
}

function pageAuth() {
  if (me) { location.hash = '#/'; return; }
  let mode = 'login';
  function render() {
    const reg = mode === 'register';
    app.innerHTML = `<div class="card auth-box">
      <h2>${reg ? 'Criar conta' : 'Entrar'}</h2>
      <p class="sub">${reg ? 'Ganhe 1.000 Fichas para começar.' : 'Bem-vindo de volta!'}</p>
      <form id="authForm">
        ${reg ? '<label for="name">Nome</label><input id="name" required autocomplete="name">' : ''}
        <label for="email">E-mail</label><input id="email" type="email" required autocomplete="email">
        <label for="password">Senha</label><input id="password" type="password" required minlength="6" autocomplete="${reg ? 'new-password' : 'current-password'}">
        <button class="btn btn-primary btn-block" style="margin-top:16px">${reg ? 'Criar conta' : 'Entrar'}</button>
        <div class="err" id="authErr"></div>
      </form>
      <div class="switch">${reg ? 'Já tem conta? <a id="sw">Entrar</a>' : 'Novo por aqui? <a id="sw">Criar conta</a>'}</div>
    </div>`;
    $('#sw').onclick = () => { mode = reg ? 'login' : 'register'; render(); };
    $('#authForm').onsubmit = async e => {
      e.preventDefault();
      const body = { email: $('#email').value, password: $('#password').value };
      if (reg) body.name = $('#name').value;
      try {
        await api(reg ? '/register' : '/login', { method: 'POST', body });
        await refreshMe();
        toast(reg ? 'Conta criada! Você ganhou 1.000 Fichas.' : 'Bem-vindo!');
        location.hash = '#/';
      } catch (err) { $('#authErr').textContent = err.message; }
    };
  }
  render();
}

async function pageAdmin() {
  if (!me?.is_admin) { app.innerHTML = '<div class="empty">Apenas administradores.</div>'; return; }
  const markets = await api('/markets');
  const tomorrow = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 16);
  app.innerHTML = `
    <h1>Painel do administrador</h1><p class="sub">Crie, encerre e resolva mercados.</p>
    <div class="card"><h2>Novo mercado</h2>
      <form id="newMarket">
        <label for="t">Pergunta (Sim/Não)</label><input id="t" required placeholder="Ex.: O Corinthians vai vencer o clássico de domingo?">
        <div class="form-grid">
          <div><label for="c">Categoria</label><select id="c">${categories.map(c => `<option>${esc(c)}</option>`).join('')}</select></div>
          <div><label for="d">Encerramento</label><input id="d" type="datetime-local" required value="${tomorrow}"></div>
          <div><label for="p">Chance inicial do "Sim" (%)</label><input id="p" type="number" min="3" max="97" value="50"></div>
          <div><label for="l">Liquidez (quanto maior, mais estável o preço)</label><input id="l" type="number" min="10" max="10000" value="100"></div>
        </div>
        <label for="desc">Descrição (opcional)</label><textarea id="desc"></textarea>
        <label for="r">Regras de resolução</label><textarea id="r" placeholder="Explique exatamente quando o resultado será SIM."></textarea>
        <button class="btn btn-primary" style="margin-top:14px">Criar mercado</button>
        <div class="err" id="adminErr"></div>
      </form>
    </div>
    <div class="card section"><h2>Mercados</h2><div class="table-wrap"><table>
      <thead><tr><th>Mercado</th><th>Status</th><th class="num">Sim</th><th>Ações</th></tr></thead><tbody>
      ${markets.map(m => `<tr><td><a href="#/m/${m.id}">${esc(m.title)}</a></td>
        <td>${m.status === 'resolved' ? `<span class="badge badge-${m.outcome === 'YES' ? 'yes' : 'no'}">${sideLabel(m.outcome)}</span>` : m.status === 'closed' ? '<span class="badge">Encerrado</span>' : '<span class="badge badge-yes">Aberto</span>'}</td>
        <td class="num">${fmt(m.yes, 1)}%</td>
        <td>${m.status === 'resolved' ? '—' : `<div class="admin-row">
          ${m.status === 'open' ? `<button class="btn btn-ghost" data-close="${m.id}">Encerrar</button>` : ''}
          <button class="btn btn-yes" data-resolve="${m.id}" data-out="YES">Resolver Sim</button>
          <button class="btn btn-no" data-resolve="${m.id}" data-out="NO">Resolver Não</button></div>`}</td></tr>`).join('')}
      </tbody></table></div></div>`;

  $('#newMarket').onsubmit = async e => {
    e.preventDefault();
    try {
      const r = await api('/admin/markets', { method: 'POST', body: {
        title: $('#t').value, category: $('#c').value, close_at: new Date($('#d').value).toISOString(),
        initial: $('#p').value, liquidity: $('#l').value, description: $('#desc').value, rules: $('#r').value } });
      toast('Mercado criado!'); location.hash = '#/m/' + r.id;
    } catch (err) { $('#adminErr').textContent = err.message; }
  };
  app.querySelectorAll('[data-close]').forEach(b => b.onclick = async () => {
    try { await api(`/admin/markets/${b.dataset.close}/close`, { method: 'POST' }); toast('Mercado encerrado.'); pageAdmin(); } catch (e) { toast(e.message); }
  });
  app.querySelectorAll('[data-resolve]').forEach(b => {
    let armed = false;
    b.onclick = async () => {
      if (!armed) { armed = true; b.textContent = 'Confirmar?'; setTimeout(() => { armed = false; b.textContent = `Resolver ${sideLabel(b.dataset.out)}`; }, 3000); return; }
      try {
        const r = await api(`/admin/markets/${b.dataset.resolve}/resolve`, { method: 'POST', body: { outcome: b.dataset.out } });
        toast(`Resolvido! ${r.winners} vencedor(es) receberam ${fmt(r.paid)} Fichas.`); await refreshMe(); pageAdmin();
      } catch (e) { toast(e.message); }
    };
  });
}

// ---------- roteador ----------
async function route() {
  const hash = location.hash.slice(1) || '/';
  const [path, query] = hash.split('?');
  const params = new URLSearchParams(query || '');
  document.querySelectorAll('[data-nav]').forEach(a => a.classList.toggle('active',
    (a.dataset.nav === 'home' && (path === '/' || path.startsWith('/m/'))) || path === '/' + a.dataset.nav));
  try {
    if (path === '/') await pageHome(params);
    else if (path.startsWith('/m/')) await pageMarket(parseInt(path.slice(3), 10));
    else if (path === '/carteira') await pagePortfolio();
    else if (path === '/ranking') await pageRanking();
    else if (path === '/entrar') pageAuth();
    else if (path === '/admin') await pageAdmin();
    else app.innerHTML = '<div class="empty">Página não encontrada.</div>';
  } catch (e) { app.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', route);
(async () => {
  try { categories = await api('/categories'); await refreshMe(); } catch {}
  route();
})();
