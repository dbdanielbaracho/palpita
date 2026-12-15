# DOCUMENTO MESTRE — Palpita

> Registro oficial do projeto: o que foi feito, como funciona, onde está, e o que vem depois.
> **Atualize este documento a cada mudança importante** (seção "Histórico de mudanças").

---

## 1. Visão geral

| Item | Valor |
|---|---|
| **Nome** | Palpita (nome provisório) |
| **O que é** | Plataforma de mercados de previsão inspirada no funcionamento da Kalshi, com marca e visual próprios |
| **Moeda** | Somente **Fichas virtuais**, sem valor monetário. Não há dinheiro real. |
| **Dono** | dbdanielbaracho |
| **Código** | https://github.com/dbdanielbaracho/palpita (privado) |
| **Hospedagem** | Railway (projeto `palpita`), com deploy automático a cada push na branch `main` |
| **Site no ar** | https://palpita-production.up.railway.app |
| **Início** | 15/12/2026 |

### Aviso legal / regulatório
- Operar mercados de previsão **com dinheiro real** é atividade regulada (nos EUA, a Kalshi é autorizada pela CFTC). No Brasil, isso exigiria análise jurídica e autorização dos órgãos competentes **antes** de qualquer mudança nesse sentido.
- O Palpita **não usa o nome, o logo nem o visual da Kalshi**. É uma marca própria.
- **Situação no Brasil (pesquisada em 15/12/2026):** desde abril de 2026, uma resolução do Conselho Monetário Nacional proíbe mercados de previsão com dinheiro sobre esportes, eleições e outros eventos não econômicos. Só ficaram permitidos contratos ligados a indicadores econômicos e financeiros (índices de preços, juros, câmbio). O governo bloqueou 27 plataformas, entre elas a Kalshi e a Polymarket. **Conclusão:** o Palpita deve continuar só com Fichas virtuais, que não podem ser compradas nem trocadas por dinheiro ou prêmios. Qualquer mudança nisso exige um advogado antes.

---

## 2. Funcionalidades (versão 1.0)

1. **Cadastro e login** com e-mail e senha. Cada usuário novo ganha **1.000 Fichas**.
2. **Página inicial** com mercados em cards, filtráveis por categoria: Esportes, Política, Economia, Entretenimento, Música, Clima. Cada card mostra a chance do "Sim", o volume e a data de encerramento.
3. **Página do mercado**:
   - Gráfico da probabilidade ao longo do tempo
   - Regras de resolução
   - Atividade recente (últimas negociações)
   - Painel para **comprar ou vender** contratos de Sim/Não, com prévia do custo, do preço médio e do ganho possível antes de confirmar
4. **Preço automático (LMSR)**: o preço sobe quando compram "Sim" e cai quando compram "Não". Os preços de Sim e Não sempre somam 100¢.
5. **Carteira**: saldo, valor em posições, patrimônio total, lucro/prejuízo, posições abertas e histórico de operações.
6. **Ranking** dos 50 usuários com maior lucro.
7. **Painel do administrador**: criar mercados, encerrar a negociação e resolver como Sim ou Não. A resolução **paga os vencedores automaticamente**.
8. **Design**: tema claro/escuro, responsivo, com menu inferior no celular. Verde = Sim, vermelho = Não.
9. **10 mercados de exemplo** em português, criados automaticamente quando o banco está vazio.

---

## 3. Como funciona a economia do jogo

- Cada **contrato** paga **1 Ficha (100¢)** se acertar e **0** se errar.
- O **preço** de um contrato (de 1¢ a 99¢) é a probabilidade que o mercado dá para aquele resultado.
- Exemplo: "Sim" a 30¢. Comprar 10 contratos custa cerca de 3 Fichas. Se der Sim, você recebe 10 Fichas.
- Dá para **vender antes do fim** pelo preço do momento, realizando lucro ou limitando o prejuízo.

### Formador de mercado LMSR (arquivo `lmsr.js`)
- Função de custo: `C(qSim, qNão) = b · ln(e^(qSim/b) + e^(qNão/b))`
- Preço do Sim: `p = e^(qSim/b) / (e^(qSim/b) + e^(qNão/b))`
- Custo de comprar `n` contratos = `C(depois) − C(antes)`
- **`b` = liquidez**: quanto maior, menos o preço se move a cada ordem. O padrão é 100, e o admin pode mudar ao criar um mercado.
- A probabilidade inicial de cada mercado é definida pelo admin (entre 3% e 97%).

---

## 4. Arquitetura técnica

