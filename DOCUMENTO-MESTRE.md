# DOCUMENTO MESTRE — Palpita

> Registro oficial do projeto: o que foi feito, como funciona, onde está e o que vem depois.
> **Atualize este documento a cada mudança importante** (seção "Histórico de mudanças").

---

## 1. Visão geral

| Item | Valor |
|---|---|
| **Nome** | Palpita (nome provisório) |
| **O que é** | Plataforma de mercados de previsão que reproduz a **lógica de negócio da Kalshi** (livro de ofertas, ordens, taxas, eventos, liquidação), com marca e visual próprios |
| **Versão atual** | **2.1** — livro de ofertas no modelo da Kalshi + contratos escalares, bônus diário, recuperação de senha, favoritos, busca, app instalável |
| **Moeda** | Somente **Fichas virtuais**: não podem ser compradas nem trocadas por dinheiro ou prêmios |
| **Dono** | dbdanielbaracho |
| **Código** | https://github.com/dbdanielbaracho/palpita (privado) |
| **Hospedagem** | Railway (projeto `palpita`), com deploy automático a cada push na branch `main` |
| **Site no ar** | https://palpita-production.up.railway.app |
| **Início** | 15/12/2026 |

### Aviso legal / regulatório
- Operar mercados de previsão **com dinheiro real** é atividade regulada. Nos EUA, a Kalshi é autorizada pela CFTC.
- **Situação no Brasil (pesquisada em 15/12/2026):** desde abril de 2026, uma resolução do Conselho Monetário Nacional proíbe mercados de previsão com dinheiro sobre esportes, eleições e outros eventos não econômicos. Só ficaram permitidos contratos ligados a indicadores econômicos e financeiros (índices de preços, juros, câmbio). O governo bloqueou 27 plataformas, entre elas a Kalshi e a Polymarket.
- **Conclusão:** o Palpita continua só com Fichas virtuais. Qualquer mudança nisso exige um advogado **antes**.
- O Palpita **não usa o nome, o logo nem o visual da Kalshi**. É uma marca própria.

---

## 2. Regras de negócio (iguais às da Kalshi)

### 2.1 Contratos
- Cada **mercado** é uma pergunta Sim/Não. O contrato vencedor paga **100¢ (1 Ficha)**; o perdedor, **0¢**.
- O preço vai de **1¢ a 99¢** e representa a probabilidade.
- Os valores são guardados em **centavos de Ficha** (números inteiros), sem arredondamentos escondidos.

### 2.2 Livro de ofertas (CLOB)
- Só existem **ordens de compra de Sim** e **ordens de compra de Não**.
- **Vender Sim a p¢ = comprar Não a (100 − p)¢.** Na tela, o usuário vê "Vender"; internamente vira a compra do lado oposto, como na Kalshi.
- Uma compra de Sim a **p** casa com uma compra de Não a **q** quando **p + q ≥ 100**.
- **Prioridade preço-tempo:** melhor preço primeiro; no mesmo preço, a ordem mais antiga.
- **Preço do negócio:** o da ordem que já estava no livro (**maker**). Quem chega (**taker**) pode pagar menos que o seu limite.
- **Auto-negociação bloqueada:** uma ordem nunca casa com outra do mesmo usuário.
- Na tela, o livro mostra **"Compras de Sim"** (ordens de Sim) e **"Vendas de Sim"** (ordens de Não convertidas: 100 − preço).

### 2.3 Tipos de ordem
| Tipo | Como funciona |
|---|---|
| **Limitada** | O usuário define o preço máximo (compra) ou mínimo (venda). O que executar na hora executa; o resto fica no livro até executar, ser cancelado ou o mercado fechar. |
| **A mercado** | Executa na hora contra as melhores ofertas, até a quantidade pedida. O que não encontrar oferta é cancelado. Sem nenhuma oferta, é recusada. |

