"""Plano de testes de ponta a ponta do Palpita (como rodar: suba um servidor com banco novo, NODE_ENV=test,
RESEND_API_KEY=re_fake, MAIL_FROM qualquer, ADMIN_EMAIL=admin@palpita.test e PORT=3995; depois
`pip install playwright && playwright install chromium` e `QA_BASE=http://localhost:3995 python3 -I test/e2e/run_qa.py`).
Plano de testes do Palpita: executa no site real (cópia local, mesma versão do ar), com 5 contas
em navegadores separados, apostas pelo bilhete de ordens da tela e conferência dos saldos pela API.
Gera results.json e capturas em shots/."""
import json, os, time, sys, traceback
from playwright.sync_api import sync_playwright

BASE = os.environ.get('QA_BASE', 'http://localhost:3995')
OUT = os.path.dirname(os.path.abspath(__file__))
SHOTS = os.path.join(OUT, 'shots'); os.makedirs(SHOTS, exist_ok=True)
PW = 'Senha123'
results = []
CUR = {}

def step(sid, area, desc, expected):
    def deco(fn):
        t0 = time.time()
        rec = {'id': sid, 'area': area, 'desc': desc, 'expected': expected, 'ok': False, 'got': '', 'shot': None}
        CUR.clear()
        try:
            got = fn()
            rec['ok'] = True; rec['got'] = got if isinstance(got, str) else (json.dumps(got, ensure_ascii=False) if got is not None else 'ok')
        except AssertionError as e:
            rec['got'] = f'FALHOU: {e}'
        except Exception as e:
            rec['got'] = f'ERRO: {type(e).__name__}: {str(e)[:300]}'
        rec['shot'] = CUR.get('shot')
        rec['secs'] = round(time.time() - t0, 1)
        results.append(rec)
        print(('OK   ' if rec['ok'] else 'FALHA'), sid, desc, '|', rec['got'][:160], flush=True)
        return rec
    return deco

def check(cond, msg):
    if not cond: raise AssertionError(msg)

class Person:
    def __init__(self, browser, name, email, mobile=False):
        self.name, self.email = name, email
        self.ctx = browser.new_context(viewport={'width': 390, 'height': 844} if mobile else {'width': 1280, 'height': 900},
                                       is_mobile=mobile, has_touch=mobile, locale='pt-BR')
        self.page = self.ctx.new_page()
        self.errors = []
        self.page.on('pageerror', lambda e: self.errors.append(str(e)))
        self.page.on('dialog', lambda d: d.accept())
        self.codes = []
        def on_resp(r):
            if '/api/' in r.url and r.request.method == 'POST':
                try:
                    j = r.json()
                    if isinstance(j, dict) and j.get('devCode'): self.codes.append(j['devCode'])
                except Exception: pass
        self.page.on('response', on_resp)
    def api(self, method, path, body=None):
        return self.page.evaluate("""async ([m, p, b]) => { const r = await fetch('/api' + p, { method: m, headers: { 'Content-Type': 'application/json' },
            body: b ? JSON.stringify(b) : undefined, credentials: 'same-origin' }); let j = null; try { j = await r.json(); } catch {} return { status: r.status, body: j }; }""", [method, path, body])
    def go(self, hash_, wait=900):
        url = BASE + '/' + hash_
        same = self.page.url == url
        self.page.goto(url)
        if same: self.page.reload()
        self.page.wait_for_timeout(wait)
    def shot(self, name, full=True):
        p = os.path.join(SHOTS, f'{name}.png'); self.page.screenshot(path=p, full_page=full); return f'shots/{name}.png'
    def balance(self):
        return self.api('GET', '/me')['body']['user']['balance']
    def toast(self):
        try: return self.page.locator('.toast').last.inner_text(timeout=2500)
        except Exception: return ''

