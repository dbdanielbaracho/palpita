// Palpita v2 — frontend (SPA com rotas por hash, livro de ofertas e tempo real)
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const app = $('#app');
let me = null, categories = [], chart = null, current = null, cfg = { start_balance: 100000, daily_bonus: 5000, interest_enabled: false, interest_apy: 0.035, interest_min_avg: 25000, default_max_loss: 2500000, settlement_timer_seconds: 3600 }; // current = { kind, id, refresh }

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nf = (n, d = 2) => Number(n).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
const F = cents => nf(cents / 100);                         // centavos -> "12,34"
// v4.2: quantidade com até 2 casas (frações de contrato) e preço com até 1 casa (décimo de centavo), como na Kalshi
const nq = n => Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 2 });
const pc = n => Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 1 });
const cp = p => Math.round((100 - p) * 10) / 10;            // preço do lado oposto
const SF = cents => (cents >= 0 ? '+' : '−') + F(Math.abs(cents));
const fmtDate = d => new Date(d).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' });
const fmtDT = d => new Date(d).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const sideLbl = s => s === 'YES' ? 'Sim' : s === 'VOID' ? 'Anulado' : 'Não';
const cls = n => n >= 0 ? 'pos' : 'neg';
const isScalar = m => m.kind === 'scalar';
const implied = m => m.floor_value + (m.chance / 100) * (m.cap_value - m.floor_value);
const fmtVal = (m, v) => nf(v, Math.abs(m.cap_value - m.floor_value) >= 100 ? 0 : 2) + (m.unit || '');
// Combo (cesta de pernas montada pelo usuário)
let comboSlip = (() => { try { return JSON.parse(localStorage.getItem('comboSlip') || '[]'); } catch { return []; } })();
function saveSlip() { try { localStorage.setItem('comboSlip', JSON.stringify(comboSlip)); } catch {} renderSlipBar(); }
function renderSlipBar() {
  let bar = $('#slipBar');
  if (!bar) { bar = document.createElement('a'); bar.id = 'slipBar'; bar.href = '#/combo'; bar.className = 'slipbar'; document.body.appendChild(bar); }
  bar.hidden = !comboSlip.length;
  bar.innerHTML = `🧩 Combo com ${comboSlip.length} perna${comboSlip.length === 1 ? '' : 's'} →`;
}
function addLeg(leg) {
  const i = comboSlip.findIndex(l => l.event_id === leg.event_id);
  if (i >= 0) comboSlip.splice(i, 1, leg); else comboSlip.push(leg);
  if (comboSlip.length > 10) { comboSlip.pop(); toast('Máximo de 10 pernas.'); }
  saveSlip(); toast(`Adicionado ao combo: ${leg.side === 'YES' ? 'Sim' : 'Não'} em "${leg.title}".`);
}
const TIF_LBL = { gtc: 'Até cancelar', ioc: 'Imediata ou cancela', fok: 'Tudo ou nada' };
const REASON_LBL = { user: 'cancelada por você', expired: 'venceu', self_trade: 'autonegociação', ioc: 'resto cancelado (imediata)', fok: 'tudo ou nada',
  paused: 'mercado pausado', market_closed: 'mercado encerrado', amended: 'alterada', insufficient_funds: 'saldo insuficiente', admin: 'administração', bot_refresh: 'renovação do formador', exchange_paused: 'pausa geral', order_group: 'limite do grupo de ordens', market_voided: 'mercado anulado', floor_raised: 'piso de liquidação subiu', fee_change: 'taxa de maker subiu', tick_size_change: 'mudança na grade de preço', mm_off: 'robô desligado' };

async function toggleWatch(eventId, on) {
  if (!me) { location.hash = '#/entrar'; return; }
  await api('/watchlist/' + eventId, { method: on ? 'POST' : 'DELETE' });
}

async function api(path, opts = {}) {
  const res = await fetch('/api' + path, {
    method: opts.method || 'GET', credentials: 'same-origin',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Algo deu errado.');
  return data;
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 3200);
}

// ---------- tema ----------
function applyTheme(t) { document.documentElement.dataset.theme = t; try { localStorage.setItem('theme', t); } catch {} }
(() => { let t = null; try { t = localStorage.getItem('theme'); } catch {} applyTheme(t || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')); })();
$('#themeBtn').onclick = () => { applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); current?.refresh?.(); };

// ---------- sessão ----------
let exchange = { trading_active: true }, privateSite = true;
async function refreshMe() {
  const r = await api('/me'); me = r.user; exchange = r.exchange || exchange; privateSite = r.private !== false;
  if (me) connectStream();
  let ban = $('#exchangeBanner');
  if (!ban) { ban = document.createElement('div'); ban.id = 'exchangeBanner'; ban.className = 'xbanner'; document.body.prepend(ban); }
  ban.hidden = exchange.trading_active !== false;
  ban.textContent = exchange.trading_active === false
    ? `Negociação pausada em toda a plataforma.${exchange.exchange_estimated_resume_time ? ' Volta prevista: ' + new Date(exchange.exchange_estimated_resume_time).toLocaleString('pt-BR') + '.' : ''} Você ainda pode cancelar ordens.` : '';
  document.body.classList.toggle('logged', !!me);
  document.body.classList.toggle('admin', !!me?.is_admin);
  $('#balance').textContent = me ? `${F(me.balance)} Fichas` : '';
  const b = $('#bellCount'); if (b) { b.textContent = me?.unread || ''; b.hidden = !me?.unread; }
  const bonus = $('#bonusBtn'); if (bonus) bonus.hidden = !me?.bonus_available;
  let vb = $('#verifyBanner');
  if (!vb) { vb = document.createElement('a'); vb.id = 'verifyBanner'; vb.className = 'xbanner vbanner'; vb.href = '#/verificar'; document.body.prepend(vb); }
  vb.hidden = !(me && me.email_verified === false);
  vb.textContent = 'Confirme seu e-mail para começar a negociar: digite o código de 6 dígitos que enviamos. Clique aqui.';
}
let providers = null;
async function getProviders() { if (!providers) { try { providers = await api('/auth/providers'); } catch { providers = {}; } } return providers; }
const GOOGLE_ERR = { google_off: 'O login com Google ainda não está ativo.', google_cancelado: 'Login com Google cancelado.',
  google_estado: 'A sessão de login expirou. Tente de novo.', google_falhou: 'Não foi possível entrar com o Google. Tente de novo.',
  google_email: 'Sua conta Google não tem e-mail confirmado.',
  google_convite: 'O Palpita está fechado para convidados. Peça um convite à administração.' };
const GOOGLE_SVG = '<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';
$('#bonusBtn').onclick = async () => {
  try { const r = await api('/bonus', { method: 'POST' }); toast(`Bônus diário: +${F(r.amount)} Fichas!`); await refreshMe(); current?.refresh?.(); }
  catch (e) { toast(e.message); refreshMe(); }
};
$('#logoutBtn').onclick = async () => { await api('/logout', { method: 'POST' }); await refreshMe(); location.hash = '#/'; };

// ---------- tempo real ----------
let streamOn = false;
function connectStream() {
  if (streamOn || (privateSite && !me)) return;
  streamOn = true;
  try {
    const es = new EventSource('/api/stream');
    let t;
    es.onmessage = ev => {
      const d = JSON.parse(ev.data);
      if (!current) return;
      const hit = (current.kind === 'market' && d.type === 'market' && d.id === current.id)
        || (current.kind === 'event' && (d.type === 'market' || (d.type === 'comment' && d.event === current.id)))
        || (current.kind === 'home') || d.type === 'events';
      if (hit) { clearTimeout(t); t = setTimeout(() => { current?.refresh?.(); if (me) refreshMe(); }, 400); }
    };
  } catch {}
}

// ---------- componentes ----------
function statusBadge(m) {
  if (m.status === 'settled' && isScalar(m)) return `<span class="badge">Apurado: ${fmtVal(m, m.settle_value)} · Sim pagou ${pc(m.yes_payout)}¢</span>`;
  if (m.status === 'settled') return `<span class="badge badge-${m.outcome === 'YES' ? 'yes' : 'no'}">Resultado: ${sideLbl(m.outcome)}</span>`;
  if (m.status === 'determined' || m.status === 'amended') return `<span class="badge badge-warn">${m.status === 'amended' ? 'Resultado corrigido' : 'Resultado determinado'}: ${isScalar(m) ? fmtVal(m, m.settle_value) : sideLbl(m.outcome)} · paga ${fmtDate(m.settle_after)}</span>`;
  if (m.status === 'disputed') return `<span class="badge badge-warn">Resultado contestado (${isScalar(m) ? fmtVal(m, m.settle_value) : sideLbl(m.outcome)}): em análise</span>`;
  if (m.status === 'voided') return '<span class="badge">Anulado: dinheiro devolvido</span>';
  if (m.under_review) return '<span class="badge badge-warn">Resultado em revisão</span>';
  if (m.status === 'closed') return '<span class="badge">Encerrado</span>';
  if (m.paused) return '<span class="badge badge-warn">Pausado</span>';
  return `<span>Encerra ${fmtDate(m.close_at)}</span>`;
}
const yesBtnPrice = m => m.ask != null ? pc(m.ask) : '—';
const noBtnPrice = m => m.bid != null ? pc(cp(m.bid)) : '—';

function eventCard(e) {
  const single = e.markets.length === 1, m = e.markets[0];
  const href = single ? `#/mercado/${m.id}` : `#/evento/${e.id}`;
  const body = single ? `
    ${isScalar(m) ? `<div class="scalar-line"><span class="muted small">Valor esperado</span><b>${fmtVal(m, implied(m))}</b><span class="muted small">faixa ${fmtVal(m, m.floor_value)} – ${fmtVal(m, m.cap_value)}</span></div>`
      : `<div class="prob"><span class="pct">${m.chance}%</span><div class="bar"><i style="width:${m.chance}%"></i></div></div>`}
    <div class="btns"><span class="pill pill-yes">Sim ${yesBtnPrice(m)}¢</span><span class="pill pill-no">Não ${noBtnPrice(m)}¢</span></div>` : `
    <div class="outcomes">${e.markets.slice(0, 3).map(o => `<div class="orow"><span class="oname">${esc(o.title)}</span>
      <span class="ochance">${o.status === 'settled' ? (o.outcome === 'YES' ? '✔' : '—') : o.chance + '%'}</span></div>`).join('')}
      ${e.markets.length > 3 ? `<div class="more">+${e.markets.length - 3} resultado(s)</div>` : ''}</div>`;
  return `<a class="card mcard" href="${href}">
    <div class="cat"><span>${esc(e.category)}${e.markets.length > 1 ? ' · ' + e.markets.length + ' resultados' : ''}${isScalar(m) ? ' · escalar' : ''}</span>
      <button class="star ${e.watched ? 'on' : ''}" data-watch="${e.id}" title="${e.watched ? 'Remover dos favoritos' : 'Adicionar aos favoritos'}" aria-label="Favorito">${e.watched ? '★' : '☆'}</button></div>
    <div class="title">${esc(e.title)}</div>${body}
    <div class="meta"><span>Vol. ${nq(e.volume)} contratos</span>${single ? statusBadge(m) : (e.open ? `<span>Encerra ${fmtDate(e.close_at)}</span>` : '<span class="badge">Encerrado</span>')}</div>
  </a>`;
}

const PERIODS = { '1D': 864e5, '1S': 7 * 864e5, '1M': 30 * 864e5, 'Tudo': Infinity };
function drawChart(history, canvas, period = 'Tudo', mk = null) {
  if (!window.Chart) { setTimeout(() => drawChart(history, canvas, period, mk), 150); return; }
  if (!canvas || !canvas.isConnected) return;
  const since = Date.now() - PERIODS[period];
  const before = history.filter(h => new Date(h.t).getTime() < since).at(-1);
  history = history.filter(h => new Date(h.t).getTime() >= since);
  if (before) history = [{ t: new Date(since).toISOString(), p: before.p }, ...history];
  if (!history.length) return;
  const dark = document.documentElement.dataset.theme === 'dark';
  const color = dark ? '#34d399' : '#059669', grid = dark ? 'rgba(148,163,184,.12)' : 'rgba(15,23,42,.06)', muted = dark ? '#94a3b8' : '#64748b';
  const pts = history.length === 1 ? [history[0], { t: new Date().toISOString(), p: history[0].p }] : history.concat([{ t: new Date().toISOString(), p: history.at(-1).p }]);
  if (chart) chart.destroy();
  const sc = mk && isScalar(mk);
  const val = p => sc ? mk.floor_value + p / 100 * (mk.cap_value - mk.floor_value) : p;
  chart = new Chart(canvas, {
    type: 'line',
    data: { labels: pts.map(h => fmtDT(h.t)), datasets: [{ data: pts.map(h => val(h.p)), borderColor: color, borderWidth: 2.5,
      backgroundColor: color + '1a', fill: true, pointRadius: 0, stepped: 'before' }] },
    options: { maintainAspectRatio: false, animation: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => sc ? ` Valor esperado: ${fmtVal(mk, c.parsed.y)}` : ` Sim: ${c.parsed.y}%` } } },
      scales: { y: { min: sc ? mk.floor_value : 0, max: sc ? mk.cap_value : 100, ticks: { callback: v => sc ? fmtVal(mk, v) : v + '%', color: muted }, grid: { color: grid } },
        x: { ticks: { maxTicksLimit: 5, color: muted }, grid: { display: false } } } },
  });
}

let depthChart = null;
function drawDepth(bids, asks, canvas) {
  if (!window.Chart) { setTimeout(() => drawDepth(bids, asks, canvas), 150); return; }
  if (!canvas || !canvas.isConnected) return;
  const dark = document.documentElement.dataset.theme === 'dark';
  const muted = dark ? '#94a3b8' : '#64748b', grid = dark ? 'rgba(148,163,184,.12)' : 'rgba(15,23,42,.06)';
  let acc = 0; const b = [...bids].sort((x, y) => y.price - x.price).map(r => ({ x: r.price, y: (acc += r.qty) }));
  acc = 0; const a = [...asks].sort((x, y) => x.price - y.price).map(r => ({ x: r.price, y: (acc += r.qty) }));
  if (depthChart) depthChart.destroy();
  depthChart = new Chart(canvas, {
    type: 'line',
    data: { datasets: [
      { label: 'Compras de Sim', data: b.reverse(), borderColor: '#059669', backgroundColor: '#05966926', fill: true, stepped: true, pointRadius: 0 },
      { label: 'Vendas de Sim', data: a, borderColor: '#dc2626', backgroundColor: '#dc262626', fill: true, stepped: true, pointRadius: 0 } ] },
    options: { maintainAspectRatio: false, animation: false, parsing: false,
      plugins: { legend: { labels: { color: muted } }, tooltip: { callbacks: { label: c => ` ${c.dataset.label}: ${nq(c.parsed.y)} contratos até ${c.parsed.x}¢` } } },
      scales: { x: { type: 'linear', min: 0, max: 100, ticks: { callback: v => v + '¢', color: muted }, grid: { color: grid } },
        y: { beginAtZero: true, ticks: { color: muted }, grid: { color: grid } } } },
  });
}

function commentsHtml(eventId, comments) {
  return `<div class="card section"><h2>Comentários</h2>
    ${me ? `<form class="cform" id="cform"><input id="cbody" maxlength="1000" placeholder="O que você acha?"><button class="btn btn-primary">Enviar</button></form>` : '<p class="sub"><a href="#/entrar" class="link">Entre</a> para comentar.</p>'}
    <div id="clist">${comments.length ? comments.map(c => `<div class="comment"><b>${esc(c.name)}</b> <span class="muted">${fmtDT(c.created_at)}</span><div>${esc(c.body)}</div></div>`).join('') : '<div class="muted" style="padding:8px 0">Nenhum comentário ainda.</div>'}</div>
  </div>`;
}
function bindComments(eventId, after) {
  const f = $('#cform'); if (!f) return;
  f.onsubmit = async e => {
    e.preventDefault();
    try { await api(`/events/${eventId}/comments`, { method: 'POST', body: { body: $('#cbody').value } }); $('#cbody').value = ''; after(); }
    catch (err) { toast(err.message); }
  };
}