### 2.4 Colateral (garantia total)
- Ordem limitada de compra: **preço × contratos** fica travado do saldo até executar ou ser cancelada.
- **Venda coberta** (quem já tem o contrato e vende) não trava garantia. A cobertura é controlada para que a mesma posição não cubra duas vendas.
- Ao executar a um preço melhor que o limite, ou ao cancelar, a diferença volta para o saldo.
- Saldo nunca fica negativo: toda movimentação é verificada de forma atômica no banco.

### 2.5 Netting (compensação)
- Quem tem Sim e compra Não (ou o contrário) **fecha pares**: cada par vale 100¢ garantidos e é pago na hora.
- O lucro realizado de cada par é calculado e guardado na posição.

### 2.6 Taxas (fórmula da Kalshi)
```
taxa = arredondar_para_cima( taxa% × C × P × (1 − P) )
```
C = contratos; P = preço em Fichas (0,01 a 0,99); arredondamento para cima no centavo.
- **Taker** (executa na hora contra o livro): **7%** (padrão).
- **Maker** (ordem que estava no livro): **0%** (padrão). Configurável por mercado, por exemplo 1,75% como em algumas séries da Kalshi.
- Sem taxa para ordens que não executam e para cancelamentos.
- Exemplo: 100 contratos a 50¢ como taker = 0,07 × 100 × 0,5 × 0,5 = **1,75 Ficha**.

### 2.7 Eventos, resultados múltiplos e faixas
- Um **evento** agrupa um ou mais mercados.
  - 1 mercado = pergunta Sim/Não simples.
  - Vários mercados = vários resultados (ex.: "Quem será campeão?") ou faixas (ex.: "Dólar entre R$ 5,50 e R$ 5,99").
- **Evento exclusivo:** quando um resultado é liquidado como Sim, todos os outros são liquidados automaticamente como Não.

### 2.7.1 Contratos escalares (pagamento parcial, como na Kalshi)
- O mercado tem um **piso** e um **teto** (ex.: Selic de 8% a 16%).
- Na liquidação, o admin informa o **valor apurado**. Cada contrato de **Sim** recebe `(valor − piso) ÷ (teto − piso) × 100¢`, arredondado e limitado entre 0¢ e 100¢. Cada **Não** recebe o restante (100¢ − Sim).
- Ex.: Selic final de 11% → Sim recebe 38¢ (37,5% arredondado) e Não recebe 62¢.
- O preço do Sim indica o **valor esperado** pelo mercado: piso + preço × (teto − piso). É isso que aparece na tela e no gráfico.
- A negociação é igual à dos outros mercados (livro, ordens, taxas, limites).

### 2.8 Limites, ciclo de vida e resolução
- **Limite de posição** por usuário e por mercado (padrão: **25.000 contratos**, configurável). Conta posição + ordens abertas.
- **Estados do mercado:** `aberto` → `encerrado` → `liquidado`. Também pode estar **pausado** (negociação suspensa, ordens canceladas) ou **em revisão** (resultado sendo verificado).
- **Encerramento automático** no horário: um agendador roda a cada 30 s, fecha o mercado, cancela as ordens abertas e devolve as garantias.
- **Regras de resolução** e **fonte oficial** em cada mercado.
- **Liquidação:** paga 100¢ por contrato vencedor, zera as posições, registra o resultado e notifica os usuários.
- **Mercados recorrentes** (diários ou semanais): ao encerrar, a próxima edição é criada automaticamente.

### 2.9 Formador de mercado (liquidez)
- Um usuário robô ("Formador de Mercado") mantém **3 níveis de ofertas de cada lado** (1¢, 3¢ e 6¢ de distância do preço justo; 60, 120 e 250 contratos).
- O **preço justo** é o último preço negociado (ou a chance inicial do mercado).
- As ofertas são renovadas 3 segundos depois de cada negócio e a cada 90 segundos.
- O robô não aparece no ranking, não faz login e não tem limite de posição.
- Para desligar: variável `BOT_ENABLED=false` no Railway.

### 2.9.1 Bônus diário
- **50 Fichas por dia** por usuário (dia contado no horário de Brasília), no botão 🎁 do topo.
- O bônus **não conta como lucro**: carteira e ranking descontam o total de bônus recebido.