| Camada | Tecnologia |
|---|---|
| Servidor | Node.js 20+ com Express 5 |
| Banco de dados | PostgreSQL (serviço Postgres do Railway) |
| Autenticação | Senhas com bcrypt e sessão por cookie JWT httpOnly (30 dias) |
| Frontend | HTML + CSS + JavaScript puro (SPA com rotas `#/`), sem etapa de build |
| Gráficos | Chart.js (servido pelo próprio servidor em `/vendor/chart.js`) |

### Estrutura de arquivos
```
palpita/
├── server.js            # API e servidor web
├── db.js                # conexão, criação das tabelas e mercados de exemplo
├── lmsr.js              # matemática de preços (LMSR)
├── package.json
├── public/
│   ├── index.html       # casca do site
│   ├── styles.css       # visual (claro/escuro, responsivo)
│   └── app.js           # todas as telas
└── DOCUMENTO-MESTRE.md  # este documento
```

### Banco de dados (criado automaticamente ao iniciar)
| Tabela | Conteúdo |
|---|---|
| `users` | nome, e-mail, hash da senha, saldo, se é admin |
| `markets` | pergunta, regras, categoria, encerramento, status (`open`/`closed`/`resolved`), resultado, quantidades LMSR, liquidez, volume |
| `positions` | contratos que cada usuário tem em cada lado de cada mercado, com o custo |
| `trades` | histórico de compras, vendas e pagamentos |
| `price_history` | probabilidade do Sim ao longo do tempo (usada no gráfico) |

### API
| Método | Rota | Descrição |
|---|---|---|
| POST | `/api/register` | criar conta |
| POST | `/api/login` / `/api/logout` | entrar / sair |
| GET | `/api/me` | usuário logado |
| GET | `/api/markets` | lista de mercados |
| GET | `/api/markets/:id` | detalhes, histórico de preço, atividade e posição do usuário |
| GET | `/api/markets/:id/quote` | prévia de custo/valor de uma ordem |
| POST | `/api/markets/:id/trade` | comprar ou vender (`side`: YES/NO, `action`: BUY/SELL, `shares`) |
| GET | `/api/portfolio` | carteira do usuário |
| GET | `/api/leaderboard` | ranking |
| POST | `/api/admin/markets` | (admin) criar mercado |
| POST | `/api/admin/markets/:id/close` | (admin) encerrar negociação |
| POST | `/api/admin/markets/:id/resolve` | (admin) resolver e pagar vencedores |

### Segurança aplicada
- Senhas guardadas apenas como hash bcrypt
- Cookie de sessão `httpOnly`, `SameSite=Lax` e `Secure` em produção
- Todas as consultas SQL são parametrizadas (protege contra SQL injection)
- Todo texto exibido é escapado (protege contra XSS)
- Operações de saldo dentro de transações com bloqueio de linha (`FOR UPDATE`), o que evita saldo negativo ou duplicado
- Cabeçalhos de segurança: `X-Content-Type-Options`, `X-Frame-Options` e `Referrer-Policy`

---

## 5. Variáveis de ambiente

| Variável | Para que serve |
|---|---|
| `DATABASE_URL` | conexão com o Postgres (no Railway: `${{Postgres.DATABASE_URL}}`) |
| `JWT_SECRET` | chave secreta das sessões (gerada aleatoriamente, configurada no Railway) |
| `ADMIN_EMAIL` | e-mail(s) que viram administrador ao se cadastrar/entrar (separados por vírgula) |
| `NODE_ENV` | `production` no Railway |
| `PORT` | definida automaticamente pelo Railway |

> Nunca coloque valores secretos neste documento nem no código.

---

## 6. Deploy (Railway)

- **Projeto Railway:** `palpita`
- **Serviços:** `palpita` (o app, conectado ao GitHub, branch `main`) e `Postgres` (o banco)
- **Deploy automático:** todo `git push` na `main` publica uma nova versão
- **Endereço público:** https://palpita-production.up.railway.app
- **Região:** sfo (EUA, oeste)
- **Primeiro deploy:** 15/12/2026, commit `e02ad32`, status SUCCESS. Banco criado com os 10 mercados de exemplo.
- **Admin configurado:** o e-mail do dono (ver variável `ADMIN_EMAIL` no Railway)

### Como virar administrador
1. Abra o site e clique em **Entrar**, depois em **Criar conta**
2. Cadastre-se com o e-mail definido em `ADMIN_EMAIL`
3. O menu **Admin** aparece no topo

### Rodar no computador (opcional)
```bash
npm install
DATABASE_URL=postgresql://usuario:senha@localhost:5432/palpita ADMIN_EMAIL=seu@email.com npm start
# abre em http://localhost:3000
```

---

## 7. Testes realizados (15/12/2026)