// ---------- páginas ----------
let homeQuery = '';
async function pageHome(params) {
  const cat = params.get('cat') || '';
  const norm = t => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const render = async () => {
    const events = await api('/events');
    const q = norm(homeQuery);
    let list = cat === 'favoritos' ? events.filter(e => e.watched) : cat ? events.filter(e => e.category === cat) : events;
    if (q) list = list.filter(e => norm(e.title + ' ' + e.category + ' ' + e.markets.map(m => m.title).join(' ')).includes(q));
    app.innerHTML = `
      <h1>Preveja o futuro</h1>
      <p class="sub">Negocie "Sim" ou "Não" sobre eventos reais com outras pessoas. O preço mostra a chance que o mercado dá para cada resultado. <a href="#/como-funciona" class="link">Como funciona</a></p>
      <input id="search" class="search" type="search" placeholder="Buscar mercados (ex.: dólar, Flamengo, Grammy)" value="${esc(homeQuery)}">
      <div class="chips"><a class="chip ${!cat ? 'active' : ''}" href="#/">Todos</a>
        ${me ? `<a class="chip ${cat === 'favoritos' ? 'active' : ''}" href="#/?cat=favoritos">★ Favoritos</a>` : ''}
        ${categories.map(c => `<a class="chip ${cat === c ? 'active' : ''}" href="#/?cat=${encodeURIComponent(c)}">${esc(c)}</a>`).join('')}</div>
      ${list.length ? `<div class="grid">${list.map(eventCard).join('')}</div>` : `<div class="empty">${q ? 'Nada encontrado para essa busca.' : cat === 'favoritos' ? 'Toque na ☆ de um mercado para acompanhá-lo aqui.' : 'Nenhum mercado nesta categoria ainda.'}</div>`}`;
    const sInput = $('#search');
    sInput.oninput = () => { homeQuery = sInput.value; clearTimeout(sInput._t); sInput._t = setTimeout(async () => { await render(); const n = $('#search'); n.focus(); n.setSelectionRange(n.value.length, n.value.length); }, 250); };
    $$('[data-watch]').forEach(b => b.onclick = async ev => { ev.preventDefault(); ev.stopPropagation();
      try { await toggleWatch(b.dataset.watch, !b.classList.contains('on')); await render(); } catch (e) { toast(e.message); } });
  };
  current = { kind: 'home', refresh: render };
  await render();
}

async function pageEvent(id) {
  const render = async () => {
    const d = await api('/events/' + id);
    if (d.markets.length === 1) { location.replace('#/mercado/' + d.markets[0].id); return; }
    app.innerHTML = `
      <div class="card section"><div class="badge">${esc(d.event.category)}</div>
        <h1>${esc(d.event.title)}</h1>
        ${d.event.description ? `<p class="sub">${esc(d.event.description)}</p>` : ''}
        ${d.event.mutually_exclusive ? '<p class="muted small">Só um resultado pode ser SIM. Quando ele for confirmado, os demais são liquidados como NÃO.</p>' : ''}
        <div class="table-wrap"><table class="otable"><thead><tr><th>Resultado</th><th class="num">Chance</th><th></th></tr></thead><tbody>
        ${d.markets.map(m => `<tr><td><a href="#/mercado/${m.id}" class="oname">${esc(m.title)}</a><div class="small muted">Vol. ${nq(m.volume)} · ${statusBadge(m)}</div></td>
          <td class="num"><b class="big">${m.chance}%</b></td>
          <td class="num nowrap">${m.status === 'open' && !m.paused ? `<a class="pill pill-yes" href="#/mercado/${m.id}?lado=YES">Sim ${yesBtnPrice(m)}¢</a>
            <a class="pill pill-no" href="#/mercado/${m.id}?lado=NO">Não ${noBtnPrice(m)}¢</a>` : ''}</td></tr>`).join('')}
        </tbody></table></div>
      </div>
      ${commentsHtml(id, d.comments)}`;
    bindComments(id, render);
  };
  current = { kind: 'event', id, refresh: render };
  await render();
}

const FEE_LABEL = { quadratic: 'Só taker paga', quadratic_with_maker_fees: 'Taker e maker pagam' };
async function pageMarket(id, params) {
  const state = { tab: 'BUY', side: params.get('lado') === 'NO' ? 'NO' : 'YES', type: 'limit', price: null, qty: 10, period: 'Tudo', bookView: 'table',
    tif: 'gtc', expires: '', postOnly: false, cancelOnPause: false, maxCost: '', stp: 'taker_at_cross', adv: false };
  let d = await api('/markets/' + id);
  if (state.price == null) state.price = state.side === 'YES' ? (d.market.ask ?? d.market.chance) : (d.market.bid != null ? cp(d.market.bid) : cp(d.market.chance));
  const multi = d.siblings.length > 1;

  app.innerHTML = `
    <div class="crumbs"><a href="#/">Mercados</a> ›
      ${multi ? `<a href="#/evento/${d.event.id}">${esc(d.event.title)}</a> › <span>${esc(d.market.title)}</span>` : `<span>${esc(d.event.category)}</span>`}</div>
    <div class="market-layout">
      <div>
        <div class="card" id="head"></div>
        <div class="card section"><h2>Livro de ofertas</h2><div id="book"></div></div>
        <div class="card section" id="myOrdersBox" hidden><h2>Suas ordens abertas</h2><div id="myOrders"></div></div>
        <div class="card section"><h2>Regras de resolução</h2><div id="rules"></div></div>
        <div class="card section"><h2>Negócios recentes</h2><div id="trades"></div></div>
        <div id="comments"></div>
      </div>
      <aside class="card trade" id="trade"></aside>
    </div>`;

  function renderHead() {
    const m = d.market;
    $('#head').innerHTML = `
      ${multi ? `<div class="sibs">${d.siblings.map(s => `<a href="#/mercado/${s.id}" class="chip ${s.id === m.id ? 'active' : ''}">${esc(s.title)}</a>`).join('')}</div>` : ''}
      <div class="headrow"><div class="badge">${esc(d.event.category)}${isScalar(m) ? ' · escalar' : ''}</div>
        <button class="star ${d.watched ? 'on' : ''}" id="starBtn" title="Favorito" aria-label="Favorito">${d.watched ? '★ Favorito' : '☆ Favoritar'}</button></div>
      <h1>${multi ? `${esc(d.event.title)} <span class="muted">— ${esc(m.title)}</span>` : esc(m.title)}</h1>
      ${isScalar(m) ? `<div class="bigprob"><b>${fmtVal(m, m.status === 'settled' ? m.settle_value : implied(m))}</b><span>${m.status === 'settled' ? 'valor apurado' : 'valor esperado pelo mercado'}</span>
          ${m.bid != null || m.ask != null ? `<span class="spread">Compra ${m.bid ?? '—'}¢ · Venda ${m.ask ?? '—'}¢</span>` : ''}</div>
        <div class="scalarbox">Contrato escalar: o <b>Sim</b> paga proporcionalmente ao valor final. ${fmtVal(m, m.floor_value)} ou menos → Sim recebe 0¢ · ${fmtVal(m, m.cap_value)} ou mais → Sim recebe 100¢ · no meio, proporcional. O <b>Não</b> recebe o restante. Preço atual do Sim: ${m.chance}¢.</div>`
      : `<div class="bigprob"><b>${m.chance}%</b><span>de chance de "Sim"</span>
        ${m.bid != null || m.ask != null ? `<span class="spread">Compra ${m.bid ?? '—'}¢ · Venda ${m.ask ?? '—'}¢</span>` : ''}</div>`}
      <div class="periods">${Object.keys(PERIODS).map(k => `<button data-period="${k}" class="${state.period === k ? 'active' : ''}">${k}</button>`).join('')}</div>
      <div class="chart-box"><canvas id="chart"></canvas></div>
      <div class="meta" style="margin-top:12px"><span>Volume: ${nq(m.volume)} contratos</span>${statusBadge(m)}</div>`;
    drawChart(d.history, $('#chart'), state.period, m);
    $$('[data-period]').forEach(b => b.onclick = () => { state.period = b.dataset.period; renderHead(); });
    $('#starBtn').onclick = async () => { try { await toggleWatch(d.event.id, !d.watched); d.watched = !d.watched; renderHead(); } catch (e) { toast(e.message); } };
  }

  function renderBook() {
    const asks = d.book.no.map(r => ({ price: 100 - r.price, qty: r.qty })).sort((a, b) => b.price - a.price); // vendas de SIM
    const bids = d.book.yes;                                                                                    // compras de SIM
    const max = Math.max(1, ...asks.map(r => r.qty), ...bids.map(r => r.qty));
    const row = (r, kind) => `<div class="brow ${kind}" data-price="${r.price}" data-kind="${kind}"><i style="width:${r.qty / max * 100}%"></i>
      <span class="bp">${pc(r.price)}¢</span><span class="bq">${nq(r.qty)}</span><span class="bt">${F(r.qty * r.price)}</span></div>`;
    const toggle = `<div class="periods bookview"><button data-bv="table" class="${state.bookView === 'table' ? 'active' : ''}">Tabela</button><button data-bv="depth" class="${state.bookView === 'depth' ? 'active' : ''}">Profundidade</button></div>`;
    if (state.bookView === 'depth' && (asks.length || bids.length)) {
      $('#book').innerHTML = toggle + '<div class="chart-box depth"><canvas id="depth"></canvas></div><p class="small muted">Verde: contratos que as pessoas querem comprar até cada preço. Vermelho: contratos à venda até cada preço.</p>';
      drawDepth(bids, asks, $('#depth'));
      $$('[data-bv]').forEach(b => b.onclick = () => { state.bookView = b.dataset.bv; renderBook(); });
      return;
    }
    $('#book').innerHTML = !asks.length && !bids.length ? '<div class="muted">Nenhuma oferta no momento. Coloque uma ordem limitada para abrir o livro.</div>' : toggle + `
      <div class="bhead"><span>Preço do Sim</span><span>Contratos</span><span>Total (Fichas)</span></div>
      <div class="blabel neg">Vendas de Sim (= compras de Não)</div>
      ${asks.slice(-8).map(r => row(r, 'ask')).join('') || '<div class="muted small">—</div>'}
      <div class="bmid">${d.market.bid != null && d.market.ask != null ? `Diferença: ${d.market.ask - d.market.bid}¢` : ''}</div>
      ${bids.slice(0, 8).map(r => row(r, 'bid')).join('') || '<div class="muted small">—</div>'}
      <div class="blabel pos">Compras de Sim</div>
      <p class="small muted">Clique em um preço para usá-lo na sua ordem.</p>`;
    $$('[data-bv]').forEach(b => b.onclick = () => { state.bookView = b.dataset.bv; renderBook(); });
    $$('#book .brow').forEach(el => el.onclick = () => {
      const p = +el.dataset.price;
      // Clicar numa venda de Sim = comprar Sim nesse preço; clicar numa compra de Sim = vender Sim nesse preço
      if (el.dataset.kind === 'ask') Object.assign(state, { tab: 'BUY', side: 'YES', type: 'limit', price: p });
      else Object.assign(state, { tab: 'SELL', side: 'YES', type: 'limit', price: p });
      renderPanel();
    });
  }

  function renderRules() {
    const m = d.market;
    $('#rules').innerHTML = `<div class="rules">${esc(m.rules)}</div>
      <div class="kv"><span>Fonte oficial</span><b>${esc(m.source) || '—'}</b></div>
      <div class="kv"><span>Encerramento</span><b>${new Date(m.close_at).toLocaleString('pt-BR')}</b></div>
      ${m.settlement_floor ? `<div class="kv"><span>Piso de liquidação</span><b>${pc(m.settlement_floor)}¢ já garantidos e pagos a quem tinha Sim. Agora o Sim custa preço − ${pc(m.settlement_floor)}¢ e recebe o valor final − ${pc(m.settlement_floor)}¢.</b></div>` : ''}
      <div class="kv"><span>Pagamento</span><b>${isScalar(m) ? `Proporcional: Sim recebe de 0¢ (${fmtVal(m, m.floor_value)}) a 100¢ (${fmtVal(m, m.cap_value)}); Não recebe o restante` : '100¢ (1 Ficha) por contrato vencedor'}</b></div>
      <div class="kv"><span>Taxa taker / maker</span><b>${nf(m.taker_fee_rate * 100, 2)}% / ${nf(m.maker_fee_rate * 100, 2)}% × C × P × (1−P)</b></div>
      ${d.fee ? `<div class="kv"><span>Origem da taxa</span><b>${d.fee.source === 'event' ? 'Ajuste deste evento' : 'Série ' + esc(d.fee.series)} · ${esc(FEE_LABEL[d.fee.type] || d.fee.type)} · multiplicador ${nf(d.fee.mult, 2)}</b></div>` : ''}
      ${(d.fee_changes || []).map(c => `<div class="kv"><span>Mudança agendada</span><b>${fmtDT(c.scheduled_at)}: ${c.taker != null ? `taker ${nf(c.taker * 100, 2)}% / maker ${nf(c.maker * 100, 2)}%` : 'volta à taxa da série'}</b></div>`).join('')}
      <div class="kv"><span>Limite de posição</span><b>perda máxima de ${F(m.max_loss_limit)} Fichas por pessoa</b></div>
      ${m.recurrence !== 'none' ? `<div class="kv"><span>Recorrência</span><b>${m.recurrence === 'daily' ? 'Diária' : 'Semanal'}</b></div>` : ''}`;
  }

  function renderTrades() {
    $('#trades').innerHTML = d.trades.length ? `<div class="table-wrap"><table><thead><tr><th>Quando</th><th>Lado do agressor</th><th class="num">Preço do Sim</th><th class="num">Contratos</th></tr></thead><tbody>
      ${d.trades.map(t => `<tr><td>${fmtDT(t.created_at)}</td><td><b class="${t.taker_side === 'YES' ? 'pos' : 'neg'}">${sideLbl(t.taker_side)}</b></td>
        <td class="num">${pc(t.yes_price)}¢</td><td class="num">${nq(t.qty)}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="muted">Nenhum negócio ainda.</div>';
  }

  function renderMyOrders() {
    $('#myOrdersBox').hidden = !d.orders.length;
    $('#myOrders').innerHTML = `<div class="table-wrap"><table><thead><tr><th>Ordem</th><th class="num">Preço</th><th class="num">Restante</th><th></th></tr></thead><tbody>
      ${d.orders.map(o => `<tr data-row="${o.id}"><td>Comprar <b class="${o.side === 'YES' ? 'pos' : 'neg'}">${sideLbl(o.side)}</b>
          <div class="small muted">${TIF_LBL[o.tif] || ''}${o.post_only ? ' · só maker' : ''}${o.expires_at ? ' · vence ' + fmtDT(o.expires_at) : ''}${o.client_order_id ? ' · id ' + esc(o.client_order_id) : ''}</div></td>
        <td class="num">${pc(o.price)}¢</td><td class="num">${nq(o.remaining)} / ${nq(o.qty)}</td>
        <td class="num nowrap"><button class="btn btn-ghost btn-sm" data-edit="${o.id}" data-p="${o.price}" data-q="${o.remaining}">Editar</button>
          <button class="btn btn-ghost btn-sm" data-cancel="${o.id}">Cancelar</button></td></tr>`).join('')}
      </tbody></table></div><p class="small muted">"Vender Sim" aparece aqui como "Comprar Não" pelo preço complementar (100¢ − preço), como na Kalshi.</p>`;
    $$('[data-cancel]').forEach(b => b.onclick = async () => {
      try { await api('/orders/' + b.dataset.cancel, { method: 'DELETE' }); toast('Ordem cancelada. Garantia devolvida.'); await reload(); } catch (e) { toast(e.message); }
    });
    $$('[data-edit]').forEach(b => b.onclick = () => {
      const row = $(`[data-row="${b.dataset.edit}"]`);
      row.innerHTML = `<td colspan="4"><div class="editrow">Preço <input type="number" step="any" min="0.1" max="99.9" value="${b.dataset.p}" class="ep">¢
        Contratos <input type="number" step="any" min="0.01" value="${b.dataset.q}" class="eq">
        <button class="btn btn-primary btn-sm es">Salvar</button><button class="btn btn-ghost btn-sm ex">Voltar</button>
        <div class="small muted">Diminuir a quantidade no mesmo preço mantém seu lugar na fila. Mudar o preço ou aumentar cria uma ordem nova (vai para o fim da fila).</div></div></td>`;
      row.querySelector('.ex').onclick = () => renderMyOrders();
      row.querySelector('.es').onclick = async () => {
        try { const r = await api(`/orders/${b.dataset.edit}/amend`, { method: 'POST', body: { price: +row.querySelector('.ep').value, qty: +row.querySelector('.eq').value } });
          toast(r.kept ? 'Ordem alterada (mesmo lugar na fila).' : 'Ordem substituída por uma nova.'); await refreshMe(); await reload(); }
        catch (e) { toast(e.message); }
      };
    });
  }

  function held(side) { const p = d.position; return p ? (side === 'YES' ? p.yes_qty : p.no_qty) : 0; }

  function renderPanel() {
    const m = d.market, panel = $('#trade');
    const pos = d.position && (d.position.yes_qty || d.position.no_qty) ? d.position : null;
    const posHtml = pos ? `<div class="section"><h2>Sua posição</h2>
      ${pos.yes_qty ? `<div class="kv"><span>Sim</span><b>${nq(pos.yes_qty)} contratos · custo médio ${nf(pos.yes_cost / pos.yes_qty, 1)}¢</b></div>` : ''}
      ${pos.no_qty ? `<div class="kv"><span>Não</span><b>${nq(pos.no_qty)} contratos · custo médio ${nf(pos.no_cost / pos.no_qty, 1)}¢</b></div>` : ''}
      <div class="kv"><span>Lucro realizado</span><b class="${cls(pos.realized)}">${SF(pos.realized)}</b></div></div>` : '';
    if (m.status !== 'open' || m.paused) {
      const det = ['determined', 'amended', 'disputed'].includes(m.status);
      const canDispute = pos && (m.status === 'determined' || m.status === 'amended') && new Date(m.settle_after) > new Date();
      panel.innerHTML = `<h2>${m.paused ? 'Negociação pausada' : 'Negociação encerrada'}</h2><p class="sub">${det
        ? `Resultado ${m.status === 'amended' ? 'corrigido' : 'determinado'}: <b>${isScalar(m) ? fmtVal(m, m.settle_value) : sideLbl(m.outcome)}</b>. ${m.status === 'disputed'
          ? 'Há uma contestação em análise; o pagamento espera a decisão.' : `O pagamento sai em ${fmtDate(m.settle_after)}, se ninguém contestar.`}`
        : m.status === 'voided'
        ? 'Este mercado foi <b>anulado</b>. Todos receberam de volta o que pagaram nas posições abertas e as taxas.' : m.status === 'settled'
        ? (isScalar(m) ? `Valor apurado: <b>${fmtVal(m, m.settle_value)}</b>. Cada Sim pagou ${pc(m.yes_payout)}¢ e cada Não pagou ${cp(m.yes_payout)}¢.` : `Resultado: <b>${sideLbl(m.outcome)}</b>. Os contratos vencedores já foram pagos.`)
        : m.under_review ? 'O resultado está em revisão pela administração.' : m.paused ? 'A administração pausou temporariamente este mercado.' : 'Aguardando a definição do resultado.'}</p>${posHtml}
        ${canDispute ? `<div class="section"><h2>Contestar o resultado</h2><p class="sub">Se você acha que o resultado está errado, explique com base na fonte oficial. A administração analisa antes de pagar.</p>
          <textarea id="dispReason" rows="3" maxlength="500" placeholder="Ex.: a fonte oficial publicou outro valor"></textarea>
          <button class="btn btn-primary" id="dispBtn">Enviar contestação</button></div>` : ''}`;
      if (canDispute) $('#dispBtn').onclick = async () => {
        try { await api(`/markets/${m.id}/disputes`, { method: 'POST', body: { reason: $('#dispReason').value } }); toast('Contestação enviada. O pagamento espera a análise.'); current?.refresh?.(); }
        catch (e) { toast(e.message); }
      };
      return;
    }
    if (!me) {
      panel.innerHTML = `<h2>Negociar</h2><p class="sub">Crie sua conta e ganhe ${F(cfg.start_balance)} Fichas para começar.</p>
        <a class="btn btn-primary btn-block" href="#/entrar">Entrar ou cadastrar</a>`;
      return;
    }
    const sell = state.tab === 'SELL';
    if (sell && !held('YES') && !held('NO')) state.tab = 'BUY';
    if (state.tab === 'SELL' && !held(state.side)) state.side = held('YES') ? 'YES' : 'NO';
    const yesP = sell ? (m.bid ?? '—') : (m.ask ?? '—');
    const noP = sell ? (m.ask != null ? cp(m.ask) : '—') : (m.bid != null ? cp(m.bid) : '—');
    panel.innerHTML = `
      <div class="tabs"><button data-tab="BUY" class="${state.tab === 'BUY' ? 'active' : ''}">Comprar</button>
        <button data-tab="SELL" class="${state.tab === 'SELL' ? 'active' : ''}" ${!held('YES') && !held('NO') ? 'disabled title="Você não tem contratos para vender"' : ''}>Vender</button></div>
      <div class="sides">
        <button class="side yes ${state.side === 'YES' ? 'active' : ''}" data-side="YES" ${state.tab === 'SELL' && !held('YES') ? 'disabled' : ''}>Sim ${yesP}${yesP === '—' ? '' : '¢'}</button>
        <button class="side no ${state.side === 'NO' ? 'active' : ''}" data-side="NO" ${state.tab === 'SELL' && !held('NO') ? 'disabled' : ''}>Não ${noP}${noP === '—' ? '' : '¢'}</button>
      </div>
      <div class="seg"><button data-type="limit" class="${state.type === 'limit' ? 'active' : ''}">Ordem limitada</button>
        <button data-type="market" class="${state.type === 'market' ? 'active' : ''}">A mercado</button></div>
      ${state.type === 'limit' ? `<label for="price">Preço limite (¢) — ${sell ? 'mínimo que aceita receber' : 'máximo que aceita pagar'}</label>
        <input id="price" type="number" min="${m.tick || 1}" max="${cp(m.tick || 1)}" step="${m.tick || 1}" value="${state.price}" inputmode="decimal">
        ${(m.tick || 1) < 1 ? `<div class="small muted">Este mercado aceita preços com décimo de centavo: ${(m.price_ranges || []).map(r => `de ${pc(r.start)}¢ a ${pc(r.end)}¢ em passos de ${pc(r.step)}¢`).join('; ')}.</div>` : ''}` : ''}
      <label for="qty">Contratos${sell ? ` (você tem ${nf(held(state.side), 0)})` : ''}</label>
      <input id="qty" type="number" min="${m.fractional ? 0.01 : 1}" step="${m.fractional ? 0.01 : 1}" inputmode="decimal" value="${sell ? Math.min(state.qty, held(state.side)) || held(state.side) : state.qty}" inputmode="numeric">
      <details class="adv" ${state.adv ? 'open' : ''}><summary>Opções avançadas</summary>
        ${state.type === 'limit' ? `<label for="tif">Validade</label><select id="tif">
          <option value="gtc" ${state.tif === 'gtc' ? 'selected' : ''}>Até cancelar (fica no livro)</option>
          <option value="ioc" ${state.tif === 'ioc' ? 'selected' : ''}>Imediata ou cancela (executa o possível)</option>
          <option value="fok" ${state.tif === 'fok' ? 'selected' : ''}>Tudo ou nada (executa inteira ou nada)</option></select>
        ${state.tif === 'gtc' ? `<label for="exp">Vence em (opcional)</label><input id="exp" type="datetime-local" value="${state.expires}">
          <label class="check"><input type="checkbox" id="po" ${state.postOnly ? 'checked' : ''}> Só maker (recusa se fosse executar na hora)</label>` : ''}` : ''}
        ${!sell ? `<label for="mc">Custo máximo com taxa (Fichas, opcional — vira "tudo ou nada")</label><input id="mc" type="number" min="0.01" step="0.01" value="${state.maxCost}">` : ''}
        <label for="stp">Se cruzar com uma ordem sua</label><select id="stp">
          <option value="taker_at_cross" ${state.stp === 'taker_at_cross' ? 'selected' : ''}>Cancelar esta ordem nova</option>
          <option value="maker" ${state.stp === 'maker' ? 'selected' : ''}>Cancelar a minha ordem antiga</option></select>
        <label class="check"><input type="checkbox" id="cop" ${state.cancelOnPause ? 'checked' : ''}> Cancelar se o mercado for pausado</label>
      </details>
      <div class="summary" id="summary"></div>
      <button class="btn btn-block ${state.side === 'YES' ? 'btn-yes' : 'btn-no'}" id="go">${sell ? 'Vender' : 'Comprar'} ${sideLbl(state.side)}</button>
      ${!isScalar(m) && !sell ? `<button class="btn btn-ghost btn-block" id="toCombo">🧩 Adicionar ${sideLbl(state.side)} ao combo</button>` : ''}
      <div class="err" id="err"></div>
      <div class="note">${isScalar(m) ? 'Escalar: Sim + Não sempre somam 100¢ na liquidação.' : 'Contrato vencedor paga 100¢.'} Disponível: ${F(me.balance)} Fichas.</div>
      ${posHtml}`;
    $$('[data-tab]', panel).forEach(b => b.onclick = () => { state.tab = b.dataset.tab; state.price = suggested(); renderPanel(); });
    $$('[data-side]', panel).forEach(b => b.onclick = () => { state.side = b.dataset.side; state.price = suggested(); renderPanel(); });
    $$('[data-type]', panel).forEach(b => b.onclick = () => { state.type = b.dataset.type; renderPanel(); });
    let t; const upd = () => { clearTimeout(t); t = setTimeout(updateQuote, 200); };
    if ($('#price')) $('#price').oninput = () => { state.price = +$('#price').value; upd(); };
    $('#qty').oninput = () => { state.qty = +$('#qty').value; upd(); };
    $('#go').onclick = submit;
    const adv = $('.adv', panel); adv.ontoggle = () => { state.adv = adv.open; };
    if ($('#tif')) $('#tif').onchange = () => { state.tif = $('#tif').value; renderPanel(); };
    if ($('#exp')) $('#exp').onchange = () => { state.expires = $('#exp').value; };
    if ($('#po')) $('#po').onchange = () => { state.postOnly = $('#po').checked; };
    if ($('#mc')) $('#mc').oninput = () => { state.maxCost = $('#mc').value; };
    $('#stp').onchange = () => { state.stp = $('#stp').value; };
    $('#cop').onchange = () => { state.cancelOnPause = $('#cop').checked; };
    if ($('#toCombo')) $('#toCombo').onclick = () => addLeg({ market_id: id, event_id: d.event.id, side: state.side,
      title: multi ? `${d.event.title} — ${m.title}` : m.title });
    updateQuote();
  }

  function suggested() {
    const m = d.market;
    if (state.tab === 'BUY') return state.side === 'YES' ? (m.ask ?? m.chance) : (m.bid != null ? cp(m.bid) : cp(m.chance));
    return state.side === 'YES' ? (m.bid ?? m.chance) : (m.ask != null ? cp(m.ask) : cp(m.chance));
  }

  async function updateQuote() {
    const box = $('#summary'); if (!box) return;
    const qty = +$('#qty').value || 0, price = state.type === 'limit' ? (+$('#price')?.value || 0) : null;
    if (qty <= 0 || (state.type === 'limit' && (price <= 0 || price >= 100))) { box.innerHTML = ''; return; }
    try {
      const q = await api(`/markets/${id}/quote?side=${state.side}&action=${state.tab}&type=${state.type}&qty=${qty}${price ? '&price=' + price : ''}`);
      const sell = state.tab === 'SELL';
      // Na venda, o motor compra o lado oposto: o preço recebido = 100 − preço pago
      const avg = q.filled ? (sell ? cp(q.avgPrice) : q.avgPrice) : 0;
      box.innerHTML = `
        ${q.filled ? `<div><span>Executa agora</span><b>${nq(q.filled)} a ${nf(avg, 1)}¢ (média)</b></div>` : ''}
        ${q.filled ? `<div><span>${sell ? 'Você recebe' : 'Custo'}</span><b>${F(sell ? q.filled * 100 - q.cost : q.cost)} Fichas</b></div>
          <div><span>Taxa (taker)</span><b>${F(q.fees)} Fichas</b></div>` : ''}
        ${q.resting ? `<div><span>Fica no livro</span><b>${nq(q.resting)} a ${pc(price)}¢</b></div>` : ''}
        ${!sell && q.resting ? `<div><span>Garantia travada</span><b>${F(q.restingCollateral)} Fichas</b></div>` : ''}
        ${!q.filled && !q.resting ? '<div class="muted">Sem ofertas para executar a mercado agora.</div>' : ''}
        ${!sell ? `<div><span>${isScalar(d.market) ? 'Recebe no máximo' : 'Recebe se acertar'}</span><b class="pos">${F(q.payoutIfWin)} Fichas</b></div>` : ''}`;
    } catch (e) { box.innerHTML = `<div class="neg">${esc(e.message)}</div>`; }
  }

  async function submit() {
    const btn = $('#go'); btn.disabled = true; $('#err').textContent = '';
    const body = { marketId: id, side: state.side, action: state.tab, type: state.type, qty: +$('#qty').value,
      stp: state.stp, cancel_on_pause: state.cancelOnPause };
    if (state.type === 'limit') { body.price = +$('#price').value; body.tif = state.tif;
      if (state.tif === 'gtc' && state.expires) body.expires_at = new Date(state.expires).toISOString();
      if (state.tif === 'gtc' && state.postOnly) body.post_only = true; }
    if (state.tab === 'BUY' && state.maxCost) body.max_cost = Math.round(Number(state.maxCost) * 100);
    try {
      const r = await api('/orders', { method: 'POST', body });
      const msg = r.filled ? `Executado: ${nq(r.filled)} contrato(s).` : '';
      const why = r.cancelReason && r.status === 'cancelled' ? ` Resto cancelado: ${REASON_LBL[r.cancelReason] || r.cancelReason}.` : '';
      toast(`${msg}${r.resting ? ` ${nq(r.resting)} no livro aguardando.` : ''}${why}`.trim() || 'Ordem enviada.');
      await refreshMe(); await reload();
    } catch (e) { $('#err').textContent = e.message; btn.disabled = false; }
  }

  async function loadComments() {
    const ev = await api('/events/' + d.event.id);
    if (!$('#comments')) return;
    $('#comments').innerHTML = commentsHtml(d.event.id, ev.comments);
    bindComments(d.event.id, loadComments);
  }

  async function reload(silent) {
    d = await api('/markets/' + id);
    if (!$('#head')) return;
    renderHead(); renderBook(); renderTrades(); renderMyOrders(); renderRules();
    if (!silent) renderPanel(); else updateQuote();
  }
  current = { kind: 'market', id, refresh: () => reload(true) };
  renderHead(); renderBook(); renderTrades(); renderMyOrders(); renderRules(); renderPanel();
  await loadComments();
}