### 2.10 O que NÃO foi copiado (e por quê)
| Item da Kalshi | Motivo |
|---|---|
| Dinheiro real, depósitos e saques | Proibido no Brasil para esses temas; exige autorização |
| Verificação de identidade (KYC) | Só faz sentido com dinheiro real |
| Câmara de compensação regulada | Estrutura legal da Kalshi nos EUA |

---

## 3. Funcionalidades da plataforma

1. **Cadastro e login** (e-mail e senha). Cada novo usuário ganha **1.000 Fichas** e uma notificação de boas-vindas.
2. **Página inicial** com eventos por categoria (Esportes, Política, Economia, Entretenimento, Música, Clima): chance, preço de compra de Sim/Não e volume.
3. **Página do evento** (vários resultados): lista de resultados com chance e botões Sim/Não.
4. **Página do mercado:**
   - Chance atual, melhor compra/venda e gráfico do histórico de preço
   - **Livro de ofertas** (clicar num preço preenche a ordem)
   - Painel de ordem: Comprar/Vender, Sim/Não, Limitada/A mercado, preço, quantidade e **prévia** (quanto executa, preço médio, taxa, quanto fica no livro, garantia, quanto recebe se acertar)
   - Suas ordens abertas (com cancelamento) e sua posição (custo médio, lucro realizado)
   - Regras, fonte oficial, taxas e limite de posição
   - Negócios recentes e comentários
5. **Tempo real:** preços, livro e negócios atualizam sozinhos (Server-Sent Events).
6. **Carteira:** saldo disponível, garantia em ordens, valor das posições, patrimônio, lucro/prejuízo, taxas pagas, posições, ordens abertas, histórico de negócios (taker/maker), liquidações e chaves de API.
7. **Ranking:** patrimônio = saldo + garantias + posições pelo preço atual.
8. **Notificações:** ordem executada, mercado liquidado, boas-vindas.
9. **Comentários** em cada evento.
10. **Como funciona:** página com todas as regras e a documentação da API.
11. **Painel do administrador:** estatísticas; criar evento (resultados/faixas, exclusividade, taxas taker/maker, limite de posição, recorrência, fonte, regras); encerrar, pausar/retomar, marcar em revisão e liquidar Sim/Não.
12. **API para desenvolvedores** com chaves (`Authorization: Bearer plp_...`), até 5 por usuário, guardadas só como hash.
13. Tema claro/escuro e layout para celular.
14. **Busca** de mercados na página inicial (ignora acentos) e **favoritos** (☆), com filtro "★ Favoritos".
15. **Gráfico por período** (1D, 1S, 1M, Tudo) e **gráfico de profundidade** do livro (aba "Profundidade").
16. **Recuperação de senha:** "Esqueci minha senha" na tela de login. O link vale 1 hora e só pode ser usado uma vez.
    - Com `RESEND_API_KEY` e `MAIL_FROM` configurados no Railway, o link chega por e-mail (serviço Resend).
    - Sem isso, o admin gera o link em **Admin → Usuários → "Link de senha"** e envia à pessoa.
17. **Admin → Usuários:** busca por nome/e-mail, saldo, data de cadastro e geração de link de senha.
18. **App instalável (PWA):** no celular, "Adicionar à tela inicial" instala o Palpita como aplicativo, com ícone próprio. A "casca" do site abre mesmo com internet instável.

---

## 4. Arquitetura técnica

| Camada | Tecnologia |
|---|---|
| Servidor | Node.js 20+ com Express 5 |
| Banco | PostgreSQL (serviço Postgres do Railway) |
| Autenticação | bcrypt + cookie JWT httpOnly (30 dias) ou chave de API |
| Tempo real | Server-Sent Events (`/api/stream`) |
| Frontend | HTML + CSS + JavaScript puro (SPA com rotas `#/`), sem etapa de build |
| Gráficos | Chart.js servido pelo próprio servidor (`/vendor/chart.js`) |
| Testes | `node --test` (18 testes de ponta a ponta do motor) |