Testado localmente com PostgreSQL 16:
- [x] Criação automática das tabelas e dos 10 mercados de exemplo
- [x] Cadastro, login e criação automática do admin pelo `ADMIN_EMAIL`
- [x] Prévia de custo (quote) igual ao custo cobrado na compra
- [x] Compra de Sim e de Não com o preço movendo corretamente
- [x] Venda parcial de contratos
- [x] Bloqueio de venda acima do que o usuário possui
- [x] Bloqueio de compra sem saldo suficiente
- [x] Bloqueio de rotas de admin para usuário comum
- [x] Resolução paga os vencedores e zera as posições
- [x] Bloqueio de negociar em mercado resolvido e de resolver duas vezes
- [x] Ranking e carteira com lucro/prejuízo corretos
- [x] Telas conferidas no computador e no celular

**Bugs encontrados e corrigidos nos testes:**
1. Erro de tipo no SQL ao pagar vencedores na resolução
2. Posições já pagas eram contadas duas vezes no patrimônio. Agora são zeradas ao resolver.
3. Rota coringa incompatível com o Express 5 (`*` virou `/{*splat}`)

---

## 8. Comparação com as regras de negócio da Kalshi (para a Fase 2)

O pedido do dono é que **todas as regras e toda a lógica de negócio** fiquem iguais às da Kalshi, não só o site. Situação atual:

| Regra da Kalshi | Kalshi | Palpita v1.0 | Fase 2 |
|---|---|---|---|
| Contrato binário que paga 1 (100¢) se acertar | Sim | ✅ Igual | — |
| Preço de 1¢ a 99¢ = probabilidade | Sim | ✅ Igual | — |
| Sim + Não somam 100¢ | Sim | ✅ Igual | — |
| Vender antes do fim | Sim | ✅ Igual | — |
| **Livro de ofertas entre usuários** (CLOB) | Sim: quem compra negocia com quem vende | ❌ Usa formador automático (LMSR) | Motor de casamento de ordens |
| **Ordens limitadas** (escolher o preço e esperar) | Sim | ❌ Só ordem a mercado | Ordens limitadas, cancelamento, ordens em espera |
| **Taxa de negociação** | Taker: 7% × contratos × P × (1−P), arredondada para cima. Maker: 1,75%, cobrada só quando a ordem executa | ❌ Sem taxa | Mesma fórmula, cobrada em Fichas |
| **Eventos com vários resultados** (ex.: "Quem será campeão?") | Sim: um evento agrupa vários mercados | ❌ Só Sim/Não isolado | Eventos e mercados agrupados |
| **Contratos escalares/faixas** (ex.: "Dólar entre R$5,40 e R$5,60") | Sim | ❌ | Mercados por faixa |
| **Limite de posição por usuário** | Sim, definido em cada contrato | ❌ | Limite configurável por mercado |
| **Colateral total** (o custo máximo é travado na compra) | Sim | ✅ Na prática (paga à vista) | — |
| **Fonte oficial de resolução** e revisão do resultado | Sim | Parcial (texto de regras) | Campo de fonte e status "em revisão" |
| **Encerramento automático** no horário | Sim | Parcial | Tarefa agendada |
| **Proibição de manipulação**, cancelamento de negócios errados | Sim | ❌ | Ferramentas no admin |
| Dinheiro real, depósitos/saques, verificação de identidade (KYC), câmara de compensação regulada pela CFTC | Sim | 🚫 **Não será copiado**: exige autorização legal | Continua com Fichas virtuais |

## 9. Próximos passos sugeridos

- [ ] Comentários em cada mercado
- [ ] Notificação quando um mercado for resolvido
- [ ] Encerramento automático no horário (hoje bloqueia novas ordens, mas o status só muda para "encerrado" na exibição)
- [ ] Livro de ofertas (order book) entre usuários, além do LMSR
- [ ] Bônus diário de Fichas para usuários ativos
- [ ] Recuperação de senha por e-mail
- [ ] Domínio próprio (ex.: palpita.com.br)
- [ ] Limite de tentativas de login (proteção contra força bruta)

---

## 10. Histórico de mudanças

| Data | Versão | O que mudou |
|---|---|---|
| 15/12/2026 | 1.0 | Criação do projeto: plataforma completa (login, mercados, LMSR, carteira, ranking, admin), testes locais, repositório no GitHub e deploy no Railway |

---

## 11. Origem do projeto (contexto)

- A ideia surgiu ao ver notícias de agentes de IA "clonando" softwares (ex.: o Excel). Esses clones **recriam o funcionamento** de um programa, sem copiar o código original.
- Decisões tomadas:
  - Usar **moeda virtual** para evitar regulação de apostas com dinheiro real
  - Usar **marca própria**, sem copiar nome/logo/visual da Kalshi
  - **GitHub** para guardar o código e **Railway** para hospedar o site e o banco
- Todo o trabalho (código, testes, GitHub e Railway) foi feito pelo Claude, com autorização do dono.