async function pagePortfolio() {
  if (!me) { location.hash = '#/entrar'; return; }
  const render = async () => {
    const [p, orders, keys, kkeys] = await Promise.all([api('/portfolio'), api('/orders?status=open'), api('/keys'), api('/kalshi-keys')]);
    app.innerHTML = `
      <h1>Carteira</h1><p class="sub">Suas Fichas, posições, ordens e histórico. <a href="#/premios" class="link">Prêmios e convites</a></p>
      <div class="stats">
        <div class="card stat"><div class="lbl">Disponível</div><div class="val">${F(p.balance)}</div></div>
        <div class="card stat"><div class="lbl">Garantia em ordens</div><div class="val">${F(p.reserved)}</div></div>
        <div class="card stat"><div class="lbl">Valor das posições</div><div class="val">${F(p.invested)}</div></div>
        <div class="card stat"><div class="lbl">Patrimônio total</div><div class="val">${F(p.total)}</div></div>
        <div class="card stat"><div class="lbl">Lucro / prejuízo</div><div class="val ${cls(p.pnl)}">${SF(p.pnl)}</div></div>
        <div class="card stat"><div class="lbl">Taxas pagas</div><div class="val">${F(p.fees)}</div></div>
        ${p.interest_enabled || p.interest_total ? `<div class="card stat"><div class="lbl">Rendimento recebido</div><div class="val">${F(p.interest_total)}</div></div>` : ''}
        ${p.interest_enabled ? `<div class="card stat"><div class="lbl">Rendimento do mês (a receber)</div><div class="val">${F(p.interest_accrued)}</div></div>` : ''}
      </div>
      <p class="small muted">${p.interest_enabled ? `Rendimento de ${nf(p.interest_apy * 100, 2)}% ao ano sobre saldo + garantias + posições, calculado todo dia e pago no último dia do mês (saldo médio mínimo de ${F(cfg.interest_min_avg)} Fichas). Bônus e rendimento não contam como lucro.` : 'Bônus não conta como lucro.'}</p>
      <div class="card"><h2>Posições</h2>${p.positions.length ? `<div class="table-wrap"><table><thead><tr><th>Mercado</th><th>Lado</th><th class="num">Contratos</th>
        <th class="num">Custo médio</th><th class="num">Preço atual</th><th class="num">Valor</th><th class="num">L/P</th><th class="num">Se acertar</th></tr></thead><tbody>
        ${p.positions.map(x => `<tr><td><a href="#/mercado/${x.market_id}" class="link">${esc(x.event_title)}${x.title !== x.event_title ? ' — ' + esc(x.title) : ''}</a></td>
          <td><b class="${x.side === 'YES' ? 'pos' : 'neg'}">${sideLbl(x.side)}</b></td><td class="num">${nq(x.qty)}</td><td class="num">${nf(x.avg, 1)}¢</td>
          <td class="num">${pc(x.price)}¢</td><td class="num">${F(x.value)}</td><td class="num ${cls(x.pnl)}">${SF(x.pnl)}</td><td class="num">${F(x.payout)}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">Nenhuma posição aberta. <a href="#/" class="link">Veja os mercados</a>.</div>'}</div>
      <div class="card section"><h2>Combos</h2>${p.combos.length ? `<div class="table-wrap"><table><thead><tr><th>Combo</th><th>Pernas</th><th>Seu lado</th><th class="num">Contratos</th><th class="num">Pago</th><th class="num">Valor agora</th><th>Situação</th><th></th></tr></thead><tbody>
        ${p.combos.map(c => `<tr><td>#${c.id}</td><td>${c.legs.map(l => `<div class="small"><b class="${l.side === 'YES' ? 'pos' : 'neg'}">${sideLbl(l.side)}</b> ${esc(l.title)}${l.status === 'settled' ? (l.outcome === l.side ? ' ✔' : ' ✘') : ''}</div>`).join('')}</td>
          <td><b class="${c.my_side === 'YES' ? 'pos' : 'neg'}">${c.my_side === 'YES' ? 'Sim (todas acertam)' : 'Não (alguma erra)'}</b></td>
          <td class="num">${nq(c.qty)}</td><td class="num">${pc(c.price)}¢</td><td class="num">${c.status === 'open' ? `${F(c.value)} (${nf(c.fair, 1)}%)` : '—'}</td>
          <td>${(c.status === 'won' || c.status === 'lost' ? (c.won ? '<b class="pos">Ganhou</b>' : '<span class="neg">Perdeu</span>') : { open: 'Aberto', sold: 'Vendido', voided: 'Desfeito (perna anulada)' }[c.status])}${c.status !== 'open' && c.payout ? ' · ' + F(c.payout) : ''}</td>
          <td class="num">${c.sellable ? `<button class="btn btn-ghost btn-sm" data-sellcombo="${c.id}">Vender</button>` : ''}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="muted">Nenhum combo. Em qualquer mercado, use "Adicionar ao combo".</div>'}</div>
      <div class="card section"><h2>Ordens abertas</h2>${orders.length ? `<div class="table-wrap"><table><thead><tr><th>Mercado</th><th>Ordem</th><th class="num">Preço</th><th class="num">Restante</th><th></th></tr></thead><tbody>
        ${orders.map(o => `<tr><td><a href="#/mercado/${o.market_id}" class="link">${esc(o.event_title)}${o.title !== o.event_title ? ' — ' + esc(o.title) : ''}</a></td>
          <td>Comprar <b class="${o.side === 'YES' ? 'pos' : 'neg'}">${sideLbl(o.side)}</b></td><td class="num">${pc(o.price)}¢</td><td class="num">${nq(o.remaining)}/${nq(o.qty)}</td>
          <td class="num"><button class="btn btn-ghost btn-sm" data-cancel="${o.id}">Cancelar</button></td></tr>`).join('')}</tbody></table></div>` : '<div class="muted">Nenhuma ordem aberta.</div>'}</div>
      <div class="card section"><h2>Negócios</h2>${p.trades.length ? `<div class="table-wrap"><table><thead><tr><th>Quando</th><th>Mercado</th><th>Comprou</th><th class="num">Preço</th><th class="num">Contratos</th><th class="num">Taxa</th><th>Tipo</th></tr></thead><tbody>
        ${p.trades.map(t => `<tr><td>${fmtDT(t.created_at)}</td><td><a href="#/mercado/${t.market_id}" class="link">${esc(t.event_title)}${t.title !== t.event_title ? ' — ' + esc(t.title) : ''}</a></td>
          <td><b class="${t.side === 'YES' ? 'pos' : 'neg'}">${sideLbl(t.side)}</b></td><td class="num">${t.side === 'YES' ? t.yes_price : cp(t.yes_price)}¢</td>
          <td class="num">${nq(t.qty)}</td><td class="num">${F(t.fee)}</td><td>${t.role === 'taker' ? 'Taker' : 'Maker'}</td></tr>`).join('')}</tbody></table></div>` : '<div class="muted">Nenhum negócio ainda.</div>'}</div>
      <div class="card section"><h2>Liquidações</h2>${p.settlements.length ? `<div class="table-wrap"><table><thead><tr><th>Quando</th><th>Mercado</th><th>Resultado</th><th class="num">Recebido</th></tr></thead><tbody>
        ${p.settlements.map(s => `<tr><td>${fmtDT(s.created_at)}</td><td>${esc(s.event_title)}${s.title !== s.event_title ? ' — ' + esc(s.title) : ''}</td>
          <td>${sideLbl(s.outcome)}</td><td class="num pos">${F(s.payout)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="muted">Nenhuma liquidação ainda.</div>'}</div>
      <div class="card section"><h2>Chaves de API</h2>
        <p class="sub small">Use para negociar por programa: envie o cabeçalho <code>Authorization: Bearer SUA_CHAVE</code>. Veja os endpoints em <a href="#/como-funciona" class="link">Como funciona</a>.</p>
        <div id="newKey"></div>
        ${keys.length ? `<table><tbody>${keys.map(k => `<tr><td><code>${esc(k.prefix)}…</code></td><td class="muted">Criada ${fmtDT(k.created_at)}${k.last_used_at ? ' · usada ' + fmtDT(k.last_used_at) : ''}</td>
          <td class="num"><button class="btn btn-ghost btn-sm" data-delkey="${k.id}">Apagar</button></td></tr>`).join('')}</tbody></table>` : ''}
        <button class="btn btn-primary" id="mkKey" style="margin-top:10px">Gerar nova chave</button>
        <h3 style="margin-top:22px">Chaves no formato da Kalshi</h3>
        <p class="sub small">Para robôs feitos para a Kalshi: troque o endereço base por <code>${esc(location.origin)}/trade-api/v2</code> (e o WebSocket por <code>${esc(location.origin.replace('http', 'ws'))}/trade-api/ws/v2</code>). As requisições são assinadas com a sua chave privada (RSA-PSS ou Ed25519), como na Kalshi. Mercados usam o código <code>PAL-M&lt;número&gt;</code>.</p>
        <div id="newKKey"></div>
        ${kkeys.length ? `<table><tbody>${kkeys.map(k => `<tr><td><code>${esc(k.id)}</code><div class="small muted">${esc(k.name || '')} · ${k.kind === 'ed25519' ? 'Ed25519' : 'RSA'}</div></td><td class="muted">Criada ${fmtDT(k.created_at)}${k.last_used_at ? ' · usada ' + fmtDT(k.last_used_at) : ''}</td>
          <td class="num"><button class="btn btn-ghost btn-sm" data-delkkey="${k.id}">Apagar</button></td></tr>`).join('')}</tbody></table>` : ''}
        <div class="admin-row" style="margin-top:10px"><button class="btn btn-primary" data-mkkkey="rsa">Gerar chave RSA</button><button class="btn btn-ghost" data-mkkkey="ed25519">Gerar chave Ed25519</button></div>
      </div>`;
    $$('[data-delkkey]').forEach(b => b.onclick = async () => { await api('/kalshi-keys/' + b.dataset.delkkey, { method: 'DELETE' }); render(); });
    $$('[data-mkkkey]').forEach(b => b.onclick = async () => {
      try { const k = await api('/kalshi-keys', { method: 'POST', body: { kind: b.dataset.mkkkey, name: 'Robô' } }); await render();
        $('#newKKey').innerHTML = `<div class="keybox">Guarde agora a chave privada — o Palpita não fica com ela e não mostra de novo.<br>KALSHI-ACCESS-KEY: <code>${esc(k.id)}</code><pre style="white-space:pre-wrap;font-size:11px">${esc(k.private_key)}</pre></div>`; }
      catch (e) { toast(e.message); }
    });
    $$('[data-cancel]').forEach(b => b.onclick = async () => { try { await api('/orders/' + b.dataset.cancel, { method: 'DELETE' }); toast('Ordem cancelada.'); await refreshMe(); render(); } catch (e) { toast(e.message); } });
    $$('[data-sellcombo]').forEach(b => b.onclick = async () => {
      try {
        const q = await api(`/combos/${b.dataset.sellcombo}/sell-quote`, { method: 'POST' });
        b.outerHTML = `<button class="btn btn-primary btn-sm" id="cs${b.dataset.sellcombo}">Receber ${F(q.receive)} (${pc(q.price)}¢) — confirmar</button>`;
        const c = $('#cs' + b.dataset.sellcombo); const t = setTimeout(() => render(), 15000);
        c.onclick = async () => { clearTimeout(t); try { await api('/combos/accept', { method: 'POST', body: { quoteId: q.quoteId } }); toast('Combo vendido.'); await refreshMe(); render(); } catch (e) { toast(e.message); render(); } };
      } catch (e) { toast(e.message); }
    });
    $$('[data-delkey]').forEach(b => b.onclick = async () => { await api('/keys/' + b.dataset.delkey, { method: 'DELETE' }); render(); });
    $('#mkKey').onclick = async () => {
      try { const { key } = await api('/keys', { method: 'POST' }); await render();
        $('#newKey').innerHTML = `<div class="keybox">Copie e guarde agora — ela não será mostrada de novo:<br><code>${esc(key)}</code></div>`; }
      catch (e) { toast(e.message); }
    };
  };
  current = { kind: 'portfolio', refresh: () => {} };
  await render();
}

async function pageRanking() {
  const list = await api('/leaderboard');
  current = { kind: 'ranking' };
  app.innerHTML = `<h1>Ranking</h1><p class="sub">Patrimônio = saldo + garantias em ordens + valor das posições pelo preço atual.</p>
    <div class="card">${list.length ? `<div class="table-wrap"><table><thead><tr><th>#</th><th>Jogador</th><th class="num">Patrimônio</th><th class="num">Lucro</th></tr></thead><tbody>
    ${list.map((u, i) => `<tr><td>${i < 3 ? ['🥇', '🥈', '🥉'][i] : i + 1}</td><td>${esc(u.name)}</td><td class="num">${F(u.total)}</td><td class="num ${cls(u.pnl)}">${SF(u.pnl)}</td></tr>`).join('')}
    </tbody></table></div>` : '<div class="empty">Ainda não há jogadores.</div>'}</div>`;
}

async function pageNotifications() {
  if (!me) { location.hash = '#/entrar'; return; }
  const list = await api('/notifications');
  await api('/notifications/read', { method: 'POST' }); refreshMe();
  current = { kind: 'notifications' };
  app.innerHTML = `<h1>Notificações</h1><div class="card">${list.length ? list.map(n => `<a class="notif ${n.read ? '' : 'unread'}" href="${esc(n.link || '#/')}">
    <div>${esc(n.text)}</div><div class="small muted">${fmtDT(n.created_at)}</div></a>`).join('') : '<div class="empty">Nenhuma notificação.</div>'}</div>`;
}

async function pageAuth(params) {
  if (me) { location.hash = '#/'; return; }
  current = { kind: 'auth' };
  let mode = params?.get('modo') === 'criar' ? 'register' : 'login';
  const prov = await getProviders();
  const gErr = GOOGLE_ERR[params?.get('erro')] || '';
  function render() {
    const reg = mode === 'register';
    const back = encodeURIComponent(returnTo && returnTo !== '#/entrar' ? returnTo : '#/');
    app.innerHTML = `<div class="card auth-box"><h2>${reg ? 'Criar conta' : 'Entrar'}</h2>
      <p class="sub">${reg ? `Ganhe ${F(cfg.start_balance)} Fichas para começar.` : 'Bem-vindo de volta!'}</p>
      ${prov.google ? `<a class="btn btn-google btn-block" href="/api/auth/google?voltar=${back}">${GOOGLE_SVG}<span>Continuar com Google</span></a>` : ''}
      ${prov.google ? '<div class="or"><span>ou com e-mail</span></div>' : ''}
      ${gErr ? `<div class="err">${esc(gErr)}</div>` : ''}
      <form id="authForm">
        ${reg ? '<label for="name">Nome</label><input id="name" required autocomplete="name">' : ''}
        <label for="email">E-mail</label><input id="email" type="email" required autocomplete="email">
        <label for="password">Senha</label><input id="password" type="password" required minlength="6" autocomplete="${reg ? 'new-password' : 'current-password'}">
        <button class="btn btn-primary btn-block" style="margin-top:16px">${reg ? 'Criar conta' : 'Entrar'}</button>
        <div class="err" id="authErr"></div></form>
      <div class="switch">${reg ? 'Já tem conta? <a id="sw">Entrar</a>' : 'Novo por aqui? <a id="sw">Criar conta</a> · <a href="#/esqueci">Esqueci minha senha</a>'}</div>
      <div class="switch" style="font-size:.8rem;opacity:.75">Ao continuar, você aceita os <a href="/termos.html" target="_blank">Termos de Uso</a> e a <a href="/privacidade.html" target="_blank">Política de Privacidade</a>.</div></div>`;
    $('#sw').onclick = () => { mode = reg ? 'login' : 'register'; render(); };
    $('#authForm').onsubmit = async e => {
      e.preventDefault();
      const body = { email: $('#email').value, password: $('#password').value };
      if (reg) body.name = $('#name').value;
      try { const r = await api(reg ? '/register' : '/login', { method: 'POST', body });
        if (r.mfa) { pageLoginCode(r.email); return; }
        await refreshMe();
        if (!categories.length) categories = await api('/categories').catch(() => []);
        if (r.verify) { toast('Conta criada! Enviamos um código para o seu e-mail.'); location.hash = '#/verificar'; return; }
        toast(reg ? `Conta criada! Você ganhou ${F(cfg.start_balance)} Fichas.` : 'Bem-vindo!'); location.hash = returnTo || '#/'; }
      catch (err) { $('#authErr').textContent = err.message; }
    };
  }
  render();
}

// Segundo passo do login por e-mail e senha: código enviado ao e-mail (como na Kalshi)
function pageLoginCode(maskedEmail) {
  app.innerHTML = `<div class="card auth-box"><h2>Código de acesso</h2>
    <p class="sub">Por segurança, enviamos um código de 6 dígitos para <b>${esc(maskedEmail || 'o seu e-mail')}</b>. Confira também o spam. O código vale 15 minutos.</p>
    <form id="lcForm"><label for="lcode">Código</label>
      <input id="lcode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" class="codein" required>
      <label class="check" style="display:flex;gap:8px;align-items:center;margin-top:12px;font-weight:400">
        <input type="checkbox" id="lremember" style="width:auto"> Confiar neste aparelho por 30 dias</label>
      <button class="btn btn-primary btn-block" style="margin-top:16px">Entrar</button><div class="err" id="lcErr"></div></form>
    <div class="switch"><a id="lresend">Reenviar código</a> · <a href="#/entrar" id="lback">Voltar</a></div></div>`;
  $('#lcode').focus();
  $('#lcForm').onsubmit = async e => {
    e.preventDefault();
    try { await api('/login/code', { method: 'POST', body: { code: $('#lcode').value, remember: $('#lremember').checked } });
      await refreshMe(); toast('Bem-vindo!'); location.hash = returnTo || '#/'; }
    catch (err) { $('#lcErr').textContent = err.message; }
  };
  $('#lresend').onclick = async () => { try { await api('/login/code/resend', { method: 'POST' }); toast('Código reenviado.'); } catch (err) { $('#lcErr').textContent = err.message; } };
  $('#lback').onclick = e => { e.preventDefault(); pageAuth(new URLSearchParams()); };
}

function pageVerify() {
  current = { kind: 'auth' };
  if (!me) { location.hash = '#/entrar'; return; }
  if (me.email_verified) { location.hash = '#/'; return; }
  app.innerHTML = `<div class="card auth-box"><h2>Confirme seu e-mail</h2>
    <p class="sub">Enviamos um código de 6 dígitos para <b>${esc(me.email)}</b>. Confira também o spam. O código vale 15 minutos.</p>
    <form id="vForm"><label for="vcode">Código</label>
      <input id="vcode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" class="codein" required>
      <button class="btn btn-primary btn-block" style="margin-top:16px">Confirmar</button><div class="err" id="vErr"></div></form>
    <div class="switch"><a id="resend">Reenviar código</a> · <a id="vout">Usar outra conta</a></div></div>`;
  $('#vcode').focus();
  $('#vForm').onsubmit = async e => {
    e.preventDefault();
    try { await api('/email/verify', { method: 'POST', body: { code: $('#vcode').value } }); await refreshMe();
      toast('E-mail confirmado! Você já pode negociar.'); location.hash = returnTo && returnTo !== '#/verificar' ? returnTo : '#/'; }
    catch (err) { $('#vErr').textContent = err.message; }
  };
  $('#resend').onclick = async () => { try { await api('/email/resend', { method: 'POST' }); toast('Código reenviado.'); } catch (err) { $('#vErr').textContent = err.message; } };
  $('#vout').onclick = async () => { await api('/logout', { method: 'POST' }); await refreshMe(); location.hash = '#/entrar'; };
}

async function pageQuoteRfqs() {
  current = { kind: 'cotar' };
  if (!me) { location.hash = '#/entrar'; return; }
  const load = async () => {
    const list = await api('/rfqs?role=maker');
    app.innerHTML = `<div class="card section"><h1>Cotar combos</h1>
      <p class="sub">Pedidos de cotação abertos por outras pessoas. Como na Kalshi, sua cotação vale para a quantidade toda e só quem pediu a vê. Informe quanto você paga por contrato pelo Sim e/ou pelo Não do combo (0 = não cota aquele lado; a soma vai até 100¢). Se aceitarem, você fica com o lado oposto ao de quem pediu e o valor sai do seu saldo na hora.</p>
      ${list.length ? list.map(r => `<div class="card" style="margin:10px 0"><div><b>Pedido #${r.id}</b> · ${nq(r.qty)} contratos · chance de todas acertarem ${nf(r.fair, 1)}%</div>
        ${r.legs.map(l => `<div class="small"><b class="${l.side === 'YES' ? 'pos' : 'neg'}">${sideLbl(l.side)}</b> ${esc(l.title)}</div>`).join('')}
        <div class="row" style="gap:8px;align-items:end;margin-top:8px">
          <div><label>Você paga pelo Sim (¢)</label><input type="number" min="0" max="99" id="y${r.id}" value="${r.my_quote?.yes_bid ?? 0}"></div>
          <div><label>Você paga pelo Não (¢)</label><input type="number" min="0" max="99" id="n${r.id}" value="${r.my_quote?.no_bid ?? 0}"></div>
          <button class="btn btn-primary btn-sm" data-q="${r.id}">${r.my_quote ? 'Substituir cotação' : 'Enviar cotação'}</button>
          ${r.my_quote ? `<button class="btn btn-ghost btn-sm" data-w="${r.id}">Retirar</button>` : ''}</div></div>`).join('') : '<div class="empty">Nenhum pedido aberto agora.</div>'}</div>`;
    $$('[data-q]').forEach(b => b.onclick = async () => {
      const id = b.dataset.q;
      try { await api(`/rfqs/${id}/quotes`, { method: 'POST', body: { yes_bid: +$('#y' + id).value || 0, no_bid: +$('#n' + id).value || 0 } }); toast('Cotação enviada.'); load(); }
      catch (e) { toast(e.message); }
    });
    $$('[data-w]').forEach(b => b.onclick = async () => { try { await api(`/rfqs/${b.dataset.w}/quotes`, { method: 'DELETE' }); toast('Cotação retirada.'); load(); } catch (e) { toast(e.message); } });
  };
  await load();
}

function pageCombo() {
  current = { kind: 'combo' };
  let rfq = null, timer = null, qty = 10;
  const legsBody = () => comboSlip.map(l => ({ marketId: l.market_id, side: l.side }));
  const paintRfq = () => {
    const box = $('#cquote'); if (!box || !rfq) return;
    const left = Math.max(0, Math.ceil((new Date(rfq.expires_at).getTime() - Date.now()) / 1000));
    if (rfq.status !== 'open' || !left) { box.innerHTML = '<div class="muted">O pedido de cotação terminou. Peça de novo.</div>'; $('#askq').hidden = false; clearInterval(timer); return; }
    const fee = p => Math.ceil(0.07 * rfq.qty * p * (100 - p) / 100);
    box.innerHTML = `<div><span>Chance de todas acertarem (mercado)</span><b>${nf(rfq.fair, 1)}%</b></div>
      <div><span>Pedido aberto a todos os formadores</span><b>${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}</b></div>
      <div class="table-wrap"><table><thead><tr><th>Formador</th><th>Ficar com o Sim</th><th>Ficar com o Não</th></tr></thead><tbody>
      ${rfq.quotes.map(q => `<tr><td>${esc(q.maker)}</td>
        <td>${q.yes_price ? `<button class="btn btn-primary btn-sm" data-acc="${q.id}" data-side="YES">${pc(q.yes_price)}¢ · ${F(q.yes_price * rfq.qty + fee(q.yes_price))}</button>` : '—'}</td>
        <td>${q.no_price ? `<button class="btn btn-ghost btn-sm" data-acc="${q.id}" data-side="NO">${q.no_price}¢ · ${F(q.no_price * rfq.qty + fee(q.no_price))}</button>` : '—'}</td></tr>`).join('')}
      </tbody></table></div>
      <div class="small muted">O Sim recebe ${F(100 * rfq.qty)} Fichas se todas as pernas acertarem; o Não recebe o mesmo se alguma errar. Os valores dos botões já incluem a taxa.</div>
      <button class="btn btn-ghost btn-sm" id="rfqCancel">Cancelar pedido</button>`;
    $$('[data-acc]').forEach(b => b.onclick = async () => {
      try {
        const r = await api(`/rfqs/${rfq.id}/accept`, { method: 'POST', body: { quoteId: +b.dataset.acc, side: b.dataset.side } });
        toast(`Combo fechado: você ficou com o ${r.side === 'YES' ? 'Sim' : 'Não'} a ${pc(r.price)}¢. Acompanhe na Carteira.`);
        clearInterval(timer); comboSlip = []; saveSlip(); await refreshMe(); location.hash = '#/carteira';
      } catch (e) { toast(e.message); }
    });
    $('#rfqCancel').onclick = async () => { try { await api(`/rfqs/${rfq.id}`, { method: 'DELETE' }); } catch {} rfq = null; render(); };
  };
  const render = () => {
    clearInterval(timer);
    app.innerHTML = `<div class="card section"><h1>🧩 Combo</h1>
      <p class="sub">Junte de 2 a 10 previsões de eventos diferentes num contrato só. O Sim paga <b>100¢ por contrato se TODAS as pernas acertarem</b>; o Não paga se qualquer uma errar. Como na Kalshi, você pede cotação, qualquer formador pode responder, e você escolhe a melhor e o lado.</p>
      ${comboSlip.length ? `<div class="legs">${comboSlip.map((l, i) => `<div class="leg"><b class="${l.side === 'YES' ? 'pos' : 'neg'}">${sideLbl(l.side)}</b> <a href="#/mercado/${l.market_id}" class="link">${esc(l.title)}</a>
        <button class="btn btn-ghost btn-sm" data-rm="${i}">Remover</button></div>`).join('')}</div>` : '<div class="empty">Nenhuma perna ainda. Abra um mercado e toque em "Adicionar ao combo".</div>'}
      ${comboSlip.length ? `<label for="cq">Contratos</label><input id="cq" type="number" min="1" value="${qty}">
        <div id="cquote" class="summary"></div>
        <button class="btn btn-primary btn-block" id="askq" ${comboSlip.length < 2 ? 'disabled' : ''}>${comboSlip.length < 2 ? 'Adicione pelo menos 2 pernas' : 'Pedir cotações'}</button>
        <button class="btn btn-ghost btn-block" id="clr">Limpar combo</button>` : ''}
      ${me ? '<p class="sub"><a href="#/cotar" class="link">Cotar combos de outras pessoas</a></p>' : '<p class="sub"><a href="#/entrar" class="link">Entre</a> para negociar combos.</p>'}</div>`;
    $$('[data-rm]').forEach(b => b.onclick = () => { comboSlip.splice(+b.dataset.rm, 1); saveSlip(); rfq = null; render(); });
    if ($('#clr')) $('#clr').onclick = () => { comboSlip = []; saveSlip(); render(); };
    if ($('#cq')) $('#cq').oninput = () => { qty = +$('#cq').value; };
    if ($('#askq')) $('#askq').onclick = async () => {
      if (!me) { location.hash = '#/entrar'; return; }
      try {
        rfq = await api('/rfqs', { method: 'POST', body: { qty, legs: legsBody() } });
        $('#askq').hidden = true; paintRfq();
        timer = setInterval(async () => {
          if (!$('#cquote')) return clearInterval(timer);
          try { rfq = await api(`/rfqs/${rfq.id}`); } catch {}
          paintRfq();
        }, 2000);
      } catch (e) { toast(e.message); }
    };
  };
  render();
}

function userRows(users) {
  return users.map(u => `<tr><td>${esc(u.name)}${u.is_admin ? ' <span class="badge">admin</span>' : ''}</td><td>${esc(u.email)}</td>
    <td class="num">${F(u.balance)}</td><td>${fmtDate(u.created_at)}</td>
    <td class="num"><button class="btn btn-ghost btn-sm" data-reset="${u.id}" data-name="${esc(u.name)}">Link de senha</button></td></tr>`).join('')
    || '<tr><td colspan="5" class="muted">Nenhum usuário.</td></tr>';
}

function pageForgot() {
  current = { kind: 'auth' };
  app.innerHTML = `<div class="card auth-box"><h2>Esqueci minha senha</h2>
    <p class="sub">Informe seu e-mail. Se ele estiver cadastrado, enviaremos um link para criar uma nova senha.</p>
    <form id="fForm"><label for="email">E-mail</label><input id="email" type="email" required autocomplete="email">
      <button class="btn btn-primary btn-block" style="margin-top:16px">Enviar link</button></form>
    <div id="fMsg" class="sub" style="margin-top:12px"></div>
    <div class="switch"><a href="#/entrar">Voltar para entrar</a></div></div>`;
  $('#fForm').onsubmit = async e => {
    e.preventDefault();
    try {
      const r = await api('/password/forgot', { method: 'POST', body: { email: $('#email').value } });
      $('#fMsg').innerHTML = r.email_enabled
        ? 'Pronto! Se o e-mail estiver cadastrado, o link chega em alguns minutos (veja também o spam). Ele vale por 1 hora.'
        : 'Pedido registrado. O envio automático de e-mail ainda não está ativo: fale com a administração do Palpita, que pode gerar o seu link de redefinição.';
    } catch (err) { $('#fMsg').textContent = err.message; }
  };
}

function pageReset(params) {
  current = { kind: 'auth' };
  const token = params.get('token') || '';
  app.innerHTML = `<div class="card auth-box"><h2>Criar nova senha</h2>
    <form id="rForm"><label for="pw">Nova senha</label><input id="pw" type="password" minlength="6" required autocomplete="new-password">
      <label for="pw2">Repita a nova senha</label><input id="pw2" type="password" minlength="6" required autocomplete="new-password">
      <button class="btn btn-primary btn-block" style="margin-top:16px">Salvar e entrar</button><div class="err" id="rErr"></div></form></div>`;
  $('#rForm').onsubmit = async e => {
    e.preventDefault();
    if ($('#pw').value !== $('#pw2').value) { $('#rErr').textContent = 'As senhas não são iguais.'; return; }
    try { await api('/password/reset', { method: 'POST', body: { token, password: $('#pw').value } }); await refreshMe(); toast('Senha alterada!'); location.hash = '#/'; }
    catch (err) { $('#rErr').textContent = err.message; }
  };
}

async function pageAdmin() {
  if (!me?.is_admin) { app.innerHTML = '<div class="empty">Apenas administradores.</div>'; return; }
  const render = async () => {
    const [events, stats, users, disputes, ser, structs] = await Promise.all([api('/events'), api('/admin/stats'), api('/admin/users'), api('/admin/disputes'), api('/series'), api('/price-structures')]);
    const inAWeek = new Date(Date.now() + 7 * 864e5 - new Date().getTimezoneOffset() * 6e4).toISOString().slice(0, 16);
    app.innerHTML = `
      <h1>Painel do administrador</h1>
      <div class="admin-row" style="margin-bottom:14px"><a class="btn btn-ghost" href="#/admin/taxas">Séries e taxas</a><a class="btn btn-ghost" href="#/admin/parametros">Parâmetros da plataforma</a><a class="btn btn-ghost" href="#/admin/premios">Formadores e prêmios</a></div>
      <div class="stats">
        <div class="card stat"><div class="lbl">Usuários</div><div class="val">${nq(stats.users)}</div></div>
        <div class="card stat"><div class="lbl">Negócios</div><div class="val">${nq(stats.trades)}</div></div>
        <div class="card stat"><div class="lbl">Contratos negociados</div><div class="val">${nq(stats.volume)}</div></div>
        <div class="card stat"><div class="lbl">Taxas arrecadadas</div><div class="val">${F(stats.fees)}</div></div>
        <div class="card stat"><div class="lbl">Ordens abertas</div><div class="val">${nq(stats.openOrders)}</div></div>
      </div>
      <div class="card"><h2>Pausa geral da negociação</h2>
        <p class="muted">${exchange.trading_active === false ? 'A negociação está <b>pausada</b> em toda a plataforma.' : 'A negociação está ativa.'} Pausar cancela as ordens marcadas para cancelar na pausa e bloqueia novas ordens em todos os mercados.</p>
        <div class="form-grid"><div><label for="xres">Volta prevista (opcional)</label><input id="xres" type="datetime-local"></div></div>
        <button class="btn" id="xToggle">${exchange.trading_active === false ? 'Retomar negociação' : 'Pausar toda a negociação'}</button>
      </div>
      <div class="card"><h2>Convidados</h2>
        <p class="muted">O site está fechado: tudo pede login e só os e-mails desta lista (e o do administrador) conseguem criar conta. Quem já tem conta continua entrando. Um e-mail por linha.</p>
        <textarea id="allowList" rows="4" style="width:100%"></textarea>
        <button class="btn" id="allowSave">Salvar convidados</button>
      </div>
      <div class="card"><h2>Novo evento</h2>
        <form id="newEv">
          <label for="kind">Tipo</label><select id="kind"><option value="binary">Sim/Não ou vários resultados/faixas</option><option value="scalar">Escalar (paga proporcional ao valor final)</option></select>
          <label for="t">Título / pergunta</label><input id="t" required placeholder="Ex.: Quem vence o Big Brother 2027?  ou  O Corinthians vence no domingo?">
          <div class="form-grid" id="scalarFields" hidden>
            <div><label for="fl">Piso (Sim paga 0¢)</label><input id="fl" type="number" step="any" placeholder="Ex.: 8"></div>
            <div><label for="cp">Teto (Sim paga 100¢)</label><input id="cp" type="number" step="any" placeholder="Ex.: 16"></div>
            <div><label for="un">Unidade</label><input id="un" placeholder="Ex.: %, gols, °C"></div>
            <div><label for="ip">Preço inicial do Sim (¢)</label><input id="ip" type="number" min="3" max="97" value="50"></div>
          </div>
          <div class="form-grid">
            <div><label for="c">Categoria</label><select id="c">${categories.map(c => `<option>${esc(c)}</option>`).join('')}</select></div>
            <div><label for="d">Encerramento</label><input id="d" type="datetime-local" required value="${inAWeek}"></div>
            <div><label for="src">Fonte oficial de resolução</label><input id="src" placeholder="Ex.: IBGE, CBF, INMET"></div>
            <div><label for="rec">Recorrência</label><select id="rec"><option value="none">Nenhuma</option><option value="daily">Diária</option><option value="weekly">Semanal</option></select></div>
            <div><label for="pst">Grade de preço</label><select id="pst">${structs.map(x => `<option value="${x.id}">${esc(x.label)}</option>`).join('')}</select></div>
            <div><label class="check"><input type="checkbox" id="frac" checked> Aceita frações de contrato (0,01)</label></div>
            <div><label for="ser">Série (define a taxa)</label><select id="ser"><option value="">Nenhuma: taxa própria</option>${ser.series.map(x => `<option value="${x.id}">${esc(x.title)} (${esc(x.ticker)}) · ×${nf(x.fee_multiplier, 2)}</option>`).join('')}</select></div>
            <div class="ownfee"><label for="tf">Taxa taker (%)</label><input id="tf" type="number" step="0.25" min="0" max="20" value="7"></div>
            <div class="ownfee"><label for="mf">Taxa maker (%)</label><input id="mf" type="number" step="0.25" min="0" max="20" value="0"></div>
            <div><label for="pl">Limite de posição: perda máxima por pessoa (Fichas)</label><input id="pl" type="number" min="1" value="${cfg.default_max_loss / 100}"></div>
          </div>
          <div id="binFields"><label>Resultados <span class="muted">(deixe só 1 linha para uma pergunta Sim/Não; várias linhas = vários resultados ou faixas)</span></label>
          <div id="outs"></div>
          <button type="button" class="btn btn-ghost" id="addOut">+ Adicionar resultado</button>
          <label class="check"><input type="checkbox" id="mx" checked> Só um resultado pode ser SIM (exclusivo)</label></div>
          <label for="desc">Descrição (opcional)</label><textarea id="desc"></textarea>
          <label for="r">Regras de resolução</label><textarea id="r" placeholder="Explique exatamente quando o resultado será SIM."></textarea>
          <button class="btn btn-primary" style="margin-top:14px">Criar evento</button>
          <div class="err" id="adminErr"></div>
        </form>
      </div>
      ${disputes.length ? `<div class="card section"><h2>Contestações abertas</h2>${disputes.map(d => `<div class="kv"><span><a class="link" href="#/mercado/${d.market_id}">${esc(d.event_title)}${d.title !== d.event_title ? ' — ' + esc(d.title) : ''}</a> · ${esc(d.name)}</span><b>${esc(d.reason)}</b></div>`).join('')}</div>` : ''}
      <div class="card section"><h2>Mercados</h2>
        <div class="form-grid"><div><label for="stimer">Prazo de contestação antes de pagar (minutos; 0 = paga na hora)</label><input id="stimer" type="number" min="0" value="${Math.round(cfg.settlement_timer_seconds / 60)}"></div></div>
        <div class="table-wrap"><table>
        <thead><tr><th>Mercado</th><th>Situação</th><th class="num">Chance</th><th>Ações</th></tr></thead><tbody>
        ${events.flatMap(e => e.markets.map(m => `<tr><td><a href="#/mercado/${m.id}" class="link">${esc(e.title)}${e.markets.length > 1 ? ' — ' + esc(m.title) : ''}</a></td>
          <td>${statusBadge(m)}</td><td class="num">${m.chance}%</td>
          <td>${m.status === 'settled' || m.status === 'voided' ? '—' : ['determined', 'amended', 'disputed'].includes(m.status) ? `<div class="admin-row">
            ${m.status !== 'disputed' ? `<button class="btn btn-primary" data-act="finalize" data-id="${m.id}">Pagar agora</button>` : `<button class="btn btn-ghost" data-act="reject" data-id="${m.id}">Rejeitar contestação</button>`}
            ${isScalar(m) ? `<input class="sv" type="number" step="any" placeholder="Valor correto" data-sv="${m.id}"><button class="btn btn-ghost" data-act="amend" data-scalar="1" data-id="${m.id}">Corrigir</button>`
              : `<button class="btn btn-ghost" data-act="amend" data-out="${m.outcome === 'YES' ? 'NO' : 'YES'}" data-id="${m.id}">Corrigir para ${m.outcome === 'YES' ? 'Não' : 'Sim'}</button>`}
            <button class="btn btn-ghost" data-act="void" data-id="${m.id}">Anular</button></div>` : `<div class="admin-row">
            ${m.status === 'open' ? `<button class="btn btn-ghost" data-act="close" data-id="${m.id}">Encerrar</button>
              <button class="btn btn-ghost" data-act="pause" data-v="${m.paused ? 0 : 1}" data-id="${m.id}">${m.paused ? 'Retomar' : 'Pausar'}</button>` : ''}
            <button class="btn btn-ghost" data-act="review" data-v="${m.under_review ? 0 : 1}" data-id="${m.id}">${m.under_review ? 'Tirar de revisão' : 'Em revisão'}</button>
            ${m.status === 'open' ? `<button class="btn btn-ghost" data-act="structure" data-id="${m.id}" data-cur="${m.price_structure}" data-frac="${m.fractional ? 1 : 0}">Grade: ${esc((structs.find(x => x.id === m.price_structure) || structs[0]).label)}${m.fractional ? ' · frações' : ''}</button>` : ''}
            ${isScalar(m) ? `<button class="btn btn-ghost" data-act="floor" data-id="${m.id}" data-cur="${m.settlement_floor || 0}">Subir piso (${m.settlement_floor || 0}¢)</button>`
              : m.status === 'open' && m.id === e.markets[e.markets.length - 1].id ? `<button class="btn btn-ghost" data-act="strike" data-ev="${e.id}" data-id="${m.id}">+ Resultado/faixa</button>` : ''}
            ${m.status !== 'closed' ? '' : isScalar(m) ? `<input class="sv" type="number" step="any" placeholder="Valor apurado${m.unit ? ' (' + esc(m.unit.trim()) + ')' : ''}" data-sv="${m.id}">
              <button class="btn btn-primary" data-act="settle" data-scalar="1" data-id="${m.id}">Liquidar</button>`
            : `<button class="btn btn-yes" data-act="settle" data-out="YES" data-id="${m.id}">Liquidar Sim</button>
            <button class="btn btn-no" data-act="settle" data-out="NO" data-id="${m.id}">Liquidar Não</button>`}
            <button class="btn btn-ghost" data-act="void" data-id="${m.id}">Anular</button></div>`}</td></tr>`)).join('')}
        </tbody></table></div></div>
      <div class="card section"><h2>Usuários</h2>
        <input id="uq" class="search" type="search" placeholder="Buscar por nome ou e-mail">
        <div class="table-wrap"><table><thead><tr><th>Nome</th><th>E-mail</th><th class="num">Saldo</th><th>Desde</th><th></th></tr></thead><tbody id="ulist">
        ${userRows(users)}</tbody></table></div>
        <div id="resetOut"></div>
        <p class="small muted">"Link de senha" gera um link de redefinição válido por 1 hora para você enviar à pessoa (WhatsApp, e-mail…). Para envio automático por e-mail, configure RESEND_API_KEY e MAIL_FROM no Railway.</p></div>`;
    const bindUsers = () => $$('[data-reset]').forEach(b => b.onclick = async () => {
      try { const { link } = await api(`/admin/users/${b.dataset.reset}/reset-link`, { method: 'POST' });
        $('#resetOut').innerHTML = `<div class="keybox">Link para <b>${esc(b.dataset.name)}</b> (vale 1 hora, uso único):<br><code>${esc(link)}</code></div>`; }
      catch (e) { toast(e.message); } });
    bindUsers();
    $('#uq').oninput = () => { clearTimeout($('#uq')._t); $('#uq')._t = setTimeout(async () => {
      $('#ulist').innerHTML = userRows(await api('/admin/users?q=' + encodeURIComponent($('#uq').value))); bindUsers(); }, 250); };
    const syncKind = () => { const sc = $('#kind').value === 'scalar'; $('#scalarFields').hidden = !sc; $('#binFields').hidden = sc; };
    $('#kind').onchange = syncKind;
    $('#ser').onchange = () => $$('.ownfee').forEach(el => el.hidden = !!$('#ser').value);
    const outs = $('#outs');
    const addOut = (title = '', price = 50) => {
      const row = document.createElement('div'); row.className = 'outrow';
      row.innerHTML = `<input class="ot" placeholder="Nome do resultado (ex.: Flamengo, ou 'Abaixo de R$ 5,00')" value="${esc(title)}">
        <input class="op" type="number" min="3" max="97" value="${price}" title="Chance inicial (%)"><span class="muted">%</span>
        <button type="button" class="btn btn-ghost btn-sm">✕</button>`;
      row.querySelector('button').onclick = () => row.remove();
      outs.appendChild(row);
    };
    addOut(); $('#addOut').onclick = () => addOut();
    api('/admin/allowlist').then(r => { if ($('#allowList')) $('#allowList').value = r.emails.join('\n'); }).catch(() => {});
    $('#allowSave').onclick = async () => {
      try { const r = await api('/admin/allowlist', { method: 'PUT', body: { emails: $('#allowList').value } }); $('#allowList').value = r.emails.join('\n'); toast(`${r.emails.length} convidado(s) salvos.`); }
      catch (err) { toast(err.message); }
    };
    $('#xToggle').onclick = async () => {
      const paused = exchange.trading_active !== false;
      if (paused && !confirm('Pausar toda a negociação da plataforma?')) return;
      try {
        const v = $('#xres').value;
        const r = await api('/admin/exchange/pause', { method: 'POST', body: { paused, resume_at: paused && v ? new Date(v).toISOString() : null } });
        toast(paused ? `Negociação pausada. ${r.cancelled} ordens canceladas.` : 'Negociação retomada.');
        await refreshMe(); render();
      } catch (err) { toast(err.message); }
    };
    $('#newEv').onsubmit = async e => {
      e.preventDefault();
      const rows = $$('.outrow').map(r => ({ title: r.querySelector('.ot').value.trim(), price: +r.querySelector('.op').value })).filter(r => r.title);
      const scalar = $('#kind').value === 'scalar';
      const single = scalar || rows.length <= 1;
      try {
        const r = await api('/admin/events', { method: 'POST', body: {
          title: $('#t').value, category: $('#c').value, close_at: new Date($('#d').value).toISOString(),
          source: $('#src').value, recurrence: $('#rec').value, taker_fee_rate: +$('#tf').value / 100, maker_fee_rate: +$('#mf').value / 100,
          max_loss_limit: +$('#pl').value, mutually_exclusive: $('#mx').checked, description: $('#desc').value, rules: $('#r').value,
          series_id: $('#ser').value || null, outcomes: single ? [] : rows, initial_price: scalar ? +$('#ip').value : (rows[0]?.price || 50),
          kind: scalar ? 'scalar' : 'binary', floor_value: $('#fl').value, cap_value: $('#cp').value, unit: $('#un').value,
          price_structure: $('#pst').value, fractional: $('#frac').checked } });
        toast('Evento criado!'); location.hash = '#/evento/' + r.id;
      } catch (err) { $('#adminErr').textContent = err.message; }
    };
    $$('[data-act]').forEach(b => {
      let armed = false;
      b.onclick = async () => {
        const id = b.dataset.id, act = b.dataset.act;
        if (act === 'settle' && b.dataset.scalar && $(`[data-sv="${id}"]`).value === '') { toast('Informe o valor apurado.'); return; }
        if ((act === 'settle' || act === 'amend') && b.dataset.scalar && $(`[data-sv="${id}"]`).value === '') { toast('Informe o valor.'); return; }
        if (['settle', 'close', 'void', 'amend', 'finalize', 'reject'].includes(act) && !armed) {
          armed = true; const old = b.textContent; b.textContent = 'Confirmar?'; setTimeout(() => { armed = false; b.textContent = old; }, 3000); return;
        }
        try {
          if (act === 'close') await api(`/admin/markets/${id}/close`, { method: 'POST' });
          if (act === 'structure') {
            const list = structs.map((x, i) => `${i + 1}. ${x.label}`).join('\n');
            const cur = structs.findIndex(x => x.id === b.dataset.cur) + 1;
            const v = prompt(`Grade de preço deste mercado (digite o número). Ordens abertas fora da nova grade são canceladas.\n${list}`, String(cur || 1));
            if (!v) return;
            const pick = structs[Number(v) - 1]; if (!pick) { toast('Número inválido.'); return; }
            const frac = confirm('Aceitar frações de contrato (0,01) neste mercado? OK = sim, Cancelar = só contratos inteiros.');
            const r = await api(`/admin/markets/${id}/structure`, { method: 'POST', body: { price_structure: pick.id, fractional: frac } });
            toast(`Grade alterada para "${pick.label}"${r.fractional ? ', com frações' : ', só contratos inteiros'}. ${r.cancelled} ordem(ns) cancelada(s).`);
          }
          if (act === 'floor') {
            const v = prompt(`Novo piso de liquidação em centavos (maior que ${b.dataset.cur}¢). Quem tem Sim recebe a diferença na hora.`);
            if (!v) return;
            const r = await api(`/admin/markets/${id}/floor`, { method: 'POST', body: { settlement_floor: +v } });
            toast(`Piso agora em ${pc(r.settlement_floor)}¢. ${F(r.credited)} Fichas pagas a quem tem Sim; ${r.cancelled} ordem(ns) cancelada(s).`);
          }
          if (act === 'strike') {
            const title = prompt('Nome do novo resultado ou faixa (ex.: Acima de 20):'); if (!title) return;
            const price = prompt('Preço inicial do Sim (0,1 a 99,9¢):', '10'); if (!price) return;
            await api(`/admin/events/${b.dataset.ev}/markets`, { method: 'POST', body: { title, price: +String(price).replace(',', '.') } });
            toast('Novo resultado criado.');
          }
          const timer = Math.round(Math.max(0, Number($('#stimer')?.value ?? cfg.settlement_timer_seconds / 60)) * 60);
          if (act === 'finalize') { const r = await api(`/admin/markets/${id}/finalize`, { method: 'POST' }); toast(`Pago. ${r.winners} pessoa(s) receberam ${F(r.paid)} Fichas.`); }
          if (act === 'reject') { await api(`/admin/markets/${id}/disputes/reject`, { method: 'POST', body: { settlement_timer_seconds: timer } }); toast('Contestação rejeitada. O prazo recomeçou.'); }
          if (act === 'amend') {
            const body = b.dataset.scalar ? { value: $(`[data-sv="${id}"]`).value } : { outcome: b.dataset.out };
            const r = await api(`/admin/markets/${id}/amend`, { method: 'POST', body: { ...body, settlement_timer_seconds: timer } });
            toast(r.finalized ? `Resultado corrigido e pago.` : 'Resultado corrigido. O prazo de contestação recomeçou.');
          }
          if (act === 'void') { const r = await api(`/admin/markets/${id}/void`, { method: 'POST' }); toast(`Mercado anulado. ${r.people} pessoa(s) receberam de volta ${F(r.refunded)} Fichas.`); }
          if (act === 'pause') await api(`/admin/markets/${id}/pause`, { method: 'POST', body: { paused: b.dataset.v === '1' } });
          if (act === 'review') await api(`/admin/markets/${id}/review`, { method: 'POST', body: { under_review: b.dataset.v === '1' } });
          if (act === 'settle') {
            const body = b.dataset.scalar ? { value: $(`[data-sv="${id}"]`).value } : { outcome: b.dataset.out };
            const r = await api(`/admin/markets/${id}/settle`, { method: 'POST', body: { ...body, settlement_timer_seconds: timer } });
            if (!r.finalized) toast(`Resultado determinado${r.cascaded ? ` (e ${r.cascaded} outro(s) como Não)` : ''}. O pagamento sai em ${fmtDate(r.settle_after)}, se ninguém contestar.`);
            else toast(`Liquidado${b.dataset.scalar ? ` (Sim paga ${r.yesPay}¢)` : ''}. ${r.winners} pessoa(s) receberam ${F(r.paid)} Fichas${r.cascaded ? `; ${r.cascaded} outro(s) resultado(s) liquidado(s) como Não` : ''}.`); }
          await refreshMe(); render();
        } catch (e) { toast(e.message); }
      };
    });
  };
  current = { kind: 'admin', refresh: () => {} };
  await render();
}

// ---------- admin: séries e taxas (modelo da Kalshi) ----------
async function pageAdminFees() {
  if (!me?.is_admin) { app.innerHTML = '<div class="empty">Apenas administradores.</div>'; return; }
  current = { kind: 'admin' };
  const render = async () => {
    const [ser, changes, events] = await Promise.all([api('/series'), api('/admin/fee_changes'), api('/events')]);
    const sName = id => { const x = ser.series.find(s => s.id === id); return x ? `${x.title} (${x.ticker})` : '—'; };
    const typeOpts = (sel, blank) => (blank ? `<option value="">${blank}</option>` : '') + ser.fee_types.map(t => `<option value="${t.id}" ${t.id === sel ? 'selected' : ''}>${esc(t.label)}</option>`).join('');
    const pend = changes.filter(c => !c.applied_at && !c.cancelled), done = changes.filter(c => c.applied_at || c.cancelled);
    const what = c => c.series_id ? `Série ${esc(c.series_title)}` : `Evento: ${esc(c.event_title)}`;
    const to = c => c.fee_type === null && c.fee_multiplier === null ? 'volta à taxa da série'
      : `${c.fee_type ? esc(FEE_LABEL[c.fee_type]) : 'tipo da série'} · ${c.fee_multiplier != null ? '×' + nf(c.fee_multiplier, 2) : 'multiplicador da série'}`;
    app.innerHTML = `<div class="crumbs"><a href="#/admin">Painel</a> › Séries e taxas</div>
      <h1>Séries e taxas</h1>
      <p class="muted">Como na Kalshi: cada <b>série</b> tem um tipo de taxa e um multiplicador M. Taker paga 7% × M × C × P × (1−P); no tipo "taker e maker pagam", o maker paga 1,75% × M. Um <b>evento</b> pode ter um ajuste próprio. Toda mudança pode valer <b>agora</b> ou numa <b>data marcada</b>, e fica no histórico. Eventos sem série e sem ajuste mantêm a taxa definida na criação.</p>
      <div class="card section"><h2>Séries</h2>
        <div class="table-wrap"><table><thead><tr><th>Série</th><th>Código</th><th>Tipo</th><th class="num">M</th><th class="num">Taker / maker</th><th class="num">Eventos</th></tr></thead><tbody>
        ${ser.series.map(x => `<tr><td>${esc(x.title)}</td><td><code>${esc(x.ticker)}</code></td><td>${esc(FEE_LABEL[x.fee_type])}</td><td class="num">${nf(x.fee_multiplier, 2)}</td>
          <td class="num">${nf(x.taker * 100, 2)}% / ${nf(x.maker * 100, 2)}%</td><td class="num">${x.events}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">Nenhuma série ainda.</td></tr>'}
        </tbody></table></div>
        <h3>Nova série</h3>
        <form id="fSer" class="form-grid">
          <div><label for="sT">Nome</label><input id="sT" required placeholder="Ex.: Futebol brasileiro"></div>
          <div><label for="sK">Código</label><input id="sK" required placeholder="Ex.: FUTEBOL"></div>
          <div><label for="sC">Categoria</label><select id="sC">${categories.map(c => `<option>${esc(c)}</option>`).join('')}</select></div>
          <div><label for="sY">Tipo de taxa</label><select id="sY">${typeOpts('quadratic')}</select></div>
          <div><label for="sM">Multiplicador (0 a 3)</label><input id="sM" type="number" step="0.05" min="0" max="3" value="1"></div>
          <div style="align-self:end"><button class="btn btn-primary">Criar série</button></div>
        </form></div>
      <div class="card section"><h2>Mudar taxa</h2>
        <form id="fChg">
          <div class="form-grid">
            <div><label for="cW">Onde</label><select id="cW"><option value="s">Numa série</option><option value="e">Num evento (ajuste)</option></select></div>
            <div id="cSw"><label for="cS">Série</label><select id="cS">${ser.series.map(x => `<option value="${x.id}">${esc(x.title)} (${esc(x.ticker)})</option>`).join('')}</select></div>
            <div id="cEw" hidden><label for="cE">Evento</label><select id="cE">${events.map(e => `<option value="${e.id}">${esc(e.title)}${e.series_id ? ' · ' + esc(sName(e.series_id)) : ''}</option>`).join('')}</select></div>
            <div><label for="cY">Tipo de taxa</label><select id="cY">${typeOpts('quadratic', 'Igual ao da série')}</select></div>
            <div><label for="cM">Multiplicador</label><input id="cM" type="number" step="0.05" min="0" max="3" placeholder="Igual ao da série"></div>
            <div><label for="cD">Quando (vazio = agora)</label><input id="cD" type="datetime-local"></div>
          </div>
          <p class="small muted" id="cHint">Na série, informe tipo e multiplicador. No evento, deixe os dois vazios para tirar o ajuste e voltar à taxa da série.</p>
          <button class="btn btn-primary">Salvar mudança</button><div class="err" id="cErr"></div>
        </form></div>
      <div class="card section"><h2>Colocar evento numa série</h2>
        <form id="fAs" class="form-grid">
          <div><label for="aE">Evento</label><select id="aE">${events.map(e => `<option value="${e.id}">${esc(e.title)} · ${esc(sName(e.series_id))}</option>`).join('')}</select></div>
          <div><label for="aS">Série</label><select id="aS"><option value="">Nenhuma (mantém a taxa atual)</option>${ser.series.map(x => `<option value="${x.id}">${esc(x.title)} (${esc(x.ticker)})</option>`).join('')}</select></div>
          <div style="align-self:end"><button class="btn">Salvar</button></div>
        </form></div>
      <div class="card section"><h2>Mudanças agendadas</h2>
        ${pend.length ? pend.map(c => `<div class="kv"><span>${fmtDT(c.scheduled_at)} · ${what(c)}</span><b>${to(c)} <button class="btn btn-ghost btn-sm" data-cancel="${c.id}">Cancelar</button></b></div>`).join('') : '<p class="muted">Nenhuma.</p>'}</div>
      <div class="card section"><h2>Histórico</h2>
        ${done.length ? done.map(c => `<div class="kv"><span>${fmtDT(c.applied_at || c.scheduled_at)} · ${what(c)} · ${esc(c.created_by_name || '')}</span><b>${c.cancelled ? '<s>' + to(c) + '</s> (cancelada)' : to(c)}</b></div>`).join('') : '<p class="muted">Nenhuma mudança ainda.</p>'}</div>`;
    const syncW = () => { const ev = $('#cW').value === 'e'; $('#cSw').hidden = ev; $('#cEw').hidden = !ev; $('#cY').value = ev ? '' : 'quadratic'; };
    $('#cW').onchange = syncW;
    $('#fSer').onsubmit = async e => { e.preventDefault();
      try { await api('/admin/series', { method: 'POST', body: { title: $('#sT').value, ticker: $('#sK').value, category: $('#sC').value, fee_type: $('#sY').value, fee_multiplier: +$('#sM').value } });
        toast('Série criada.'); render(); } catch (err) { toast(err.message); } };
    $('#fChg').onsubmit = async e => { e.preventDefault();
      const ev = $('#cW').value === 'e', when = $('#cD').value;
      const body = ev ? { event_id: +$('#cE').value } : { series_id: +$('#cS').value };
      body.fee_type = $('#cY').value || null; body.fee_multiplier = $('#cM').value === '' ? null : $('#cM').value;
      if (when) body.scheduled_at = new Date(when).toISOString();
      try { const r = await api('/admin/fee_changes', { method: 'POST', body });
        toast(r.applied ? `Taxa aplicada em ${r.markets} mercado(s)${r.cancelled ? `; ${r.cancelled} ordem(ns) cancelada(s) por falta de saldo para a nova garantia` : ''}.` : `Mudança agendada para ${fmtDT(r.scheduled_at)}.`);
        render(); } catch (err) { $('#cErr').textContent = err.message; } };
    $('#fAs').onsubmit = async e => { e.preventDefault();
      try { const r = await api(`/admin/events/${$('#aE').value}/series`, { method: 'POST', body: { series_id: $('#aS').value || null } });
        toast(`Salvo. ${r.changed} mercado(s) com taxa atualizada.`); render(); } catch (err) { toast(err.message); } };
    $$('[data-cancel]').forEach(b => b.onclick = async () => {
      try { await api(`/admin/fee_changes/${b.dataset.cancel}/cancel`, { method: 'POST' }); toast('Mudança cancelada.'); render(); } catch (err) { toast(err.message); } });
  };
  await render();
}

// ---------- admin: parâmetros da plataforma ----------
async function pageAdminSettings() {
  if (!me?.is_admin) { app.innerHTML = '<div class="empty">Apenas administradores.</div>'; return; }
  current = { kind: 'admin' };
  const show = (s, v) => s.unit === 'bool' ? (Number(v) ? 'Ligado' : 'Desligado') : s.unit === 'fichas' ? nf(v / 100, 2) : s.unit === 'pct' ? nf(v * 100, 2) : s.unit === 'cent' ? nf(v, 1) : String(v);
  const unitLbl = { fichas: 'Fichas', pct: '%', seg: 'segundos', cent: '¢', dias: 'dias', n: 'quantidade' };
  const field = s => s.unit === 'bool'
    ? `<div style="grid-column:1/-1"><label class="check" style="display:flex;gap:10px;align-items:center;font-weight:600">
        <input type="checkbox" id="p_${s.key}" data-key="${s.key}" style="width:auto" ${s.value ? 'checked' : ''}> ${esc(s.label)}</label>
        <div class="small muted">${esc(s.help)}</div></div>`
    : `<div><label for="p_${s.key}">${esc(s.label)} (${unitLbl[s.unit]})</label>
          <input id="p_${s.key}" data-key="${s.key}" type="number" step="any" value="${show(s, s.value).replace(/\./g, '').replace(',', '.')}">
          <div class="small muted">Padrão: ${show(s, s.default)}</div></div>`;
  const render = async () => {
    const [r, rv] = await Promise.all([api('/admin/settings'), api('/admin/revenue')]);
    const byKey = Object.fromEntries(r.settings.map(s => [s.key, s]));
    const safe = !rv.bot_on && !rv.combo_bot_on && !byKey.interest_enabled.value;
    app.innerHTML = `<div class="crumbs"><a href="#/admin">Painel</a> › Parâmetros</div>
      <h1>Parâmetros da plataforma</h1>
      <p class="muted">Mudam na hora, sem mexer no código. Quem já tem conta continua com as Fichas iniciais que recebeu (o lucro no ranking é calculado contra esse valor). Toda mudança fica registrada abaixo.</p>
      <div class="card section"><h2>Resultado da Palpita</h2>
        <p class="${safe ? 'pos' : 'neg'}" style="font-weight:600">${safe ? 'Modo intermediário: a Palpita só cobra taxas e não fica do outro lado de ninguém. Não há como perder.' : 'Atenção: há opções ligadas em que a Palpita usa Fichas próprias e pode perder (robô, formador de combos ou rendimento).'}</p>
        <div class="kv"><span>Receita de taxas (negócios)</span><b>${F(rv.fees_trades)}</b></div>
        <div class="kv"><span>Receita de taxas (combos)</span><b>${F(rv.fees_combos)}</b></div>
        <div class="kv"><span>Resultado do robô e do formador de combos</span><b class="${cls(rv.bot_pnl)}">${rv.bot_baseline === null ? 'nunca ligado' : SF(rv.bot_pnl)}</b></div>
        <div class="kv"><span>Rendimento pago</span><b>${F(rv.interest_paid)}</b></div>
        <div class="kv"><span>Prêmios pagos (liquidez + indicação), sempre dentro do teto de ${F(rv.incentive_cap)}</span><b>${F(rv.incentives_paid)}</b></div>
        <div class="kv"><span>Resultado líquido</span><b class="${cls(rv.net)}">${SF(rv.net)}</b></div>
        ${rv.bot_on || rv.combo_bot_on ? `<div class="kv"><span>Trava: o robô é desligado sozinho se perder mais que</span><b>${F(rv.bot_loss_limit)} Fichas</b></div>` : ''}
        <p class="small muted">Taxas de mercados anulados não contam (foram devolvidas). Bônus diário distribuído até hoje: ${F(rv.bonus_issued)} Fichas (promoção, fora do resultado).</p>
        ${rv.days.length ? `<div class="table-wrap"><table><thead><tr><th>Dia</th><th class="num">Contratos</th><th class="num">Taxas</th></tr></thead><tbody>${rv.days.map(d => `<tr><td>${d.day.split('-').reverse().join('/')}</td><td class="num">${nq(d.volume)}</td><td class="num">${F(d.fees)}</td></tr>`).join('')}</tbody></table></div>` : ''}
      </div>
      <form id="fSet" class="card section"><div class="form-grid">
        ${r.settings.map(field).join('')}
      </div><button class="btn btn-primary" style="margin-top:12px">Salvar alterações</button><div class="err" id="pErr"></div></form>
      <div class="card section"><h2>Histórico de mudanças</h2>
        ${r.log.length ? r.log.map(l => { const s = byKey[l.key]; return `<div class="kv"><span>${fmtDT(l.created_at)} · ${esc(l.name || 'Sistema (proteção automática)')}</span><b>${esc(s?.label || l.key)}: ${s ? show(s, l.old_value) : l.old_value} → ${s ? show(s, l.new_value) : l.new_value}</b></div>`; }).join('') : '<p class="muted">Nenhuma mudança ainda.</p>'}</div>`;
    $('#fSet').onsubmit = async e => { e.preventDefault();
      const body = {};
      for (const inp of $$('#fSet [data-key]')) {
        const s = byKey[inp.dataset.key];
        if (s.unit === 'bool') { if (inp.checked !== !!s.value) body[s.key] = inp.checked ? 1 : 0; continue; }
        if (inp.value !== '' && Number(inp.value) !== Number(show(s, s.value).replace(/\./g, '').replace(',', '.'))) body[s.key] = inp.value;
      }
      if (!Object.keys(body).length) { toast('Nada mudou.'); return; }
      try { const out = await api('/admin/settings', { method: 'POST', body }); cfg = await api('/config');
        toast(`${out.changed} parâmetro(s) salvo(s).`); render(); } catch (err) { $('#pErr').textContent = err.message; } };
  };
  await render();
}

// v4.5: prêmios (liquidez e indicação) e convites
async function pageRewards() {
  if (!me) { location.hash = '#/entrar'; return; }
  current = { kind: 'rewards' };
  const render = async () => {
    const r = await api('/me/rewards');
    const kindLbl = { liquidity: 'Ordens no livro', referral: 'Indicação' };
    app.innerHTML = `<div class="crumbs"><a href="#/carteira">Carteira</a> › Prêmios</div>
      <h1>Prêmios e convites</h1>
      <p class="sub">Os prêmios saem só de uma parte das taxas que a Palpita recebe. São pagos uma vez por dia, sobre o dia anterior.</p>
      ${r.market_maker ? `<div class="card section"><h2>Você é formador designado</h2>
        <p>Desconto de <b>${nf(r.market_maker.fee_discount * 100, 0)}%</b> em todas as taxas. Em troca, mantenha compra e venda a no máximo <b>${nf(r.market_maker.max_spread, 1)}¢</b> de distância, com pelo menos <b>${nq(r.market_maker.min_qty)}</b> contratos de cada lado. Formadores designados não recebem o prêmio por ordens no livro (como na Kalshi).</p></div>` : ''}
      <div class="stats"><div class="card stat"><div class="lbl">Recebido em prêmios</div><div class="val">${F(r.total)}</div></div>
        ${r.lip_enabled ? `<div class="card stat"><div class="lbl">Sua parte dos pontos hoje</div><div class="val">${nf(r.lip_share_today * 100, 1)}%</div></div>` : ''}</div>
      <div class="card section"><h2>Prêmio por ordens no livro</h2>
        ${r.lip_enabled ? `<p>Deixe ordens limitadas paradas no livro, perto do melhor preço. Várias vezes por hora o livro é conferido: cada ordem ganha pontos = contratos × proximidade (cheio no melhor preço do seu lado, caindo até zero a ${nf(r.lip_max_distance, 1)}¢ de distância). Só contam mercados abertos com ofertas dos dois lados. No dia seguinte, a parte das taxas reservada para o prêmio é dividida pelos pontos.</p>`
          : '<p class="muted">Desligado no momento.</p>'}</div>
      <div class="card section"><h2>Convide amigos</h2>
        ${r.referral_enabled ? `<p>Quem você convidar pode criar conta com o e-mail convidado (ou entrar com o Google usando esse e-mail). Você recebe <b>${nf(r.referral_share_pct * 100, 0)}%</b> das taxas que a pessoa pagar nos primeiros <b>${r.referral_days} dias</b>.</p>
          ${r.invites_left ? `<form id="fInv" class="admin-row"><input id="invEmail" type="email" placeholder="email@exemplo.com" required style="flex:1;min-width:200px"><button class="btn btn-primary">Convidar</button></form>
          <p class="small muted">Você ainda tem ${r.invites_left} convite(s).</p>` : '<p class="muted">Você já usou todos os seus convites.</p>'}`
          : '<p class="muted">Desligado no momento.</p>'}
        ${r.invites.length ? `<div class="table-wrap"><table><thead><tr><th>E-mail</th><th>Convidado em</th><th>Situação</th></tr></thead><tbody>
          ${r.invites.map(i => `<tr><td>${esc(i.email)}</td><td>${fmtDT(i.created_at)}</td><td>${i.joined_name ? `<span class="pos">Entrou (${esc(i.joined_name)})</span>` : '<span class="muted">Ainda não entrou</span>'}</td></tr>`).join('')}</tbody></table></div>` : ''}</div>
      <div class="card section"><h2>Prêmios recebidos</h2>
        ${r.payouts.length ? `<div class="table-wrap"><table><thead><tr><th>Dia</th><th>Tipo</th><th class="num">Fichas</th><th></th></tr></thead><tbody>
          ${r.payouts.map(p => `<tr><td>${p.day.split('-').reverse().join('/')}</td><td>${kindLbl[p.kind] || p.kind}</td><td class="num pos">${F(p.amount)}</td><td class="small muted">${esc(p.detail || '')}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Nenhum prêmio ainda.</p>'}</div>`;
    const f = $('#fInv');
    if (f) f.onsubmit = async e => { e.preventDefault();
      try { await api('/invites', { method: 'POST', body: { email: $('#invEmail').value } }); toast('Convite enviado.'); render(); } catch (err) { toast(err.message); } };
  };
  await render();
}

async function pageAdminRewards() {
  if (!me?.is_admin) { app.innerHTML = '<div class="empty">Apenas administradores.</div>'; return; }
  current = { kind: 'admin' };
  const render = async () => {
    const [mms, inc] = await Promise.all([api('/admin/market-makers'), api('/admin/incentives')]);
    const kindLbl = { liquidity: 'Ordens no livro', referral: 'Indicação' };
    app.innerHTML = `<div class="crumbs"><a href="#/admin">Painel</a> › Formadores e prêmios</div>
      <h1>Formadores designados e prêmios</h1>
      <p class="muted">Como na Kalshi: formadores designados ganham desconto na taxa em troca de manter compra e venda no livro. Os prêmios (ordens no livro e indicação) ligam e desligam em <a href="#/admin/parametros" class="link">Parâmetros</a> e saem só da receita de taxas: o total pago nunca passa do teto.</p>
      <div class="stats"><div class="card stat"><div class="lbl">Receita de taxas</div><div class="val">${F(inc.revenue)}</div></div>
        <div class="card stat"><div class="lbl">Teto de prêmios (${nf(inc.cap_pct * 100, 0)}%)</div><div class="val">${F(inc.cap)}</div></div>
        <div class="card stat"><div class="lbl">Já pago</div><div class="val">${F(inc.paid)}</div></div></div>
      <div class="card section"><h2>Formadores designados</h2>
        ${mms.length ? `<div class="table-wrap"><table><thead><tr><th>Pessoa</th><th class="num">Desconto</th><th class="num">Spread máx.</th><th class="num">Qtd. mín.</th><th class="num">Presença (7 dias)</th><th class="num">Mercados em média</th><th></th></tr></thead><tbody>
          ${mms.map(m => `<tr><td>${esc(m.name)}<div class="small muted">${esc(m.email)}${m.active ? '' : ' · inativo'}</div></td><td class="num">${nf(m.fee_discount * 100, 0)}%</td><td class="num">${nf(m.max_spread, 1)}¢</td><td class="num">${nq(m.min_qty)}</td>
            <td class="num ${m.presence_7d === null ? '' : m.presence_7d >= 0.8 ? 'pos' : 'neg'}">${m.presence_7d === null ? '—' : nf(m.presence_7d * 100, 0) + '%'}</td><td class="num">${m.markets_avg_7d === null ? '—' : nf(m.markets_avg_7d, 1)}</td>
            <td class="num"><button class="btn btn-ghost btn-sm" data-delmm="${m.user_id}">Remover</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Nenhum formador designado.</p>'}
        <form id="fMM" class="form-grid" style="margin-top:14px">
          <div><label for="mmEmail">E-mail da pessoa</label><input id="mmEmail" type="email" required></div>
          <div><label for="mmDisc">Desconto na taxa (%)</label><input id="mmDisc" type="number" step="any" value="50" min="0" max="100"></div>
          <div><label for="mmSpread">Spread máximo (¢)</label><input id="mmSpread" type="number" step="any" value="6" min="1" max="50"></div>
          <div><label for="mmQty">Contratos mínimos de cada lado</label><input id="mmQty" type="number" step="any" value="10" min="1"></div>
          <div style="grid-column:1/-1"><button class="btn btn-primary">Salvar formador</button> <span class="err" id="mmErr"></span></div>
        </form>
        <p class="small muted">Presença = parte das conferências do livro em que a pessoa cumpriu as regras em pelo menos um mercado. Abaixo de 80% vale conversar ou remover.</p></div>
      <div class="card section"><h2>Prêmios pagos por dia</h2>
        ${inc.days.length ? `<div class="table-wrap"><table><thead><tr><th>Dia</th><th>Tipo</th><th class="num">Pessoas</th><th class="num">Fichas</th></tr></thead><tbody>
          ${inc.days.map(d => `<tr><td>${d.day.split('-').reverse().join('/')}</td><td>${kindLbl[d.kind] || d.kind}</td><td class="num">${d.people}</td><td class="num">${F(d.total)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Nenhum prêmio pago ainda.</p>'}</div>`;
    $$('[data-delmm]').forEach(b => b.onclick = async () => { try { await api('/admin/market-makers/' + b.dataset.delmm, { method: 'DELETE' }); toast('Removido.'); render(); } catch (e) { toast(e.message); } });
    $('#fMM').onsubmit = async e => { e.preventDefault();
      try { await api('/admin/market-makers', { method: 'POST', body: { email: $('#mmEmail').value.trim(), fee_discount: Number($('#mmDisc').value) / 100,
        max_spread: Number($('#mmSpread').value), min_qty: Number($('#mmQty').value) } }); toast('Formador salvo.'); render(); }
      catch (err) { $('#mmErr').textContent = err.message; } };
  };
  await render();
}

function pageHelp() {
  current = { kind: 'help' };
  app.innerHTML = `<div class="card section prose">
    <h1>Como funciona</h1>
    <p>O Palpita é um <b>mercado de previsão</b> que segue as mesmas regras de negociação da Kalshi, usando apenas <b>Fichas virtuais</b>, que não podem ser compradas nem trocadas por dinheiro ou prêmios.</p>
    <h2>Contratos</h2>
    <ul><li>Cada mercado tem contratos de <b>Sim</b> e de <b>Não</b>. O contrato vencedor paga <b>100¢ (1 Ficha)</b>; o perdedor, 0.</li>
      <li>O preço vai de 1¢ a 99¢ e indica a chance que o mercado dá para o resultado. Sim a 30¢ = 30% de chance.</li>
      <li>Você pode vender antes do fim pelo preço do momento.</li></ul>
    <h2>Livro de ofertas</h2>
    <ul><li>Você negocia com <b>outras pessoas</b>. Toda ordem é uma compra de Sim ou de Não: <b>vender Sim a 60¢ é o mesmo que comprar Não a 40¢</b>.</li>
      <li>Uma compra de Sim a p¢ casa com uma compra de Não a q¢ quando <b>p + q ≥ 100</b>. O negócio sai no preço da ordem que já estava no livro.</li>
      <li><b>Ordem limitada</b>: você escolhe o preço; o que não executar fica no livro esperando. <b>A mercado</b>: executa na hora com as melhores ofertas disponíveis.</li>
      <li>Prioridade: melhor preço primeiro; no mesmo preço, a ordem mais antiga.</li>
      <li>Se você tem Sim e compra Não (ou o contrário), os pares se fecham e você recebe 100¢ por par na hora.</li>
      ${cfg.bot_enabled ? '<li>Um <b>formador de mercado</b> automático mantém ofertas dos dois lados para sempre haver com quem negociar.</li>' : '<li>A Palpita só intermedia: ela nunca compra nem vende contra você. As ofertas do livro são de outras pessoas.</li>'}</ul>
    <h2>Tipos e opções de ordem (iguais aos da Kalshi)</h2>
    <ul><li><b>Validade</b>: "até cancelar" (fica no livro), "imediata ou cancela" (executa o que der e cancela o resto) ou "tudo ou nada" (executa inteira ou nada).</li>
      <li><b>Vencimento</b>: uma ordem "até cancelar" pode ter hora para vencer sozinha.</li>
      <li><b>Só maker</b>: a ordem é recusada se fosse executar na hora; só entra no livro.</li>
      <li><b>Custo máximo</b>: limite de gasto com taxa; a ordem vira "tudo ou nada".</li>
      <li><b>Só reduzir</b> (API): só diminui uma posição que você já tem.</li>
      <li><b>Autonegociação</b>: sua ordem nunca executa contra outra sua. Você escolhe se cancela a nova (padrão) ou a antiga.</li>
      <li><b>Alterar ordem</b>: diminuir a quantidade no mesmo preço mantém o lugar na fila; mudar o preço ou aumentar cria uma ordem nova.</li>
      <li><b>Cancelar se pausar</b>: se o mercado for pausado, só as ordens marcadas assim são canceladas; as outras esperam a volta.</li></ul>
    <h2>Combos</h2>
    <p>Junte de 2 a 10 previsões de eventos diferentes. O combo paga 100¢ por contrato se todas as pernas acertarem e 0 se qualquer uma errar. Você pede cotação e, como na Kalshi, qualquer participante pode cotar${cfg.combo_bot_enabled ? ', além do formador automático' : ''}. Você escolhe a melhor cotação e o lado: Sim (todas acertam) ou Não (alguma erra). ${cfg.combo_bot_enabled ? 'Combos fechados com o formador automático podem ser vendidos de volta a ele; os fechados com outra pessoa ficam até o resultado.' : 'O combo fica até o resultado.'}</p>
    ${cfg.interest_enabled ? `<h2>Rendimento (APY)</h2>
    <p>Como na Kalshi, seu saldo, suas garantias e suas posições rendem <b>${nf(cfg.interest_apy * 100, 2)}% ao ano</b>. O rendimento é calculado todo dia pelo valor da carteira e pago no último dia do mês, para quem teve saldo médio de pelo menos ${F(cfg.interest_min_avg)} Fichas. Rendimento não conta como lucro no ranking.</p>` : ''}
    ${cfg.lip_enabled || cfg.referral_enabled ? `<h2>Prêmios</h2>
    <p>Os prêmios saem só de uma parte das taxas que a Palpita recebe e são pagos uma vez por dia. ${cfg.lip_enabled ? 'Quem deixa ordens no livro perto do melhor preço ganha pontos e divide o prêmio por ordens no livro. ' : ''}${cfg.referral_enabled ? `Quem convida um amigo recebe ${nf(cfg.referral_share_pct * 100, 0)}% das taxas que ele pagar nos primeiros ${cfg.referral_days} dias. ` : ''}Veja em <a href="#/premios" class="link">Prêmios e convites</a>.</p>` : ''}
    <h2>Garantia (colateral)</h2>
    <p>Ao colocar uma ordem limitada de compra, o valor máximo (preço × contratos) fica travado como garantia. Ao executar ou cancelar, o que sobrar volta para o seu saldo. Vendas de contratos que você já tem não travam garantia.</p>
    <h2>Taxas (fórmula da Kalshi)</h2>
    <p><code>taxa = arredondar_para_cima(taxa × C × P × (1 − P))</code>, com C = contratos e P = preço em Fichas (0,01 a 0,99).</p>
    <ul><li><b>Taker</b> (executa na hora contra o livro): 7% × M. Ex.: com M = 1, 100 contratos a 50¢ → 1,75 Ficha.</li>
      <li><b>Maker</b> (sua ordem estava no livro): 0% na maioria dos mercados; nas séries do tipo "taker e maker pagam", 1,75% × M.</li>
      <li><b>M</b> é o multiplicador da <b>série</b> do mercado (padrão 1). Como na Kalshi, cada série tem seu tipo de taxa e multiplicador, um evento pode ter um ajuste próprio, e mudanças de taxa são anunciadas com data marcada. A página de cada mercado mostra a taxa que vale e as mudanças agendadas.</li>
      <li>Ordens que não executam e cancelamentos não pagam taxa.</li>
      <li>O arredondamento é feito <b>por ordem</b>: a taxa exata de todas as execuções da mesma ordem é somada e só o total é arredondado para cima.</li></ul>
    <h2>Eventos, resultados e faixas</h2>
    <p>Um evento pode ter vários resultados (ex.: "Quem será campeão?") ou faixas (ex.: "Dólar entre R$ 5,50 e R$ 5,99"). Cada resultado é um mercado Sim/Não próprio. Em eventos exclusivos, quando um resultado é confirmado como Sim, os outros são liquidados como Não.</p>
    <h2>Contratos escalares</h2>
    <p>Alguns mercados pagam de forma <b>proporcional</b> ao valor final, como na Kalshi. Ex.: "Selic no fim de 2027", com piso 8% e teto 16%. Se a Selic fechar em 12%, cada <b>Sim</b> recebe 50¢ e cada <b>Não</b> recebe 50¢. Abaixo do piso, o Sim recebe 0¢; acima do teto, 100¢. O preço do Sim mostra o valor que o mercado espera.</p>
    <h2>Bônus diário</h2>
    <p>Todo dia você pode pegar <b>${F(cfg.daily_bonus)} Fichas</b> de bônus no botão 🎁 do topo. O bônus não conta como lucro no ranking.</p>
    <h2>Regras e limites</h2>
    <ul><li><b>Limite de posição</b>: como na Kalshi, é a <b>perda máxima</b> que cada pessoa pode ter num mercado (padrão ${F(cfg.default_max_loss)} Fichas), somando posições e garantias de ordens abertas.</li>
      <li>Cada mercado tem <b>regras de resolução</b> e uma <b>fonte oficial</b>. O resultado pode ficar <b>em revisão</b> antes da liquidação.</li>
      <li>A negociação <b>encerra automaticamente</b> no horário; as ordens abertas são canceladas e as garantias devolvidas.</li>
      <li>A administração pode <b>pausar</b> um mercado em caso de problema.</li>
      <li>Mercados podem ser <b>recorrentes</b> (diários ou semanais): ao encerrar, a próxima edição abre sozinha.</li></ul>
    <h2>API para desenvolvedores</h2>
    <p>Gere uma chave na <a href="#/carteira" class="link">Carteira</a> e envie <code>Authorization: Bearer SUA_CHAVE</code>. Valores em centavos de Ficha.</p>
    <pre>GET    /api/events                       eventos e mercados
GET    /api/markets/{id}                 mercado, livro, histórico
GET    /api/markets/{id}/book            livro de ofertas
POST   /api/orders                       {"marketId","side":"YES|NO","action":"BUY|SELL","type":"limit|market","price","qty",
                                          "tif":"gtc|ioc|fok","expires_at","post_only","reduce_only","max_cost",
                                          "client_order_id","stp":"taker_at_cross|maker","cancel_on_pause"}
POST   /api/orders/{id}/amend            {"price","qty"}  alterar / diminuir
POST   /api/combos/quote                 {"qty","legs":[{"marketId","side"}]}  cotação (15 s)
POST   /api/combos/accept                {"quoteId"}
POST   /api/combos/{id}/sell-quote       cotação de recompra
POST   /api/rfqs                         {"qty","legs"}  pedido de cotação aberto a todos (5 min)
GET    /api/rfqs[?role=maker]            seus pedidos com cotações / pedidos de outros para cotar
POST   /api/rfqs/{id}/quotes             {"yes_bid","no_bid"}  cotar (substitui a anterior)
DELETE /api/rfqs/{id}/quotes             retirar sua cotação
POST   /api/rfqs/{id}/accept             {"quoteId","side":"YES|NO"}  aceitar
DELETE /api/rfqs/{id}                    cancelar seu pedido
GET    /api/orders?status=open           suas ordens
DELETE /api/orders/{id}                  cancelar
GET    /api/portfolio                    saldo, posições, negócios
GET    /api/stream                       eventos em tempo real (SSE)</pre>
    <h2>API no formato da Kalshi</h2>
    <p>Robôs feitos para a Kalshi funcionam aqui trocando só o endereço base. Gere a chave em Carteira › Chaves no formato da Kalshi e assine cada requisição como na Kalshi (cabeçalhos KALSHI-ACCESS-KEY, KALSHI-ACCESS-TIMESTAMP e KALSHI-ACCESS-SIGNATURE). Valores em "dólares" são Fichas.</p>
    <pre>GET    /trade-api/v2/exchange/status
GET    /trade-api/v2/markets[?event_ticker=&amp;status=open&amp;tickers=]
GET    /trade-api/v2/markets/PAL-M{id}
GET    /trade-api/v2/markets/PAL-M{id}/orderbook
GET    /trade-api/v2/markets/trades?ticker=
GET    /trade-api/v2/events · /events/PAL-E{id} · /series/{código}
GET    /trade-api/v2/portfolio/balance · /positions · /orders · /fills
POST   /trade-api/v2/portfolio/events/orders   {"ticker","side":"bid|ask","count":"10.00","price":"0.5600","time_in_force":"good_till_canceled"}
POST   /trade-api/v2/portfolio/orders          formato antigo: {"ticker","side":"yes|no","action":"buy|sell","count","yes_price"}
DELETE /trade-api/v2/portfolio/events/orders/{id}
WS     /trade-api/ws/v2   canais orderbook_delta, ticker, trade e fill</pre>
  </div>`;
}

// ---------- roteador ----------
let returnTo = null; // página para voltar depois do login
async function route() {
  const hash = location.hash.slice(1) || '/';
  if (!/^\/(entrar|esqueci|redefinir|verificar)/.test(hash)) returnTo = '#' + hash;
  const [path, query] = hash.split('?');
  const params = new URLSearchParams(query || '');
  current = null; if (chart) { chart.destroy(); chart = null; } if (depthChart) { depthChart.destroy(); depthChart = null; }
  $$('[data-nav]').forEach(a => a.classList.toggle('active',
    (a.dataset.nav === 'home' && (path === '/' || path.startsWith('/mercado') || path.startsWith('/evento'))) || path === '/' + a.dataset.nav));
  try {
    let m;
    if (privateSite && !me && !/^\/(entrar|esqueci|redefinir)/.test(path)) { pageAuth(); return; }
    if (path === '/') await pageHome(params);
    else if ((m = path.match(/^\/evento\/(\d+)$/))) await pageEvent(+m[1]);
    else if ((m = path.match(/^\/mercado\/(\d+)$/))) await pageMarket(+m[1], params);
    else if (path === '/carteira') await pagePortfolio();
    else if (path === '/ranking') await pageRanking();
    else if (path === '/notificacoes') await pageNotifications();
    else if (path === '/como-funciona') pageHelp();
    else if (path === '/entrar') await pageAuth(params);
    else if (path === '/verificar') pageVerify();
    else if (path === '/esqueci') pageForgot();
    else if (path === '/combo') pageCombo();
    else if (path === '/cotar') await pageQuoteRfqs();
    else if (path === '/redefinir') pageReset(params);
    else if (path === '/admin') await pageAdmin();
    else if (path === '/admin/taxas') await pageAdminFees();
    else if (path === '/admin/parametros') await pageAdminSettings();
    else if (path === '/admin/premios') await pageAdminRewards();
    else if (path === '/premios') await pageRewards();
    else app.innerHTML = '<div class="empty">Página não encontrada.</div>';
  } catch (e) { app.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', route);
(async () => {
  try { cfg = await api('/config'); await refreshMe(); if (me || !privateSite) categories = await api('/categories'); } catch {}
  route(); connectStream(); renderSlipBar();
})();

// App instalável (PWA)
if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