### Estrutura de arquivos
```
palpita/
├── server.js            # API, autenticação, tempo real, agendador
├── engine.js            # MOTOR: casamento de ordens, colateral, netting, taxas, liquidação
├── bot.js               # robô formador de mercado
├── db.js                # tabelas, migração v1→v2, eventos de exemplo
├── public/
│   ├── index.html
│   ├── styles.css
│   └── app.js           # todas as telas
├── test/engine.test.js  # testes do motor
└── DOCUMENTO-MESTRE.md  # este documento
```

### Banco de dados (criado/migrado automaticamente ao iniciar)
| Tabela | Conteúdo |
|---|---|
| `meta` | versão do esquema (atual: 3) |
| `users` | nome, e-mail, hash da senha, saldo (centavos), admin, robô |
| `api_keys` | hash da chave, prefixo, último uso |
| `events` | título, descrição, categoria, exclusivo |
| `markets` | evento, resultado, regras, fonte, encerramento, estado, pausado, em revisão, resultado final, preço inicial/último, volume, taxas, limite de posição, recorrência |
| `orders` | usuário, mercado, lado, preço, quantidade, restante, parte coberta, garantia travada, tipo, estado |
| `positions` | contratos e custo de Sim e de Não, lucro realizado, taxas pagas |
| `trades` | taker, maker, lado do agressor, preço do Sim, quantidade, taxas |
| `price_history` | histórico de preço (gráfico) |
| `settlements` | pagamentos de cada liquidação |
| `notifications` | avisos para o usuário |
| `comments` | comentários por evento |
| `password_resets` | links de redefinição de senha (só o hash, validade, uso único) |
| `watchlist` | favoritos de cada usuário |

**Migrações:** v1→v2 recriou o banco (estrutura incompatível). **v2→v3 só acrescenta** colunas e tabelas, sem apagar nada: tipo de mercado, piso/teto/unidade, valor apurado, pagamento do Sim, bônus, redefinição de senha e favoritos. Também cria o mercado escalar de exemplo da Selic, uma única vez.

### API
| Método | Rota | Descrição |
|---|---|---|
| POST | `/api/register`, `/api/login`, `/api/logout` | conta |
| GET | `/api/me` | usuário, saldo, garantias, notificações não lidas |
| GET | `/api/events` · `/api/events/:id` | eventos com mercados (e comentários) |
| POST | `/api/events/:id/comments` | comentar |
| GET | `/api/markets/:id` | mercado, livro, histórico, negócios, posição e ordens do usuário |
| GET | `/api/markets/:id/book` | livro de ofertas |
| GET | `/api/markets/:id/quote` | prévia de ordem (`side`, `action`, `type`, `price`, `qty`) |
| POST | `/api/orders` | `{marketId, side: YES/NO, action: BUY/SELL, type: limit/market, price, qty}` |
| GET | `/api/orders?status=open\|filled\|cancelled` | suas ordens |
| DELETE | `/api/orders/:id` | cancelar |
| GET | `/api/portfolio` | carteira completa |
| GET | `/api/leaderboard` | ranking |
| GET/POST | `/api/notifications`, `/api/notifications/read` | notificações |
| GET/POST/DELETE | `/api/keys` | chaves de API |
| GET | `/api/stream` | tempo real (SSE) |
| POST | `/api/admin/events` | (admin) criar evento |
| POST | `/api/admin/markets/:id/close`, `/pause`, `/review`, `/settle` | (admin) ciclo de vida |
| GET | `/api/admin/stats` | (admin) estatísticas |
| POST | `/api/bonus` | pegar o bônus diário |
| POST/DELETE | `/api/watchlist/:eventId` | favoritar / desfavoritar |
| POST | `/api/password/forgot` · `/api/password/reset` | pedir link / criar nova senha com o token |
| GET | `/api/admin/users?q=` | (admin) usuários |
| POST | `/api/admin/users/:id/reset-link` | (admin) gerar link de senha |
| — | `/api/admin/markets/:id/settle` | aceita também `{value}` para mercados escalares |