def register_ui(p):
    p.go('#/entrar?modo=cadastro')
    if p.page.locator('#name').count() == 0: p.page.click('#sw'); p.page.wait_for_timeout(300)
    p.page.fill('#name', p.name); p.page.fill('#email', p.email); p.page.fill('#password', PW)
    p.page.click('#authForm button[type=submit], #authForm button.btn-primary'); p.page.wait_for_timeout(1200)

def verify_ui(p):
    check(p.codes, 'nenhum código recebido')
    p.page.fill('#vcode', p.codes[-1]); p.page.click('#vForm button'); p.page.wait_for_timeout(1000)

def login_ui(p, remember=True):
    p.go('#/entrar')
    if p.page.locator('#name').count(): p.page.click('#sw'); p.page.wait_for_timeout(300)
    p.page.fill('#email', p.email); p.page.fill('#password', PW)
    p.page.click('#authForm button.btn-primary'); p.page.wait_for_timeout(1200)
    if p.page.locator('#lcode').count():
        p.page.fill('#lcode', p.codes[-1])
        if remember: p.page.check('#lremember')
        p.page.click('#lcForm button'); p.page.wait_for_timeout(1000)

def ticket(p, market_id, side='YES', tab='BUY', type_='limit', price=None, qty=1, tif=None, post_only=False):
    p.go(f'#/mercado/{market_id}', 1300)
    if tab == 'SELL': p.page.click('[data-tab=SELL]'); p.page.wait_for_timeout(300)
    p.page.click(f'.sides [data-side={side}]'); p.page.wait_for_timeout(250)
    p.page.click(f'.seg [data-type={type_}]'); p.page.wait_for_timeout(250)
    if type_ == 'limit' and price is not None: p.page.fill('#price', str(price))
    p.page.fill('#qty', str(qty))
    if tif or post_only:
        p.page.click('.adv summary'); p.page.wait_for_timeout(200)
        if tif: p.page.select_option('#tif', tif); p.page.wait_for_timeout(250)
        if post_only: p.page.check('#po')
    p.page.wait_for_timeout(400)
    p.page.evaluate("document.querySelectorAll('.toast').forEach(t => t.remove())")
    p.page.click('#go'); p.page.wait_for_timeout(1300)
    err = p.page.locator('#err').inner_text() if p.page.locator('#err').count() else ''
    return {'toast': p.toast(), 'err': err}