### Segurança
- Senhas só como hash bcrypt; chaves de API só como hash SHA-256
- Cookie `httpOnly`, `SameSite=Lax` e `Secure` em produção
- Limite de 20 tentativas de login/cadastro a cada 15 minutos por IP
- SQL sempre parametrizado; todo texto exibido é escapado (XSS)
- Operações de negociação serializadas com trava do banco (`pg_advisory_xact_lock`) e transações: sem saldo duplicado nem negativo
- Cabeçalhos `X-Content-Type-Options`, `X-Frame-Options` e `Referrer-Policy`

---

## 5. Variáveis de ambiente (Railway)

| Variável | Para que serve |
|---|---|
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
| `JWT_SECRET` | chave secreta das sessões (aleatória, já configurada) |
| `ADMIN_EMAIL` | e-mail(s) administradores, separados por vírgula |
| `NODE_ENV` | `production` |
| `BOT_ENABLED` | opcional; `false` desliga o robô formador de mercado |
| `RESEND_API_KEY` | opcional; chave do Resend para enviar o e-mail de redefinição de senha |
| `MAIL_FROM` | opcional; remetente do e-mail, ex.: `Palpita <nao-responda@seudominio.com>` (domínio verificado no Resend) |
| `APP_URL` | opcional; endereço público usado nos links (padrão: o próprio endereço do site) |

> Nunca coloque valores secretos neste documento nem no código.

---

## 6. Deploy

- **Projeto Railway:** `palpita` (região sfo), com os serviços `palpita` (app, ligado ao GitHub `main`) e `Postgres`
- **Endereço:** https://palpita-production.up.railway.app
- Todo `git push` na `main` publica uma nova versão.
- **Admin:** cadastre-se no site com o e-mail definido em `ADMIN_EMAIL` (o do dono). O menu **Admin** aparece no topo.
- **Rodar no computador:**
  ```bash
  npm install
  DATABASE_URL=postgresql://usuario:senha@localhost:5432/palpita ADMIN_EMAIL=seu@email.com npm start
  # testes (com o servidor rodando em BOT_ENABLED=false e banco novo):
  BASE=http://localhost:3000 npm test
  ```

---

## 7. Testes realizados

### v2.1 (15/12/2026): 23 testes automáticos, todos passando
Os 18 da v2.0 e mais estes:
- Escalar paga proporcional: Selic 11% → Sim 38¢ / Não 62¢, com saldos conferidos ao centavo
- Escalar limita entre 0¢ e 100¢ e recusa piso ≥ teto
- Bônus diário uma vez por dia, sem contar como lucro
- Favoritos
- Recuperação de senha: link do admin, uso único, login com a nova senha, sem revelar se o e-mail existe

Também testado:
- **Migração do banco no ar** (simulada): conta, saldo e ordens abertas da v2 continuam após atualizar; o exemplo escalar não se duplica ao reiniciar
- **Navegador real:** bônus, busca, favoritos, compra no escalar, gráfico de período e profundidade, criar e liquidar escalar pelo admin, link de senha → nova senha → login, "esqueci a senha", manifest e service worker. Sem erros no console.
- **Erro corrigido:** quem abria o site direto na tela de login era levado para fora do site depois de entrar. Agora volta para a página onde estava.
- **Varredura StackHawk (DAST):** não executada; exige conta StackHawk (`HAWK_API_KEY`), indisponível neste ambiente. Os pontos de segurança novos foram revisados no código.

### v2.0 (15/12/2026): 18 testes automáticos, todos passando
Cadastro e saldo inicial · ordem limitada com garantia travada · ordem a mercado no preço do maker com taxa de taker correta · ordem que cruza com preço melhor e resto no livro · bloqueio de venda acima do que se tem · venda coberta sem garantia · netting pagando 100¢ por par · cancelamento devolvendo a garantia · saldo insuficiente · limite de posição · ordem a mercado sem ofertas · só admin liquida · liquidação paga vencedores e devolve garantias · **soma zero: o total dos saldos é igual ao inicial menos as taxas** · mercado liquidado não aceita ordens · evento exclusivo liquida os outros como Não · pausa bloqueia negociação · chave de API · evento com vários resultados e taxa de maker · comentários e notificações.

Também testado:
- Robô formador de mercado montando o livro e se reposicionando depois de negócios
- Encerramento automático + criação da próxima edição de um mercado recorrente
- Navegador real: cadastro, compra a mercado, venda limitada, cancelamento e notificações, sem erros no console
- Telas no computador e no celular

### v1.0 (15/12/2026)
Testes da versão com formador automático (LMSR). Ver histórico.

---

## 8. Próximos passos

Concluído na v2.1: ~~recuperação de senha~~, ~~bônus diário~~, ~~gráfico de profundidade e por período~~, ~~contratos escalares~~, ~~app instalável (PWA)~~.

**Dependem do dono** (precisam de conta, compra ou decisão dele):
- [ ] **Domínio próprio** (ex.: palpita.com.br): comprar o domínio e depois apontar o DNS para o Railway
- [ ] **E-mail automático de senha:** criar conta no Resend, verificar o domínio e colocar `RESEND_API_KEY` e `MAIL_FROM` no Railway
- [ ] **Varredura de segurança StackHawk:** criar conta e fornecer a chave

**Opcionais (melhorias futuras):**
- [ ] WebSocket com livro completo para robôs de alta frequência (hoje: SSE + API REST)
- [ ] Velas (candles) no gráfico
- [ ] Fazer o robô formador usar mais de um preço de referência (hoje: último negócio)

---

## 9. Histórico de mudanças

| Data | Versão | O que mudou |
|---|---|---|
| 15/12/2026 | 1.0 | Plataforma inicial: login, mercados Sim/Não, preço automático (LMSR), carteira, ranking, admin. Publicada no Railway. |
| 15/12/2026 | 1.0.1 | Documento mestre com endereço, deploy, comparação com a Kalshi e situação legal no Brasil |
| 15/12/2026 | **2.1** | Contratos escalares com pagamento proporcional; bônus diário (sem contar como lucro); recuperação de senha (e-mail opcional via Resend + link gerado pelo admin); busca; favoritos; gráfico por período e de profundidade; Admin → Usuários; app instalável (PWA); correção do redirecionamento após login; migração v2→v3 sem perda de dados. |
| 15/12/2026 | **2.0** | **Lógica da Kalshi completa:** livro de ofertas entre usuários, ordens limitadas e a mercado, colateral total, netting, taxas taker/maker com a fórmula da Kalshi, eventos com vários resultados e faixas, eventos exclusivos, limite de posição, pausa, revisão, encerramento automático, mercados recorrentes, robô formador de mercado, tempo real, notificações, comentários, API com chaves, limite de tentativas de login e página "Como funciona". O banco foi migrado da v1 para a v2: as contas e posições da v1 foram apagadas, já que o site tinha acabado de ser publicado. |

---

## 10. Origem do projeto e decisões

- A ideia surgiu ao ver notícias de agentes de IA "clonando" softwares (ex.: o Excel). Esses clones **recriam o funcionamento** de um programa, sem copiar o código original.
- **Pedido do dono:** clonar a Kalshi com **todas as regras e toda a lógica de negócio**, não só o visual, e que o Claude decidisse e fizesse tudo sem perguntar.
- **Decisões tomadas pelo Claude:**
  1. **Fichas virtuais** em vez de dinheiro, por causa da proibição no Brasil (seção 1)
  2. **Marca própria** (Palpita), sem copiar nome, logo ou visual da Kalshi
  3. **Livro de ofertas real** no lugar do preço automático da v1, porque é o coração da Kalshi
  4. **Robô formador de mercado** para o site não ficar vazio com poucos usuários (a Kalshi usa formadores profissionais)
  5. **Valores em centavos inteiros** para não haver erro de arredondamento
  6. **Trava única de negociação no banco** para garantir consistência total
  7. **Sem etapa de build** no frontend, para facilitar a manutenção
  8. **GitHub** para o código e **Railway** para o site e o banco
- Todo o trabalho (código, testes, GitHub, Railway e este documento) foi feito pelo Claude, com autorização do dono.