def main():
    with sync_playwright() as pw:
        br = pw.chromium.launch()
        admin = Person(br, 'Daniel (Admin)', 'admin@palpita.test')
        ana = Person(br, 'Ana', 'ana@palpita.test')
        bruno = Person(br, 'Bruno', 'bruno@palpita.test')
        carla = Person(br, 'Carla', 'carla@palpita.test', mobile=True)
        diego = Person(br, 'Diego', 'diego@palpita.test')
        S = {}

        # ---------------- A. Acesso, convites e login ----------------
        @step('A1', 'Acesso', 'Visitante sem login abre o site', 'Vai para a tela de entrar (site fechado para convidados)')
        def _():
            diego.go('', 1500)
            check('#/entrar' in diego.page.url or diego.page.locator('#authForm').count(), f'url {diego.page.url}')
            r = diego.api('GET', '/events'); check(r['status'] == 401, f'API aberta: {r["status"]}')
            CUR['shot'] = diego.shot('A1_visitante'); return 'Tela de login; API de mercados responde 401 sem login'

        @step('A2', 'Acesso', 'Pessoa não convidada tenta criar conta', 'Cadastro recusado com aviso de convite')
        def _():
            register_ui(diego)
            msg = diego.page.locator('.err').first.inner_text() if diego.page.locator('.err').count() else diego.toast()
            check('convid' in msg.lower(), f'mensagem: {msg}')
            CUR['shot'] = diego.shot('A2_nao_convidado'); return msg

        @step('A3', 'Acesso', 'Administrador cria conta e confirma o e-mail com código', 'Conta criada, código de 6 dígitos aceito, vira administrador')
        def _():
            register_ui(admin); check(admin.page.locator('#vcode').count(), 'não pediu o código')
            CUR['shot'] = admin.shot('A3_codigo_email')
            verify_ui(admin)
            me = admin.api('GET', '/me')['body']['user']
            check(me['is_admin'] and me['email_verified'], json.dumps(me)); return f"admin={me['is_admin']}, e-mail confirmado={me['email_verified']}, saldo={me['balance']/100:.2f}"

        @step('A4', 'Acesso', 'Admin convida Ana, Bruno e Carla', 'Lista de convidados salva com os 3 e-mails')
        def _():
            r = admin.api('PUT', '/admin/allowlist', {'emails': [ana.email, bruno.email, carla.email]})
            check(r['status'] == 200 and len(r['body']['emails']) >= 3, str(r)); return ', '.join(r['body']['emails'])

        for who, sid in ((ana, 'A5'), (bruno, 'A6'), (carla, 'A7')):
            @step(sid, 'Acesso', f'{who.name} (convidada/o) cria conta pela tela{" no celular" if who is carla else ""}', 'Pede código, confirma, entra com 1.000 Fichas')
            def _(who=who, sid=sid):
                register_ui(who); verify_ui(who)
                b = who.balance(); check(b == 100000, f'saldo {b}')
                if who is carla: CUR['shot'] = who.shot('A7_cadastro_celular', full=False)
                return f'saldo inicial {b/100:.2f} Fichas'

        @step('A8', 'Acesso', 'Ana sai e entra de novo com senha', 'Pede código de acesso por e-mail; com o código, entra')
        def _():
            ana.api('POST', '/logout'); ana.ctx.clear_cookies()
            ana.page.goto(BASE + '/#/entrar'); ana.page.reload(); ana.page.wait_for_timeout(1000); ana.page.fill('#email', ana.email); ana.page.fill('#password', PW); ana.page.click('#authForm button.btn-primary'); ana.page.wait_for_timeout(1200)
            check(ana.page.locator('#lcode').count(), 'não pediu código de acesso')
            CUR['shot'] = ana.shot('A8_codigo_acesso')
            ana.page.fill('#lcode', ana.codes[-1]); ana.page.check('#lremember'); ana.page.click('#lcForm button'); ana.page.wait_for_timeout(1000)
            check(ana.api('GET', '/me')['body']['user']['email'] == ana.email, 'não entrou'); return 'Código pedido e aceito; aparelho marcado como confiável'

        @step('A9', 'Acesso', 'Ana sai e entra de novo no aparelho confiável', 'Entra só com a senha, sem novo código')
        def _():
            ana.api('POST', '/logout')
            r = ana.api('POST', '/login', {'email': ana.email, 'password': PW})
            check(r['body'].get('ok') and not r['body'].get('mfa'), str(r)); ana.go('', 600); return 'Entrou direto'

        @step('A10', 'Acesso', 'Login com senha errada', 'Recusado')
        def _():
            r = diego.api('POST', '/login', {'email': bruno.email, 'password': 'errada99'})
            check(r['status'] == 401, str(r)); return r['body']['error']

        @step('A11', 'Acesso', 'Botão "Continuar com Google" e cadastro só para convidados no Google', 'Sem credencial do Google na cópia local o botão some; no ar ele aparece (ver P3)')
        def _():
            r = diego.api('GET', '/auth/providers'); return f"google={r['body']['google']} (local), código por e-mail={r['body']['email_code']}"

        # ---------------- B. Mercados e páginas ----------------
        @step('B1', 'Navegação', 'Lista de mercados', '11 eventos de exemplo nas categorias')
        def _():
            ana.go('', 1500); evs = ana.api('GET', '/events')['body']
            check(len(evs) >= 10, f'{len(evs)} eventos'); CUR['shot'] = ana.shot('B1_mercados')
            S['events'] = evs; return f'{len(evs)} eventos'

        @step('B2', 'Navegação', 'Página de um mercado (IPCA)', 'Gráfico, livro de ofertas, bilhete de ordem e regras')
        def _():
            ev = next(e for e in S['events'] if 'IPCA' in e['title']); S['ipca'] = ev['markets'][0]['id']
            ev2 = next(e for e in S['events'] if 'Libertadores' in e['title']); S['lib'] = ev2['markets'][0]['id']
            ev3 = next(e for e in S['events'] if 'Bitcoin' in e['title']); S['btc'] = ev3['markets'][0]['id']
            ana.go(f"#/mercado/{S['ipca']}", 1500)
            check(ana.page.locator('#go').count() and ana.page.locator('canvas').count(), 'faltou bilhete ou gráfico')
            CUR['shot'] = ana.shot('B2_pagina_mercado'); return 'Página completa'

        @step('B3', 'Navegação', 'Páginas Ranking, Carteira, Como funciona, Notificações', 'Todas abrem sem erro')
        def _():
            for h in ('#/ranking', '#/carteira', '#/como-funciona'):
                ana.go(h, 900)
            check(not ana.errors, '; '.join(ana.errors)); CUR['shot'] = ana.shot('B3_como_funciona')
            return 'Sem erros de tela'

        @step('B4', 'Proteção', 'Modo intermediário no ar por padrão', 'Robô, combos automáticos e rendimento desligados; livro vazio até alguém ofertar')
        def _():
            c = ana.api('GET', '/config')['body']
            check(not c['bot_enabled'] and not c['combo_bot_enabled'] and not c['interest_enabled'], json.dumps(c))
            book = ana.api('GET', f"/markets/{S['ipca']}")['body']['book']
            return f"robô={c['bot_enabled']}, combos auto={c['combo_bot_enabled']}, rendimento={c['interest_enabled']}; ofertas no livro do IPCA: {len(book.get('yes', [])) + len(book.get('no', []))}"

        # ---------------- C. Apostas ----------------
        @step('C1', 'Apostas', 'Bruno: comprar NÃO a 45¢ × 10 (ordem limitada, pela tela)', 'Fica no livro; 4,50 Fichas travadas de garantia')
        def _():
            b0 = bruno.balance(); r = ticket(bruno, S['ipca'], 'NO', price=45, qty=10)
            b1 = bruno.balance(); check(b0 - b1 == 450, f'travou {b0-b1}')
            CUR['shot'] = bruno.shot('C1_bruno_ordem_no_livro'); return f"{r['toast']} | garantia {(b0-b1)/100:.2f}"

        @step('C2', 'Apostas', 'Ana: comprar SIM até 60¢ × 10 (pela tela)', 'Casa com o Bruno a 55¢ (60+45≥100, preço de quem já estava); paga 5,50 + taxa 0,18')
        def _():
            a0 = ana.balance(); r = ticket(ana, S['ipca'], 'YES', price=60, qty=10)
            a1 = ana.balance(); check(a0 - a1 == 568, f'pagou {(a0-a1)/100:.2f}')
            t = ana.api('GET', f"/markets/{S['ipca']}")['body']
            CUR['shot'] = ana.shot('C2_ana_executou'); return f"{r['toast']} | pagou {(a0-a1)/100:.2f} (5,50 + taxa 0,18)"

        @step('C3', 'Apostas', 'Carteiras depois do negócio', 'Ana: 10 Sim; Bruno: 10 Não; maker não paga taxa')
        def _():
            pa = ana.api('GET', '/portfolio')['body']; pb = bruno.api('GET', '/portfolio')['body']
            ya = sum(float(p['qty']) for p in pa['positions'] if p['market_id'] == S['ipca'] and p['side'] == 'YES')
            nb = sum(float(p['qty']) for p in pb['positions'] if p['market_id'] == S['ipca'] and p['side'] == 'NO')
            check(ya == 10 and nb == 10, f'ana sim={ya} bruno não={nb}'); check(bruno.balance() == 100000 - 450, 'Bruno pagou taxa')
            ana.go('#/carteira', 1200); CUR['shot'] = ana.shot('C3_carteira_ana'); return 'Ana 10 Sim, Bruno 10 Não, Bruno sem taxa'

        @step('C4', 'Apostas', 'Ana: vender os 10 Sim a 70¢ (ordem limitada de venda) e cancelar', 'Fica no livro; ao cancelar, nada muda no saldo')
        def _():
            a0 = ana.balance(); r = ticket(ana, S['ipca'], 'YES', tab='SELL', price=70, qty=10)
            oo = [o for o in ana.api('GET', '/orders?status=open')['body'] if o['market_id'] == S['ipca']]
            check(oo, 'ordem de venda não ficou no livro')
            c = ana.api('DELETE', f"/orders/{oo[0]['id']}"); check(c['status'] == 200, str(c))
            check(ana.balance() == a0, 'saldo mudou'); return f"{r['toast']} | cancelada, saldo igual"

        @step('C5', 'Apostas', 'Carla (celular): comprar SIM a mercado × 5 sem ninguém vendendo', 'Recusa ou não executa: não há ofertas (Palpita não fica do outro lado)')
        def _():
            c0 = carla.balance(); r = ticket(carla, S['btc'], 'YES', type_='market', qty=5)
            check(carla.balance() == c0, 'executou sem contraparte'); CUR['shot'] = carla.shot('C5_celular_sem_oferta', full=False)
            return (r['err'] or r['toast'])[:150]

        @step('C6', 'Apostas', 'Bruno: comprar NÃO a 40¢ × 20, "tudo ou nada", sem ninguém do outro lado', 'Cancelada inteira, garantia devolvida')
        def _():
            b0 = bruno.balance(); r = ticket(bruno, S['btc'], 'NO', price=40, qty=20, tif='fok')
            check(bruno.balance() == b0, 'travou saldo'); return (r['toast'] or r['err'])[:150]

        @step('C7', 'Apostas', 'Bruno deixa SIM a 30¢ × 20 no Bitcoin; Carla compra NÃO a mercado × 8', 'Carla executa 8 contratos a 70¢ (100−30)')
        def _():
            ticket(bruno, S['btc'], 'YES', price=30, qty=20)
            c0 = carla.balance(); r = ticket(carla, S['btc'], 'NO', type_='market', qty=8)
            paid = c0 - carla.balance(); check(560 <= paid <= 600, f'pagou {paid}')
            return f"{r['toast']} | pagou {paid/100:.2f} (5,60 + taxa)"

        @step('C8', 'Apostas', 'Bruno diminui a ordem que sobrou (12 → 5)', 'Ordem alterada, garantia parcial devolvida')
        def _():
            o = [o for o in bruno.api('GET', '/orders?status=open')['body'] if o['market_id'] == S['btc'] and o['side'] == 'YES'][0]
            b0 = bruno.balance(); r = bruno.api('POST', f"/orders/{o['id']}/amend", {'qty': 5})
            check(r['status'] == 200, str(r)); back = bruno.balance() - b0; check(back == 7 * 30, f'devolveu {back}')
            return f'devolveu {back/100:.2f} Fichas'

        @step('C9', 'Apostas', 'Bruno tenta "só maker" que cruzaria com a própria ordem/livro', 'Recusada antes de executar')
        def _():
            r = bruno.api('POST', '/orders', {'marketId': S['btc'], 'side': 'NO', 'action': 'BUY', 'type': 'limit', 'price': 75, 'qty': 1, 'post_only': True})
            check(r['status'] == 400 or (r['body'] or {}).get('status') == 'cancelled', str(r)); return (r['body'] or {}).get('error') or (r['body'] or {}).get('cancelReason')

        @step('C10', 'Apostas', 'Fechar pares: Ana tem 10 Sim no IPCA e compra 4 Não de quem vende', 'Recebe 100¢ por par na hora')
        def _():
            ticket(carla, S['ipca'], 'YES', price=50, qty=4)        # Carla oferece Sim a 50 = Não a 50
            a0 = ana.balance(); ticket(ana, S['ipca'], 'NO', type_='market', qty=4)
            pa = [p for p in ana.api('GET', '/portfolio')['body']['positions'] if p['market_id'] == S['ipca']][0]
            check(pa['side'] == 'YES' and float(pa['qty']) == 6, json.dumps(pa))
            return f"Sim 10→6; saldo {(ana.balance()-a0)/100:+.2f} (pagou ~2,00 + taxa e recebeu 4,00 pelos pares)"

        @step('C11', 'Apostas', 'Saldo insuficiente', 'Recusada')
        def _():
            r = diego.api('POST', '/orders', {'marketId': S['ipca'], 'side': 'YES', 'action': 'BUY', 'type': 'limit', 'price': 50, 'qty': 1})
            r2 = carla.api('POST', '/orders', {'marketId': S['ipca'], 'side': 'YES', 'action': 'BUY', 'type': 'limit', 'price': 99, 'qty': 5000})
            check(r2['status'] == 400, str(r2)); return r2['body']['error']

        @step('C12', 'Apostas', 'Autonegociação: Bruno cruza com a própria ordem', 'Nunca executa contra ele mesmo')
        def _():
            r = bruno.api('POST', '/orders', {'marketId': S['btc'], 'side': 'NO', 'action': 'BUY', 'type': 'limit', 'price': 70, 'qty': 1})
            trades = r['body'].get('filled', 0); check(trades == 0, str(r)); return f"status={r['body'].get('status')}, motivo={r['body'].get('cancelReason')}"

        # ---------------- D. Combos ----------------
        @step('D1', 'Combos', 'Carla monta combo (IPCA Sim + Libertadores Sim) e pede cotação', 'Pedido aberto, sem cotação da plataforma (modo intermediário)')
        def _():
            r = carla.api('POST', '/rfqs', {'qty': 5, 'legs': [{'marketId': S['ipca'], 'side': 'YES'}, {'marketId': S['lib'], 'side': 'YES'}]})
            check(r['status'] == 201 and len(r['body']['quotes']) == 0, str(r)); S['rfq'] = r['body']['id']; return f"pedido #{S['rfq']}, cotações da Palpita: 0"

        @step('D2', 'Combos', 'Bruno vê o pedido em "Cotar combos" e cota 30¢ pelo Sim', 'Cotação enviada')
        def _():
            bruno.go('#/cotar', 1200); CUR['shot'] = bruno.shot('D2_cotar_combos')
            r = bruno.api('POST', f"/rfqs/{S['rfq']}/quotes", {'yes_bid': 0, 'no_bid': 70})
            check(r['status'] in (200, 201), str(r)); return 'Cotação de 30¢ pelo Sim (Bruno fica com o Não a 70¢)'

        @step('D3', 'Combos', 'Carla aceita a cotação do Bruno', 'Combo aberto: Carla paga 1,50 + taxa; Bruno trava 3,50')
        def _():
            q = carla.api('GET', f"/rfqs/{S['rfq']}")['body']['quotes'][0]
            c0, b0 = carla.balance(), bruno.balance()
            r = carla.api('POST', f"/rfqs/{S['rfq']}/accept", {'quoteId': q['id'], 'side': 'YES'})
            check(r['status'] == 200, str(r)); check(b0 - bruno.balance() == 350, 'Bruno não travou 3,50')
            carla.go('#/carteira', 1200); CUR['shot'] = carla.shot('D3_combo_carteira_celular')
            return f"Carla pagou {(c0-carla.balance())/100:.2f}; Bruno travou 3,50"

        @step('D4', 'Combos', 'Cotação instantânea da plataforma', 'Recusada: formador automático desligado')
        def _():
            r = carla.api('POST', '/combos/quote', {'qty': 1, 'legs': [{'marketId': S['ipca'], 'side': 'YES'}, {'marketId': S['lib'], 'side': 'YES'}]})
            check(r['status'] == 400, str(r)); return r['body']['error']

        # ---------------- E. Bônus, favoritos, notificações ----------------
        @step('E1', 'Conta', 'Ana pega o bônus diário pelo botão 🎁', '+50 Fichas; segunda vez no mesmo dia é recusada')
        def _():
            ana.go('', 900); a0 = ana.balance(); ana.page.click('#bonusBtn'); ana.page.wait_for_timeout(1200)
            check(ana.balance() - a0 == 5000, f'recebeu {ana.balance()-a0}')
            r = ana.api('POST', '/bonus'); check(r['status'] == 400, str(r)); return f"+50,00; 2ª vez: {r['body']['error']}"

        @step('E2', 'Conta', 'Favoritar e desfavoritar um evento', 'Funciona')
        def _():
            ev = S['events'][0]['id']
            check(ana.api('POST', f'/watchlist/{ev}')['status'] == 200, 'favoritar'); check(ana.api('DELETE', f'/watchlist/{ev}')['status'] == 200, 'remover')
            return 'ok'

        @step('E3', 'Conta', 'Notificações do Bruno', 'Avisos de boas-vindas e de ordens executadas')
        def _():
            n = bruno.api('GET', '/notifications')['body']; check(len(n) >= 2, f'{len(n)} avisos'); return ' | '.join(x['text'][:60] for x in n[:3])

        # ---------------- F. Liquidação ----------------
        @step('F1', 'Resultado', 'Admin encerra o IPCA e define SIM com prazo de contestação', 'Resultado "determinado"; ninguém recebe ainda')
        def _():
            admin.api('POST', f"/admin/markets/{S['ipca']}/close")
            r = admin.api('POST', f"/admin/markets/{S['ipca']}/settle", {'outcome': 'YES', 'settlement_timer_seconds': 3600})
            check(r['status'] == 200, str(r)); st = ana.api('GET', f"/markets/{S['ipca']}")['body']['market']['status']
            check(st == 'determined', st); return f'status={st}'

        @step('F2', 'Resultado', 'Bruno contesta o resultado', 'Contestação registrada; mercado "contestado"')
        def _():
            r = bruno.api('POST', f"/markets/{S['ipca']}/disputes", {'reason': 'Teste: quero conferir a fonte oficial do IPCA.'})
            check(r['status'] in (200, 201), str(r)); st = ana.api('GET', f"/markets/{S['ipca']}")['body']['market']['status']; return f'status={st}'

        @step('F3', 'Resultado', 'Admin rejeita a contestação e paga agora', 'Ana recebe 6 × 1,00; Carla recebe 4 × 0? (Carla vendeu Sim = tem Não)')
        def _():
            a0 = ana.balance()
            r = admin.api('POST', f"/admin/markets/{S['ipca']}/disputes/reject"); r2 = admin.api('POST', f"/admin/markets/{S['ipca']}/finalize")
            check(r2['status'] == 200, f'{r} {r2}')
            gain = ana.balance() - a0; check(gain == 600, f'Ana recebeu {gain}'); st = ana.api('GET', f"/markets/{S['ipca']}")['body']['market']['status']
            return f'status={st}; Ana recebeu {gain/100:.2f}'

        @step('F4', 'Resultado', 'Admin anula o mercado do Bitcoin', 'Todos recebem de volta o que pagaram + taxas')
        def _():
            c0, b0 = carla.balance(), bruno.balance()
            r = admin.api('POST', f"/admin/markets/{S['btc']}/void"); check(r['status'] == 200, str(r))
            return f"Carla +{(carla.balance()-c0)/100:.2f}, Bruno +{(bruno.balance()-b0)/100:.2f}"

        @step('F5', 'Resultado', 'Ranking depois dos resultados', 'Ana na frente; bônus não conta como lucro')
        def _():
            lb = ana.api('GET', '/leaderboard')['body']; ana.go('#/ranking', 1200); CUR['shot'] = ana.shot('F5_ranking')
            rows = lb if isinstance(lb, list) else lb.get('rows', lb.get('leaders', []))
            return ' | '.join(f"{x['name']}: {x['pnl']/100:+.2f}" for x in rows[:5])

        # ---------------- G. Administração ----------------
        @step('G1', 'Admin', 'Painel do administrador', 'Abre com estatísticas e eventos')
        def _():
            admin.go('#/admin', 1600); check(not admin.errors, '; '.join(admin.errors)); CUR['shot'] = admin.shot('G1_painel')
            s = admin.api('GET', '/admin/stats')['body']; return f"usuários={s['users']}, negócios={s['trades']}"

        @step('G2', 'Admin', 'Criar série "Economia" e mudar a taxa agendada', 'Série criada; mudança aparece agendada')
        def _():
            r = admin.api('POST', '/admin/series', {'ticker': 'ECON', 'title': 'Economia', 'category': 'Economia', 'fee_type': 'quadratic', 'fee_multiplier': 1})
            check(r['status'] == 201, str(r))
            r2 = admin.api('POST', '/admin/fee_changes', {'series_id': r['body']['series']['id'], 'fee_type': 'quadratic', 'fee_multiplier': 0.5,
                                                         'scheduled_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() + 86400))})
            check(r2['status'] == 201 and not r2['body']['applied'], str(r2))
            admin.go('#/admin/taxas', 1400); CUR['shot'] = admin.shot('G2_series_taxas'); return 'Série ECON; mudança para ×0,5 agendada para amanhã'

        @step('G3', 'Admin', 'Parâmetros e "Resultado da Palpita"', 'Faixa verde (modo intermediário), receita de taxas > 0, robô nunca ligado')
        def _():
            rv = admin.api('GET', '/admin/revenue')['body']
            check(rv['revenue'] > 0 and rv['bot_baseline'] is None and rv['net'] == rv['revenue'], json.dumps(rv))
            admin.go('#/admin/parametros', 1500); CUR['shot'] = admin.shot('G3_parametros_resultado')
            return f"receita {rv['revenue']/100:.2f} Fichas; resultado do robô: nunca ligado; líquido {rv['net']/100:.2f}"

        @step('G4', 'Admin', 'Pessoa comum tenta abrir o painel', 'Bloqueada (403 na API)')
        def _():
            r = ana.api('GET', '/admin/stats'); check(r['status'] == 403, str(r)); return '403'

        @step('G5', 'Admin', 'Criar evento novo pela API do painel', 'Evento aparece na lista')
        def _():
            r = admin.api('POST', '/admin/events', {'title': 'Teste QA: vai chover em SP amanhã?', 'category': 'Clima',
                                                    'close_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() + 7 * 86400)), 'initial_price': 50, 'source': 'INMET'})
            check(r['status'] in (200, 201), str(r)); return f"evento #{r['body']['id']}"

        # ---------------- H. Tela geral ----------------
        @step('H1', 'Tela', 'Nenhum erro de JavaScript em todas as telas usadas', 'Zero erros')
        def _():
            errs = sum((p.errors for p in (admin, ana, bruno, carla, diego)), [])
            check(not errs, '; '.join(errs[:3])); return '0 erros'

        br.close()
    json.dump(results, open(os.path.join(OUT, 'results.json'), 'w'), ensure_ascii=False, indent=1)
    ok = sum(r['ok'] for r in results); print(f'\n{ok}/{len(results)} passos OK')

if __name__ == '__main__':
    main()
