# DOCUMENTO MESTRE — Palpita

> Registro oficial do projeto: o que foi feito, como funciona, onde está e o que vem depois.
> **Atualize este documento a cada mudança importante** (seção "Histórico de mudanças").

---

## 1. Visão geral

| Item | Valor |
|---|---|
| **Nome** | Palpita (nome provisório) |
| **O que é** | Plataforma de mercados de previsão que reproduz a **lógica de negócio da Kalshi** (livro de ofertas, ordens, taxas, eventos, liquidação), com marca e visual próprios |
| **Versão atual** | **4.2** — frações de contrato e preços com décimos de centavo, como a Kalshi (grade de preço por mercado); antes disso (4.1): site fechado para convidados (só quem foi convidado cria conta, tudo pede login, fora das buscas); antes disso (4.0): taxas por série com multiplicador, ajuste por evento e mudanças agendadas (como a Kalshi), parâmetros editáveis no painel, login com Google e código por e-mail; antes disso (3.7): regras de negócio completas da Kalshi (livro de ofertas, todos os tipos de ordem, taxas com arredondamento por ordem, limite por perda máxima, ciclo de vida do mercado, escalares, combos e rendimento), mais bônus diário, recuperação de senha, favoritos, busca e app instalável |
| **Moeda** | Somente **Fichas virtuais**: não podem ser compradas nem trocadas por dinheiro ou prêmios |
| **Dono** | dbdanielbaracho |
| **Código** | https://github.com/dbdanielbaracho/palpita (**público** hoje; tornar privado é decisão do dono, nas configurações do repositório no GitHub) |
| **Hospedagem** | Railway (projeto `palpita`), com deploy automático a cada push na branch `main` |
| **Site no ar** | **https://palpita.predibeacon.com** (domínio próprio). Endereço antigo, que continua funcionando: https://palpita-production.up.railway.app |
| **Acesso** | **Fechado (desde a v4.1):** tudo pede login, só convidados criam conta e o site fica fora das buscas. Decisão do dono em 15/12/2026: "Não é para liberar para o público"; entram os e-mails já cadastrados |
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
- O preço vai de **1¢ a 99¢** e representa a probabilidade. Mercados com grade de décimo de centavo aceitam de **0,1¢ a 99,9¢** (seção 2.1.1).
- Saldos, garantias e taxas são guardados em **centavos de Ficha** (números inteiros). Quantidades têm até 2 casas decimais e preços até 1 casa decimal.

### 2.1.1 Frações de contrato e grade de preço (v4.2, como a Kalshi)
- **Frações:** como na Kalshi (`count_fp`), dá para negociar de 0,01 em 0,01 contrato. O admin pode desligar as frações num mercado; aí só contratos inteiros.
- **Arredondamento (regra da Kalshi para varejo):** o custo exato de cada execução é calculado em milésimos de centavo. Quem paga, paga o centavo de cima; a sobra fica guardada na própria ordem e, quando soma 1 centavo inteiro, volta para o saldo. Quem recebe, recebe o centavo de baixo. Exemplo: 0,5 contrato a 67¢ custa 33,5¢; a primeira metade cobra 34¢ e guarda 0,5¢; a segunda metade cobra 34¢ e devolve 1¢; no fim, 1 contrato custou exatamente 67¢.
- **Grade de preço (`price_level_structure` da Kalshi):** cada mercado tem uma grade, escolhida pelo admin ao criar o evento ou depois, no botão "Grade". Faixas: 0 a 10¢, 10 a 90¢ e 90 a 100¢.

| Grade | Passo nas pontas | Passo no meio |
|---|---|---|
| `linear_cent` (padrão) | 1¢ | 1¢ |
| `deci_cent` | 0,1¢ | 0,1¢ |
| `tapered_deci_cent` | 0,1¢ | 1¢ |
| `center_whole_edge_half_cent` | 0,5¢ | 1¢ |
| `center_whole_edge_quint_cent` | 0,2¢ | 1¢ |
| `center_half_edge_half_cent` | 0,5¢ | 0,5¢ |
| `center_half_edge_quint_cent` | 0,2¢ | 0,5¢ |
| `center_half_edge_deci_cent` | 0,1¢ | 0,5¢ |
| `center_quint_edge_quint_cent` | 0,2¢ | 0,2¢ |
| `center_quint_edge_deci_cent` | 0,1¢ | 0,2¢ |

- **Mudar a grade** cancela as ordens abertas que ficaram fora dela (motivo `tick_size_change`, como na Kalshi), devolve a garantia e avisa o dono da ordem.
- As grades de centésimo de centavo da Kalshi (0,01¢) não foram incluídas.
- Combos e pedidos de cotação de combo continuam com contratos inteiros e preço em centavos inteiros.

### 2.2 Livro de ofertas (CLOB)
- Só existem **ordens de compra de Sim** e **ordens de compra de Não**.
- **Vender Sim a p¢ = comprar Não a (100 − p)¢.** Na tela, o usuário vê "Vender"; internamente vira a compra do lado oposto, como na Kalshi.
- Uma compra de Sim a **p** casa com uma compra de Não a **q** quando **p + q ≥ 100**.
- **Prioridade preço-tempo:** melhor preço primeiro; no mesmo preço, a ordem mais antiga.
- **Preço do negócio:** o da ordem que já estava no livro (**maker**). Quem chega (**taker**) pode pagar menos que o seu limite.
- **Auto-negociação bloqueada:** uma ordem nunca casa com outra do mesmo usuário.
- Na tela, o livro mostra **"Compras de Sim"** (ordens de Sim) e **"Vendas de Sim"** (ordens de Não convertidas: 100 − preço).

### 2.3 Tipos e opções de ordem (mesmos campos da API da Kalshi)
| Opção | Kalshi (API) | Como funciona no Palpita |
|---|---|---|
| **Limitada** | `type: limit` | O usuário define o preço máximo (compra) ou mínimo (venda). |
| **A mercado** | `type: market` | Executa na hora contra as melhores ofertas e cancela o resto ("imediata ou cancela"). Sem nenhuma oferta, é recusada. |
| **Até cancelar** | `time_in_force: good_till_canceled` | Padrão da limitada: o que não executar fica no livro. |
| **Imediata ou cancela** | `immediate_or_cancel` | Executa o possível na hora e cancela o resto; nunca fica no livro. |
| **Tudo ou nada** | `fill_or_kill` | Executa a ordem inteira na hora ou nada. É simulada antes: se não der, nada muda. |
| **Vencimento** | `expiration_ts` | Só em "até cancelar": a ordem vence sozinha na hora marcada e a garantia volta. Não combina com "imediata ou cancela". |
| **Só maker** | `post_only` | Recusada se fosse executar na hora; só entra no livro. |
| **Só reduzir** | `reduce_only` | Só diminui uma posição existente; exige "imediata ou cancela" (ou a mercado). |
| **Custo máximo** | `buy_max_cost` | Gasto máximo em centavos, incluindo taxa; a ordem vira "tudo ou nada". |
| **Id do cliente** | `client_order_id` | Identificador do usuário; não pode repetir (evita ordem duplicada). |
| **Autonegociação** | `self_trade_prevention_type` | Uma ordem nunca executa contra outra do mesmo usuário. `taker_at_cross` (padrão) cancela a ordem nova; `maker` cancela a antiga do livro e continua. |
| **Cancelar ao pausar** | `cancel_order_on_pause` | Se o mercado for pausado, só estas ordens são canceladas; as demais esperam a volta. |
| **Alterar / diminuir** | amend / decrease | Diminuir a quantidade no mesmo preço **mantém a prioridade** na fila. Mudar o preço ou aumentar cria uma ordem nova, que vai para o fim da fila. |

Toda ordem cancelada guarda o motivo: por você, venceu, autonegociação, resto de "imediata", mercado pausado, mercado encerrado, alterada, saldo insuficiente, administração ou renovação do formador de mercado.

### 2.4 Colateral (garantia total)
- Ordem limitada de compra: **preço × contratos** fica travado do saldo até executar ou ser cancelada.
- Se o mercado cobra **taxa de maker**, a ordem que fica no livro trava também a **taxa máxima** que ela pode pagar (fórmula da seção 2.6 sobre a quantidade da ordem). Assim, uma ordem no livro nunca é cancelada por falta de saldo na hora de executar. O que não for usado volta ao executar ou cancelar. *Decisão do Palpita: a documentação da Kalshi não diz como ela reserva a taxa de maker.*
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
- **Arredondamento por ordem (como na Kalshi):** cada ordem acumula a taxa exata de todas as suas execuções, como taker e como maker, e paga o arredondamento para cima **do total**. Ex.: uma ordem maker com taxa de 1,75%, executada 10 vezes de 1 contrato a 50¢, paga 5¢ no total (10 × 0,4375¢ = 4,375¢), e não 10¢.
- **Taker** (executa na hora contra o livro): **7%** (padrão).
- **Maker** (ordem que estava no livro): **0%** (padrão). Configurável por mercado, por exemplo 1,75% como em algumas séries da Kalshi.
- Sem taxa para ordens que não executam e para cancelamentos.
- Exemplo: 100 contratos a 50¢ como taker = 0,07 × 100 × 0,5 × 0,5 = **1,75 Ficha**.

### 2.6.1 Taxas por série, ajuste por evento e mudanças agendadas (v4.0, como a Kalshi)
Na Kalshi a taxa não é fixa: cada **série** tem `fee_type` e `fee_multiplier`, o evento pode ter um ajuste próprio e as mudanças são publicadas com data marcada (`GET /series/fee_changes`, `GET /events/fee_changes`). O Palpita faz igual:

| Conceito | Kalshi | Palpita |
|---|---|---|
| Série | `fee_type` + `fee_multiplier` (M) | Tabela `series` (código, nome, categoria, tipo, M de 0 a 3) |
| Tipos | `quadratic`, `quadratic_with_maker_fees`, (`quadratic_with_combo_maker_fees`, `flat`) | `quadratic` (só taker paga) e `quadratic_with_maker_fees` (taker e maker pagam). Os dois últimos da Kalshi **não** foram feitos |
| Fórmula | taker 0,07 × M; maker 0,0175 × M | Igual |
| Ajuste no evento | `fee_type_override` / `fee_multiplier_override`; nulo = usa o da série | Igual (`events.fee_type_override`, `events.fee_multiplier_override`) |
| Mudança agendada | `scheduled_ts` | Tabela `fee_changes`: o agendador aplica sozinho na data; pode ser cancelada antes; aplicadas e canceladas ficam no histórico |
| Evento sem série | — | Mantém a taxa digitada na criação (todos os eventos anteriores à v4.0) |

- **Quem manda:** ajuste do evento → série → (sem série) taxa própria do mercado. A taxa efetiva fica gravada em cada mercado (`taker_fee_rate`, `maker_fee_rate`) e é recalculada quando muda a série, o ajuste, a série do evento, ou quando nasce um novo resultado ou a próxima edição de um mercado recorrente (que herda série e ajuste).
- **Ordens paradas no livro quando a taxa de maker sobe:** a garantia da taxa é completada com o saldo da pessoa; sem saldo, a ordem é cancelada (motivo "taxa de maker subiu"), a garantia volta e a pessoa recebe aviso. Se a taxa cai, a sobra volta ao executar ou cancelar. *Decisão do Palpita: a Kalshi não documenta este caso.*
- **Onde ver:** a página do mercado mostra a taxa, a origem (série ou ajuste), o multiplicador e as mudanças agendadas. API pública: `GET /api/series`, `GET /api/series/:ticker`, `GET /api/series/fee_changes?series_ticker=&show_historical=true`, `GET /api/events/fee_changes`.
- **Painel → Séries e taxas:** criar série, mudar taxa (agora ou com data), colocar evento numa série, cancelar mudança agendada, histórico com quem fez.

### 2.6.3 Modo intermediário: a Palpita não perde (v4.4, decisão do dono)
A Palpita deve **só intermediar e ganhar as taxas**, sem nunca ficar do outro lado de ninguém. Por padrão:

| Parâmetro (Painel → Parâmetros) | Padrão | O que faz |
|---|---|---|
| Robô formador de mercado ligado (`bot_enabled`) | **Desligado** | Ligado: o robô deixa ofertas com Fichas da plataforma e pode perder. Também exige `BOT_ENABLED` diferente de `false` no Railway |
| Formador automático de combos ligado (`combo_bot_enabled`) | **Desligado** | Desligado: combos só com cotação de pessoas ("Pedir cotação"); combos já fechados com a plataforma ficam até o resultado e não podem ser vendidos de volta |
| Perda máxima do robô e do formador de combos (`bot_loss_cap_pct`) | **0% da receita** | Trava automática: se o resultado do robô passar de −(% × receita de taxas), os dois são desligados sozinhos, as ofertas do robô são canceladas (motivo "robô desligado") e os admins recebem aviso. O desligamento fica no histórico como "Sistema (proteção automática)" |
| Rendimento das Fichas (APY) ligado (`interest_enabled`) | **Desligado** | Ver 2.9.3 |

- **Por que a Palpita não perde no livro:** toda ordem trava garantia total; quem acerta recebe o dinheiro de quem errou, nunca da plataforma. A Palpita fica só com as taxas.
- **Resultado da Palpita** (topo de Painel → Parâmetros, e `GET /api/admin/revenue`): receita de taxas pagas por pessoas (negócios + combos; mercados anulados não contam porque as taxas voltam), resultado do robô desde a primeira vez que foi ligado (`meta.bot_baseline`), rendimento pago e resultado líquido, além das taxas por dia nos últimos 30 dias. Uma faixa verde confirma o "modo intermediário" quando nada que pode perder está ligado.
- **Ao desligar o robô:** as ofertas dele saem do livro na hora; posições que ele já tinha continuam até o resultado (não há como desfazê-las sem outra pessoa do outro lado).
- **Bônus diário e Fichas iniciais** são promoção em Fichas virtuais e ficam fora do resultado (o painel mostra o total distribuído). Para zerar, basta pôr 0 nos parâmetros.
- **Sem o robô, mercados novos podem começar sem ofertas** até alguém deixar ordens no livro. Formas de atrair liquidez sem a plataforma perder (formadores designados com desconto de taxa, prêmio pago só com a receita) ficaram para depois.

### 2.6.2 Parâmetros da plataforma (v4.0)
Valores que antes estavam fixos no código agora ficam na tabela `settings` e mudam no **Painel → Parâmetros**, com histórico (`settings_changes`: valor antigo, novo, quem e quando). Valem na hora, sem novo deploy:

| Parâmetro | Padrão |
|---|---|
| Fichas ao criar a conta | 1.000 |
| Bônus diário | 50 Fichas |
| Rendimento das Fichas (APY) ligado | **Desligado** (v4.3) |
| Rendimento ao ano (APY) | 3,5% (ou `INTEREST_APY`, se existir) |
| Saldo médio mínimo para render | 250 Fichas |
| Margem do formador nos combos | 5% |
| Perda máxima por pessoa em combos iguais | 25.000 Fichas |
| Validade da cotação do formador (combos) | 15 s |
| Prazo padrão de contestação | 3.600 s (ou `SETTLEMENT_TIMER_SECONDS`) |
| Limite de perda padrão por mercado (novos mercados) | 25.000 Fichas |

- Cada conta guarda as **Fichas iniciais que recebeu** (`users.start_balance`); o lucro na carteira e no ranking é calculado contra esse valor, então mudar o parâmetro não distorce quem já tinha conta.
- Os textos do site ("ganhe X Fichas", "Como funciona") leem esses valores em `GET /api/config`.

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

### 2.7.2 Piso de liquidação e faixas sob demanda (v3.6, como na Kalshi)
- **Piso de liquidação (`settlement_floor`)**, em mercados escalares: quando já se sabe que o valor final não fica abaixo de certo ponto, o admin sobe o piso. Quem tem Sim recebe na hora a diferença × seus contratos. Daí em diante o Sim custa preço − piso e recebe valor final − piso; o Não continua pagando o preço e recebendo 100 − valor final. Preço do Sim tem que ser maior que o piso e o do Não menor que 100 − piso. Ao subir, ordens de Sim no piso ou abaixo e de Não em 100 − piso ou acima são canceladas (motivo "piso de liquidação subiu"); as outras ordens de Sim devolvem a garantia que sobrou. O piso só sobe (a Kalshi raramente baixa; o Palpita não baixa). Tudo continua somando zero entre compradores e vendedores.
- **Resultado ou faixa sob demanda:** o admin adiciona um novo resultado ou faixa a um evento de vários resultados que ainda está aberto (por exemplo, "Acima de 20" quando o valor passa das faixas existentes), com as mesmas taxas, limite e encerramento dos outros.

### 2.8 Limites, ciclo de vida e resolução
- **Limite de posição = perda máxima** (definição do livro de regras da Kalshi): padrão de **25.000 Fichas** por pessoa e por mercado, configurável. Conta o custo das posições + as garantias de ordens abertas + a nova ordem. Na ordem a mercado, conta o custo real de cada execução no preço do maker (não 99¢ por contrato), e a parte coberta por posição não conta.
- **Estados do mercado** (ciclo de vida da Kalshi): `aberto` → `encerrado` → `determinado` → (`contestado` → `corrigido`) → `liquidado`; ou `anulado`. **Só se determina depois de encerrar**: o admin encerra (ou o horário encerra) e só então define o resultado.
- **Determinado, contestação e correção (v3.5, como na Kalshi):** ao definir o resultado, o mercado fica `determinado` e começa o **prazo de liquidação** (padrão 60 minutos, escolhido pelo admin; 0 paga na hora). Durante o prazo, quem tem posição pode **contestar** com um motivo; o mercado fica `contestado` e o pagamento espera. O admin então **corrige** o resultado (fica `corrigido` e o prazo recomeça; as contestações contam como aceitas) ou **rejeita** a contestação (volta a `determinado` e o prazo recomeça). Ao fim do prazo sem contestação aberta, o agendador liquida e paga. O admin também pode pagar antes do fim do prazo. Em evento exclusivo, corrigir um resultado para Sim corrige para Não o que estava como Sim.
- **Pausado:** negociação suspensa; só as ordens marcadas "cancelar ao pausar" são canceladas, as outras esperam (como na Kalshi).
- **Mercado anulado (v3.4):** como a regra 2.8 da Kalshi permite devolver o que foi pago para entrar nos negócios, o admin pode anular um mercado (por exemplo, quando o evento é cancelado ou a fonte deixa de existir). Todas as ordens são canceladas (motivo "mercado anulado"); cada pessoa recebe de volta o custo das posições abertas mais as taxas pagas neste mercado; o lucro ou prejuízo de posições já fechadas antes da anulação continua. Combos com uma perna anulada são desfeitos e cada lado recebe o que colocou (decisão do Palpita: a Kalshi não documenta esse caso). As taxas devolvidas são Fichas criadas pela plataforma.
- **Grupos de ordens (v3.3):** cada ordem pode entrar num grupo (`order_group_id`). O grupo tem um limite de contratos executados nos últimos 15 segundos (de 1 a 1.000.000). Se passar, o grupo dispara: todas as ordens abertas dele são canceladas (motivo "limite do grupo de ordens") e novas ordens no grupo são recusadas até o dono reiniciar. Baixar o limite para menos do que já executou na janela também dispara. É igual à Kalshi.
- **Pausa geral (v3.2):** o admin pode pausar a negociação de toda a plataforma de uma vez, com horário previsto de volta. Vale a mesma regra: só as ordens marcadas "cancelar ao pausar" são canceladas; ninguém coloca nem altera ordens, mas cancelar continua permitido. O status fica em `/api/exchange/status`, com os mesmos campos da Kalshi.
- **Em revisão:** resultado sendo verificado; **novas ordens e alterações ficam bloqueadas** até sair da revisão.
- **Evento exclusivo:** só um resultado pode ser liquidado como Sim; um segundo Sim é recusado.
- **Ordens com vencimento** são canceladas pelo agendador a cada 30 s e também na hora de casar.
- **Encerramento automático** no horário: um agendador roda a cada 30 s, fecha o mercado, cancela as ordens abertas e devolve as garantias.
- **Regras de resolução** e **fonte oficial** em cada mercado.
- **Liquidação:** paga 100¢ por contrato vencedor, zera as posições, registra o resultado e notifica os usuários.
- **Mercados recorrentes** (diários ou semanais): ao encerrar, a próxima edição é criada automaticamente.

### 2.9 Formador de mercado (liquidez)
- Um usuário robô ("Formador de Mercado") mantém **3 níveis de ofertas de cada lado** (1¢, 3¢ e 6¢ de distância do preço justo; 60, 120 e 250 contratos).
- O **preço justo** parte da **média dos negócios da última hora, ponderada pelo volume** (ou da chance inicial do mercado, se não houver negócios).
- **Proteção contra manipulação:** a cada renovação, o preço justo anda no máximo **1¢** quando houve menos de 100 contratos negociados na última hora, e no máximo **3¢** com volume normal. Assim, duas contas que negociam entre si a um preço extremo não arrastam as ofertas do robô.
- **Limite de estoque:** o robô para de comprar um lado quando já tem **2.000 contratos** dele naquele mercado (variável `BOT_MAX_POSITION`).
- Não oferta em mercado pausado, em revisão ou encerrado.
- As ofertas são renovadas 3 segundos depois de cada negócio e a cada 90 segundos; as antigas são canceladas com o motivo "renovação do formador".
- O robô não aparece no ranking e não faz login.
- *Decisão do Palpita: a Kalshi usa formadores de mercado profissionais e não publica como eles calculam o preço.*
- Para desligar: variável `BOT_ENABLED=false` no Railway.

### 2.9.4 Formadores designados, prêmio por ordens no livro e indicação (v4.5, como a Kalshi, sem a Palpita perder)
A Kalshi atrai liquidez sem usar dinheiro próprio: formadores com contrato (desconto na taxa em troca de obrigações), o Liquidity Incentive Program (prêmio para ordens paradas no livro) e indicação. O Palpita faz o mesmo, **tudo desligado por padrão** e **pago só com parte da receita de taxas**:

- **Formadores designados** (Painel → Formadores e prêmios): o admin escolhe a pessoa pelo e-mail e define o desconto na taxa (padrão 50%), o spread máximo entre compra e venda (padrão 6¢) e a quantidade mínima de cada lado (padrão 10). O desconto vale na hora, como taker e como maker. A cada rodada do agendador o livro é conferido e o painel mostra a **presença nos últimos 7 dias** (parte das conferências em que cumpriu em pelo menos um mercado) e em quantos mercados, em média. Formador designado não recebe o prêmio por ordens no livro. O desconto só diminui o que a Palpita recebe, nunca a faz pagar.
- **Prêmio por ordens no livro** (parâmetro `lip_enabled`): a cada rodada, cada ordem parada em mercado aberto com ofertas dos dois lados ganha pontos = contratos × proximidade (1 no melhor preço do seu lado, caindo até 0 na distância máxima `lip_max_distance`, padrão 5¢). O robô e os formadores designados ficam de fora. No dia seguinte (fuso de São Paulo), o prêmio do dia = **`lip_share_pct` (padrão 20%) das taxas daquele dia**, dividido pelos pontos.
- **Indicação** (parâmetro `referral_enabled`): cada pessoa tem `referral_invites` convites (padrão 5) em Carteira → Prêmios e convites. No site fechado, o e-mail convidado passa a poder criar conta (por e-mail ou Google). Quem convidou recebe **`referral_share_pct` (padrão 10%) das taxas pagas pelo convidado** nos primeiros `referral_days` dias (padrão 90).
- **Teto:** o total de prêmios já pagos (liquidez + indicação, desde o começo) nunca passa de **`incentive_cap_pct` (padrão 30%) da receita total de taxas**. Se a indicação passaria do teto, ela é reduzida na proporção. Taxas de mercados anulados e do robô não contam como receita. O "Resultado da Palpita" desconta os prêmios pagos.
- Ao ligar pela primeira vez, a contagem começa no dia: dias anteriores não são pagos. Cada dia é pago uma única vez.
- *Diferença da Kalshi: lá o prêmio é um valor fixo em dólares por mercado; aqui é uma parte das taxas, para nunca sair do bolso da Palpita.*

### 2.9.5 API no formato da Kalshi e WebSocket (v4.5)
Robôs escritos para a Kalshi funcionam no Palpita trocando só o endereço base para `https://palpita.predibeacon.com/trade-api/v2`.
- **Chaves:** em Carteira → Chaves no formato da Kalshi, a pessoa gera uma chave RSA (2048) ou Ed25519. A chave privada aparece **uma única vez** e o Palpita guarda só a pública. Cada requisição leva `KALSHI-ACCESS-KEY`, `KALSHI-ACCESS-TIMESTAMP` (ms, até 5 minutos de diferença) e `KALSHI-ACCESS-SIGNATURE` = base64 da assinatura de `timestamp + MÉTODO + caminho sem query`, com RSA-PSS/SHA-256 (salt do tamanho do digest) ou Ed25519, igual à Kalshi. A chave simples do Palpita (`Bearer`) e o login do site também valem.
- **Códigos:** mercado `PAL-M<número>`, evento `PAL-E<número>`, série = código da série. "Dólares" = Fichas; preços em texto com 4 casas (`"0.5600"`), quantidades com 2 (`"10.00"`).
- **Rotas:** `exchange/status`, `markets`, `markets/{ticker}`, `markets/{ticker}/orderbook` (`orderbook_fp.yes_dollars/no_dollars`), `markets/trades`, `events`, `events/{ticker}`, `series/{ticker}`, `portfolio/balance`, `portfolio/positions`, `portfolio/orders`, `portfolio/orders/{id}`, `portfolio/fills`, `POST portfolio/events/orders` (formato atual: `side` bid = comprar Sim, ask = vender Sim = comprar Não a 1 − preço; `time_in_force`, `post_only`, `reduce_only`, `self_trade_prevention_type`, `client_order_id`, `expiration_time`, `order_group_id`), `POST portfolio/orders` (formato antigo: yes/no, buy/sell) e `DELETE` das duas. Erros no formato `{code, message}`.
- **WebSocket** `wss://palpita.predibeacon.com/trade-api/ws/v2`: comandos `subscribe`/`unsubscribe`; canais `orderbook_delta` (foto `orderbook_snapshot` + `orderbook_delta` com `seq`), `ticker`, `trade` e `fill` (este só com chave). No site fechado, a conexão exige a assinatura.
- *Diferenças: não há os canais de posições do mercado, RFQ e notícias da Kalshi; a paginação devolve até 1.000 itens sem cursor.*

### 2.9.1 Bônus diário
- **50 Fichas por dia** por usuário (dia contado no horário de Brasília), no botão 🎁 do topo.
- O bônus **não conta como lucro**: carteira e ranking descontam o total de bônus recebido.

### 2.9.2 Combos (como os "Combos" da Kalshi)
- Junta de **2 a 10 pernas** (Sim ou Não) de **eventos diferentes** num contrato só. Mercados escalares não entram.
- Paga **100¢ por contrato se todas as pernas acertarem** e 0 se qualquer uma errar.
- **Pedido de cotação (RFQ) aberto a todos (v3.7, como na Kalshi):** quem monta o combo pede cotação e **qualquer participante pode cotar**, além do formador automático, que cota na hora (chance de todas acertarem + 5% de margem + 1¢).
  - Cada cotação traz `yes_bid` (quanto o formador paga pelo Sim do combo) e `no_bid` (quanto paga pelo Não), sempre para a **quantidade toda**. Um dos dois pode ser 0 (não cota aquele lado), os dois não; a soma não pode passar de 100¢. Preço de 1 em 1¢.
  - Uma nova cotação do mesmo formador **substitui** a anterior. Cada formador só vê a própria cotação; quem pediu vê todas, da melhor para a pior, sem saber quem cotou (só "Formador automático" ou "Formador 1, 2…").
  - Quem pediu **aceita um lado** de uma cotação: ficar com o Sim custa 100 − `no_bid`; ficar com o Não custa 100 − `yes_bid`. O formador fica com o lado oposto e paga o próprio lance. Quem pediu paga a taxa de taker; o formador não paga taxa.
  - Um pedido aberto por combo por pessoa (repetido dá erro 409, como na Kalshi); até 5 pedidos abertos ao mesmo tempo; o pedido vale 5 minutos ou até ser aceito ou cancelado. *Decisões do Palpita: a Kalshi não publica a validade nem o número máximo de pedidos.*
  - **Confirmação:** na Kalshi, depois do aceite o formador tem 3 s para confirmar (combos) e a execução sai 1 s depois. *Adaptado no Palpita:* as cotações são **firmes**, ou seja, quem cota já se compromete ao enviar e o negócio fecha no aceite. Motivo: ninguém confirma em 3 s pela tela, e quem cota pode retirar ou trocar a cotação a qualquer momento antes do aceite.
  - O formador precisa ter saldo para o lance no aceite; se não tiver, quem pediu recebe o aviso e escolhe outra cotação. O limite de perda de combos vale também para o formador (pessoa).
- **Cotação rápida (API antiga):** `/api/combos/quote` continua funcionando: o formador automático cota o Sim, válido por **15 segundos** e de uso único.
- **Taxa:** a mesma fórmula de taker sobre o preço do combo.
- **Garantia:** quem compra paga preço × contratos; o formador trava (100 − preço) × contratos. As duas partes juntas garantem os 100¢.
- **Vender antes do fim:** em combos fechados com o formador automático, ele cota a recompra (chance atual − 5% − 1¢), válida por 15 s. Combos fechados com outra pessoa ficam até o resultado.
- **Os dois lados na carteira:** a carteira mostra os combos em que a pessoa ficou com o Sim e os em que ficou com o Não, com o valor atual de cada lado. Ranking e rendimento contam os dois lados.
- **Liquidação automática:** quando uma perna é liquidada, os combos que a contêm são verificados. Uma perna errada = combo perdido na hora; todas certas = pagamento na hora.
- **Limite de perda:** cada pessoa pode ter no máximo **25.000 Fichas** de custo em combos abertos com as mesmas pernas. *Decisão do Palpita: a Kalshi não publica o limite de combos.*
- **Perna anulada:** o combo é desfeito e cada lado recebe de volta o que pagou; a taxa volta para quem a pagou. *Decisão do Palpita: a Kalshi não documenta esse caso.*

### 2.9.3 Rendimento (APY), como na Kalshi — opcional, desligado por padrão (v4.3)
- **Decisão do dono (v4.3): o rendimento vem DESLIGADO.** O administrador liga ou desliga em **Painel → Parâmetros → "Rendimento das Fichas (APY) ligado"** (parâmetro `interest_enabled`).
  - **Desligado:** nada acumula, nada é pago, e o rendimento some da carteira e do "Como funciona" (quem já recebeu algo continua vendo "Rendimento recebido"). O valor diário da carteira continua registrado, sem rendimento. Se estiver desligado no último dia do mês, o acumulado do mês é zerado sem pagar.
  - **Ligado:** funciona como abaixo.
- **3,5% ao ano** (variável `INTEREST_APY`), sobre **saldo + garantias de ordens + posições + combos**, avaliados pelo último preço.
- Calculado **todo dia** (fechamento do dia, horário de Brasília) e **pago no último dia do mês**.
- Recebe quem teve **valor médio no mês de pelo menos 250 Fichas** (a Kalshi exige US$ 250); abaixo disso, o acumulado do mês é perdido.
- Não acumula duas vezes o mesmo dia. Se o servidor ficar desligado, recupera até 40 dias.
- O rendimento **não conta como lucro** no ranking nem na carteira (como o bônus).

### 2.10 Comparação final com a Kalshi

**Igual à Kalshi:** contrato de 100¢; preço de 1¢ a 99¢; livro de ofertas com prioridade preço-tempo; compras de Sim × compras de Não; preço do maker; netting; garantia total; todos os tipos e opções de ordem da seção 2.3; proteção contra autonegociação; alterar e diminuir ordem; taxa taker 7% e maker configurável (ex.: 1,75%) com arredondamento por ordem; limite de posição por perda máxima (25.000); ciclo de vida (liquida só depois de encerrar); eventos com vários resultados, faixas e exclusividade; escalares; combos com pedido de cotação aberto a vários formadores (RFQ), com lances de Sim e de Não, substituição e escolha do lado; rendimento sobre saldo e posições; pausa; revisão; encerramento automático; recorrência; API.

**Decisões do Palpita onde a Kalshi não documenta a regra:** reserva da taxa de maker (2.4), cálculo de preço do formador de mercado (2.9), limite de combos (2.9.2), combo com perna anulada (2.9.2) e validade e número máximo de pedidos de cotação (2.9.2).

**Adaptado (de propósito):**
| Kalshi | Palpita | Motivo |
|---|---|---|
| Dólar e dinheiro real | Fichas virtuais | Proibido no Brasil para esses temas (seção 1) |
| Bônus de cadastro em dinheiro | 1.000 Fichas + 50 Fichas/dia | Moeda virtual |
| Rendimento pago pelo banco parceiro | Rendimento em Fichas, criado pela plataforma | Não há banco nem dinheiro |
| O formador confirma a cotação aceita em até 3 s e a execução sai 1 s depois | Cotações firmes: fecha no aceite | Ninguém confirma em 3 s pela tela; quem cota pode retirar antes do aceite |

**Ainda diferente:**
| Kalshi | Palpita |
|---|---|
| Grades com centésimo de centavo (0,01¢) | Só grades até 0,1¢ (seção 2.1.1) |
| Combos e RFQ com frações | Combos com contratos inteiros e centavos inteiros |
| Margem para institucionais, contratos perpétuos, RFQ para lotes grandes | Não existem (produtos institucionais) |

**Funcionalidades da Kalshi que o Palpita ainda não tem** (lista para decidir depois; nada disso foi construído):
| Kalshi | Situação no Palpita |
|---|---|
| Etapa **determinado** com prazo antes de liquidar, **contestação** e **correção** do resultado | **Feito na v3.5** |
| Mercado **anulado** (devolve o dinheiro de todos) | **Feito na v3.4** |
| **Grupos de ordens** (limite de contratos para um conjunto de ordens) | **Feito na v3.3** |
| **Ordens em lote** (várias ordens em uma chamada da API) | **Feito na v3.2** (até 20 por chamada, cada uma com seu resultado) |
| **Limites de liquidação** e mercados com faixas criadas sob demanda | **Feito na v3.6** (piso de liquidação em escalares; novo resultado ou faixa num evento aberto) |
| Vários formadores cotando o mesmo combo (RFQ aberto) | **Feito na v3.7** (qualquer participante cota; quem pede escolhe a cotação e o lado) |
| **Pausa geral da bolsa** (manutenção) | **Feito na v3.2** (com horário previsto de volta) |
| Frações de contrato e décimos de centavo | **Feito na v4.2** (frações de 0,01 contrato e 10 grades de preço; seção 2.1.1) |

**Não copiado:** dinheiro real, depósitos e saques, verificação de identidade (KYC) e câmara de compensação regulada. Tudo isso só existe com dinheiro real e autorização legal.

---

## 3. Funcionalidades da plataforma

1. **Cadastro e login** (e-mail e senha). Cada novo usuário ganha **1.000 Fichas** e uma notificação de boas-vindas.
   - **Site fechado (v4.1):** sem login, só a tela de entrar aparece; a API responde 401 para tudo, menos cadastro, login (senha, código e Google), sair, `/api/me`, `/api/config` e recuperação de senha. O "Continuar com Google" só cria conta para convidados; quem já tem conta entra normalmente. Só se cadastra quem está na lista de convidados (Admin → Convidados, ou a variável `ALLOWED_EMAILS`) e o e-mail do administrador. Quem já tinha conta continua entrando. O site manda `noindex` e o `robots.txt` bloqueia buscadores. Para abrir ao público, `PUBLIC_SITE=true` no Railway.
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
14. **Opções avançadas de ordem** no painel: validade, vencimento, só maker, custo máximo, autonegociação e cancelar ao pausar. **Editar ordem** nas "Suas ordens abertas".
15. **Combos:** botão "🧩 Adicionar ao combo" no painel de qualquer mercado Sim/Não; página **#/combo** com cotação em contagem regressiva; combos na Carteira com botão **Vender**.
16. **Rendimento** na Carteira: recebido e acumulado no mês.
17. **Busca** de mercados na página inicial (ignora acentos) e **favoritos** (☆), com filtro "★ Favoritos".
18. **Gráfico por período** (1D, 1S, 1M, Tudo) e **gráfico de profundidade** do livro (aba "Profundidade").
19. **Recuperação de senha:** "Esqueci minha senha" na tela de login. O link vale 1 hora e só pode ser usado uma vez.
    - Com `RESEND_API_KEY` e `MAIL_FROM` configurados no Railway, o link chega por e-mail (serviço Resend).
    - Sem isso, o admin gera o link em **Admin → Usuários → "Link de senha"** e envia à pessoa.
20. **Admin → Usuários:** busca por nome/e-mail, saldo, data de cadastro e geração de link de senha.
21. **App instalável (PWA):** no celular, "Adicionar à tela inicial" instala o Palpita como aplicativo, com ícone próprio. A "casca" do site abre mesmo com internet instável.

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
| Testes | `test/engine.test.js` (58, motor), `test/auth.test.js` (6, login e códigos), `test/fees.test.js` (15, séries, taxas agendadas, parâmetros e modo intermediário; servidor com `SCHEDULER_MS=1000`), `test/v45.test.js` (11, formadores, prêmios, indicação, API Kalshi e WebSocket) | · `test/e2e/run_qa.py` (45 passos de ponta a ponta no navegador, com 5 contas e apostas pela tela)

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
| `markets.price_structure`, `markets.fractional`, `orders.rounding_acc` | grade de preço, frações ligadas e sobra de arredondamento da ordem em milésimos de centavo (v13); quantidades viraram `NUMERIC(14,2)` e preços `NUMERIC(6,1)`; cópia das tabelas de antes em `backup_v41_*` |
| `rfqs`, `rfq_quotes` | pedidos de cotação de combo e as cotações de cada formador (v9); `combos` ganhou `rfq_id` e `fee_payer` |
| `markets.settlement_floor` | piso de liquidação (v8) |
| `disputes` | contestações de resultado (v7); `markets` ganhou `determined_at` e `settle_after` |
| `order_groups`, `order_group_fills` | grupos de ordens e as execuções dos últimos 15 segundos (v6) |
| `meta` | versão do esquema (atual: 13); também guarda a pausa geral (`trading_paused`, `trading_resume_at`) e a lista de convidados (`signup_allowlist`) |
| `users` | nome, e-mail, hash da senha, saldo (centavos), admin, robô |
| `api_keys` | hash da chave, prefixo, último uso |
| `events` | título, descrição, categoria, exclusivo |
| `markets` | evento, resultado, regras, fonte, encerramento, estado, pausado, em revisão, resultado final, preço inicial/último, volume, taxas, limite de perda máxima, recorrência, preço justo do formador (`bot_fair`). A coluna antiga `position_limit` (em contratos) continua no banco, mas não é usada |
| `orders` | usuário, mercado, lado, preço, quantidade, restante, parte coberta, garantia travada, tipo, estado |
| `positions` | contratos e custo de Sim e de Não, lucro realizado, taxas pagas |
| `trades` | taker, maker, lado do agressor, preço do Sim, quantidade, taxas |
| `price_history` | histórico de preço (gráfico) |
| `settlements` | pagamentos de cada liquidação |
| `notifications` | avisos para o usuário |
| `comments` | comentários por evento |
| `password_resets` | links de redefinição de senha (só o hash, validade, uso único) |
| `watchlist` | favoritos de cada usuário |
| `portfolio_daily` | valor diário da carteira de cada usuário e rendimento do dia |
| `combo_quotes` | cotações de combo (compra e venda), validade de 15 s, uso único |
| `combos` | combos: quem tem o Sim (`user_id`) e quem tem o Não (`maker_id`), pernas, contratos, preço do Sim, taxa e quem a pagou, situação (aberto, acertou, errou, vendido, desfeito) e pagamento |

**Migrações:** **v13→v14 (v4.5) só acrescenta** as tabelas `market_makers`, `mm_compliance`, `lip_scores`, `lip_days`, `incentive_payouts`, `invites`, `kalshi_keys` e as colunas `users.referred_by` e `users.created_at`. **v12→v13 (v4.2)** muda quantidades e preços para números decimais sem mudar nenhum valor: antes de mudar, copia as tabelas para `backup_v41_*`, confere os totais (saldos, garantias, contratos e custos das posições, negócios e volume) antes e depois e desfaz tudo se algo não bater. v1→v2 recriou o banco (estrutura incompatível). **v4→v5 só acrescenta** a coluna `bot_fair` (preço justo do formador). **v3→v4 só acrescenta**: opções de ordem (validade, vencimento, só maker, só reduzir, custo máximo, id do cliente, autonegociação, cancelar ao pausar), taxa acumulada por ordem, motivo do cancelamento, limite por perda máxima, rendimento e combos. **v2→v3 também só acrescenta** colunas e tabelas, sem apagar nada: tipo de mercado, piso/teto/unidade, valor apurado, pagamento do Sim, bônus, redefinição de senha e favoritos. Também cria o mercado escalar de exemplo da Selic, uma única vez.

### API
| Método | Rota | Descrição |
|---|---|---|
| POST | `/api/register`, `/api/login`, `/api/logout` | conta |
| GET | `/api/me` | usuário, saldo, garantias, notificações não lidas |
| GET | `/api/events` · `/api/events/:id` | eventos com mercados (e comentários) |
| POST | `/api/events/:id/comments` | comentar |
| GET | `/api/markets/:id` | mercado, livro, histórico, negócios, posição e ordens do usuário |
| GET | `/api/markets/:id/book` | livro de ofertas |
| GET | `/api/price-structures` | grades de preço disponíveis (v4.2) |
| POST | `/api/admin/markets/:id/structure` | muda a grade e as frações de um mercado; cancela ordens fora da grade (v4.2) |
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
| POST | `/api/admin/markets/:id/close`, `/pause`, `/review`, `/settle`, `/void` | (admin) ciclo de vida; `/settle {outcome ou value, settlement_timer_seconds}` determina o resultado e abre o prazo; `/void {reason}` anula |
| POST | `/api/admin/markets/:id/floor` | (admin) subir o piso de liquidação `{settlement_floor}` (escalar) |
| POST | `/api/admin/events/:id/markets` | (admin) novo resultado ou faixa num evento aberto `{title, price, rules}` |
| POST | `/api/admin/markets/:id/amend`, `/disputes/reject`, `/finalize` | (admin) corrigir o resultado, rejeitar contestação (o prazo recomeça), pagar agora |
| GET | `/api/admin/disputes` | (admin) contestações abertas |
| POST | `/api/markets/:id/disputes` | contestar o resultado `{reason}` (só quem tem posição, dentro do prazo) |
| GET | `/api/admin/stats` | (admin) estatísticas |
| POST | `/api/bonus` | pegar o bônus diário |
| POST/DELETE | `/api/watchlist/:eventId` | favoritar / desfavoritar |
| POST | `/api/password/forgot` · `/api/password/reset` | pedir link / criar nova senha com o token |
| GET | `/api/admin/users?q=` | (admin) usuários |
| POST | `/api/admin/users/:id/reset-link` | (admin) gerar link de senha |
| — | `/api/admin/markets/:id/settle` | aceita também `{value}` para mercados escalares |
| — | `/api/orders` | aceita também `tif`, `expires_at`, `post_only`, `reduce_only`, `max_cost`, `client_order_id`, `stp`, `cancel_on_pause` |
| POST | `/api/orders/:id/amend` | alterar ordem `{price, qty}` (diminuir mantém a fila) |
| POST | `/api/combos/quote` | cotação de combo `{qty, legs:[{marketId, side}]}` |
| POST | `/api/combos/:id/sell-quote` | cotação de recompra |
| POST | `/api/combos/accept` | aceitar cotação `{quoteId}` |
| GET | `/api/combos` | combos do usuário (lado Sim ou Não) com valor atual |
| POST | `/api/rfqs` | pedir cotação de combo a todos `{qty, legs:[{marketId, side}]}` (201; 409 se já houver um aberto para o mesmo combo) |
| GET | `/api/rfqs` · `/api/rfqs?role=maker` · `/api/rfqs/:id` | seus pedidos com as cotações recebidas · pedidos de outros para cotar (com a sua cotação) · um pedido |
| POST/DELETE | `/api/rfqs/:id/quotes` | cotar `{yes_bid, no_bid}` (substitui a anterior) · retirar a sua cotação |
| POST | `/api/rfqs/:id/accept` | aceitar `{quoteId, side: YES\|NO}` (o lado com que quem pediu fica) |
| DELETE | `/api/rfqs/:id` | cancelar o seu pedido |
| POST/DELETE | `/api/orders/batched` | ordens em lote: `{orders:[...]}` cria até 20 (resposta 201 com uma entrada por ordem, com `error` se falhou); `{ids:[...]}` cancela até 20 |
| POST/GET | `/api/order_groups` · `/api/order_groups/:id` | grupos de ordens: criar `{contracts_limit}`, listar, ver |
| PUT | `/api/order_groups/:id/trigger`, `/reset`, `/limit` | disparar (cancela tudo), reiniciar, mudar o limite `{contracts_limit}` |
| DELETE | `/api/order_groups/:id` | apagar o grupo e cancelar as ordens dele |
| GET | `/api/exchange/status` | `exchange_active`, `trading_active`, `exchange_estimated_resume_time` (como a Kalshi) |
| POST | `/api/admin/exchange/pause` | (admin) pausa geral `{paused, resume_at}` |
| GET/PUT | `/api/admin/allowlist` | (admin) lista de convidados que podem criar conta `{emails}` (lista ou texto, um por linha) |
| POST | `/api/admin/interest/run` | (admin) processar o rendimento de um dia `{day: AAAA-MM-DD}` (seguro repetir) |

### Segurança
- Senhas só como hash bcrypt; chaves de API só como hash SHA-256
- Cookie `httpOnly`, `SameSite=Lax` e `Secure` em produção
- Limite de 20 tentativas de login/cadastro a cada 15 minutos por IP
- SQL sempre parametrizado; todo texto exibido é escapado (XSS)
- Operações de negociação serializadas com trava do banco (`pg_advisory_xact_lock`) e transações: sem saldo duplicado nem negativo
- Cabeçalhos `X-Content-Type-Options`, `X-Frame-Options` e `Referrer-Policy`
- Site fechado por padrão (v4.1): login exigido em toda a API e no tempo real, cadastro só para convidados, `X-Robots-Tag: noindex` e `robots.txt` com `Disallow: /`

---

## 5. Variáveis de ambiente (Railway)

| Variável | Para que serve |
|---|---|
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
| `JWT_SECRET` | chave secreta das sessões (aleatória, já configurada) |
| `ADMIN_EMAIL` | e-mail(s) administradores, separados por vírgula |
| `PUBLIC_SITE` | `true` abre o site ao público; sem ela, o site fica fechado (padrão desde a v4.1) |
| `ALLOWED_EMAILS` | convidados extras que podem criar conta, separados por vírgula (opcional; a lista principal fica em Admin → Convidados) |
| `NODE_ENV` | `production` |
| `BOT_ENABLED` | opcional; `false` desliga o robô formador de mercado |
| `RESEND_API_KEY` | opcional; chave do Resend para enviar o e-mail de redefinição de senha |
| `MAIL_FROM` | opcional; remetente do e-mail, ex.: `Palpita <nao-responda@seudominio.com>` (domínio verificado no Resend) |
| `APP_URL` | endereço público usado nos links e no retorno do Google: `https://palpita.predibeacon.com` |
| `GOOGLE_CLIENT_ID` | identificador do login com Google (projeto "Palpita" no Google Cloud, id `palpita-517817`) |
| `GOOGLE_CLIENT_SECRET` | chave secreta do login com Google (colada pelo dono; nunca no código) |
| `INTEREST_APY` | opcional; rendimento anual (padrão `0.035` = 3,5%) |
| `SETTLEMENT_TIMER_SECONDS` | opcional; prazo de contestação padrão quando a chamada da API não informa (padrão `3600` = 1 hora) |

> Nunca coloque valores secretos neste documento nem no código.

---

## 6. Deploy

- **Projeto Railway:** `palpita` (região sfo), com os serviços `palpita` (app, ligado ao GitHub `main`) e `Postgres`
- **Endereço:** **https://palpita.predibeacon.com** (domínio próprio, ativo desde 15/12/2026). O endereço antigo https://palpita-production.up.railway.app continua funcionando.
- **Domínio próprio:** o DNS do predibeacon.com fica na **Cloudflare**, com dois registros criados pelo dono:
  - `CNAME palpita → k1dzs6hw.up.railway.app`, com **proxy desligado** (nuvem cinza, "DNS only")
  - `TXT _railway-verify.palpita → railway-verify=…` (prova de posse para o Railway; pode ficar)
  - Certificado https emitido pelo Railway (válido). A variável `APP_URL=https://palpita.predibeacon.com` faz os links do sistema, como o de troca de senha, usarem esse endereço.
  - **Não apague o CNAME nem ligue a nuvem laranja** sem ajustar o SSL da Cloudflare para "Full".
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

### v4.5 (16/12/2026): 58 + 6 + 15 + 11 testes automáticos e 45 passos no navegador, todos passando
Novos (`test/v45.test.js`, servidor com `PUBLIC_SITE=true`, `ADMIN_EMAIL=adm@v45.com`, `SCHEDULER_MS=1000`): prêmios e indicação desligados por padrão; só admin cadastra formador; taxa cheia 18 contra 9 com 50% de desconto; presença do formador medida na foto do livro; limite de convites e cadastro ligado a quem convidou; pontos só para quem está perto do melhor preço (formador e ordem longe ficam com 0); pagamento do dia dentro da parte e do teto, indicação de 10% da taxa do convidado, sem pagar duas vezes, e "Resultado da Palpita" descontando os prêmios; teto zero não paga nada; chaves RSA e Ed25519 conferidas e assinatura de outra chave recusada; mercado, livro, bid que fica no livro, cancelamento, ask tudo-ou-nada executado, execuções e posições; WebSocket com foto do livro, mudança ao vivo e negócio.

### v4.2 (15/12/2026): frações e décimos de centavo, 57 + 6 + 12 testes automáticos, todos passando
Novos: meia ordem guarda meio centavo e devolve 1¢ na segunda metade (1 contrato a 67¢ custa 67¢); compras de 0,5 contrato com taxa; liquidação de posição montada com frações; mercado em centavo inteiro recusa 50,5¢; grade `deci_cent` aceita 50,5¢ e recusa 50,55¢; livro mostra 50,5¢; voltar para centavo inteiro cancela a ordem e devolve a garantia; mercado sem frações recusa 1,5 contrato; lista de grades. **Migração testada num banco da v4.1 com dados:** totais iguais antes e depois, cópia `backup_v41_*` criada, e negociação com frações funcionando depois.

### v4.1 (15/12/2026): site fechado, 53 + 6 + 12 testes automáticos (motor, login e taxas), todos passando
Novos: cadastro de quem não foi convidado recusado; admin salva convidados; sem login, eventos, mercado, ranking e tempo real respondem 401; `/api/me` informa que o site é fechado; só admin vê a lista; página com `noindex` e `robots.txt` bloqueando; quem entrou continua usando tudo; Google não cria conta de quem não foi convidado.

### v3.7 (15/12/2026): 52 testes automáticos, todos passando
Novos: pedido de cotação com vários formadores (cotação automática na hora, pedido repetido recusado com 409, lados zerados e soma acima de 100¢ recusados, não cota o próprio pedido, cotação substituída, formador só vê a própria, melhor cotação primeiro, aceite cobra quem pediu e o formador, pedido executado não aceita de novo, combo com outra pessoa não é vendido ao robô, formador com o Não recebe quando uma perna erra) e quem pede ficando com o Não (lado não cotado recusado, pagamento a quem ficou com o Sim, pedido cancelado não aceita cotação).

### v3.6 (15/12/2026): 50 testes automáticos, todos passando
Novos: piso de liquidação (crédito na hora, preços fora do piso recusados, garantia menor e devolvida, piso só sobe, pagamento final com valor − piso, soma zero) e resultado criado sob demanda (negocia na hora, nome repetido recusado, só admin).

### v3.5 (15/12/2026): 48 testes automáticos, todos passando
Novos: resultado determinado não paga antes do prazo; só quem tem posição contesta, uma vez; com contestação aberta não paga; correção muda o resultado e aceita as contestações; rejeitar volta a determinado; evento exclusivo corrige o outro Sim. Teste manual: o agendador pagou sozinho um mercado com prazo de 1 segundo.

### v3.4 (15/12/2026): 46 testes automáticos, todos passando
Novo: anular devolve exatamente o saldo de antes a quem comprou, vendeu e fez combo; cancela ordens; não deixa negociar nem anular de novo; só admin anula.

### v3.3 (15/12/2026): 45 testes automáticos, todos passando
Novo: grupo de ordens dispara ao passar do limite, cancela as ordens, recusa novas, reinicia, disparo manual, grupo de outra pessoa não aparece, limite inválido, exclusão.

### v3.2 (15/12/2026): 44 testes automáticos, todos passando
Novos: pausa geral (cancela só as ordens marcadas, bloqueia novas, deixa cancelar, volta ao normal) e ordens em lote (uma falha não desfaz as outras; cancelamento em lote; limite de 20).

### v3.1 (15/12/2026): 42 testes automáticos, todos passando
Os 37 da v3.0 (ajustados para encerrar o mercado antes de liquidar) e mais 5:
- Mercado aberto não pode ser liquidado antes de encerrar
- Mercado em revisão recusa ordens e volta a aceitar depois
- Ordem no livro com taxa de maker de 1,75% trava 500¢ + 5¢ de taxa máxima, e o cancelamento devolve tudo
- Combo acima do limite de perda máxima é recusado
- Formador de mercado: com pouco volume, um negócio a 99¢ move o preço justo só 1¢; com volume normal, até 3¢; limitado entre 5¢ e 95¢

Também testado: servidor com o robô ligado em banco novo, ofertas em 21 mercados e sem erros no registro.

### v3.0 (15/12/2026): 37 testes automáticos, todos passando
Os 23 da v2.1 e mais 14:
- Tudo ou nada: recusa sem alterar nada; executa quando há contratos suficientes
- Imediata ou cancela: executa o possível, cancela o resto e não fica no livro
- Só maker: recusada se cruzasse o livro
- Custo máximo: 517¢ recusado e 518¢ aceito (500 + taxa de 18¢)
- Só reduzir: exige "imediata" e posição existente
- Id do cliente repetido é recusado (409)
- Autonegociação: `taker_at_cross` cancela a nova; `maker` cancela a antiga e a nova entra no livro
- Alterar ordem: diminuir mantém o id e a fila e devolve a garantia; mudar o preço cria uma nova ordem
- Vencimento: ordem vencida não executa e a garantia volta
- Taxa por ordem: 10 execuções maker de 0,4375¢ = 5¢ no total
- Pausa: só cancela as ordens "cancelar ao pausar"; negociação bloqueada
- Limite de posição por perda máxima (25.000 Fichas)
- Combos: cotação, aceite, uso único, todas certas pagam 100¢ por contrato, uma errada perde, venda de volta e pernas do mesmo evento recusadas
- Rendimento: acumula e paga no fim do mês, não repete o dia e não conta como lucro

Também testado:
- **Migração do banco no ar** (simulada v3 → v4): usuário, ordem aberta e bônus preservados; ordens antigas recebem os valores padrão
- **Navegador real:** "tudo ou nada" recusado, ordem só maker, editar ordem mantendo a fila, montar combo com 2 pernas, cotação com contagem regressiva, aceitar, combo na Carteira, vender combo e rendimento na Carteira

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
Concluído na v3.0: ~~tipos e opções de ordem da Kalshi~~, ~~taxa por ordem~~, ~~limite por perda máxima~~, ~~combos~~, ~~rendimento~~.
Concluído na v3.1: ~~liquidar só depois de encerrar~~, ~~revisão bloqueia negociação~~, ~~reserva da taxa de maker~~, ~~proteções do formador de mercado~~, ~~limite de combos~~.
Concluído nas v3.2 a v3.7: ~~pausa geral~~, ~~ordens em lote~~, ~~grupos de ordens~~, ~~mercado anulado~~, ~~contestação e correção do resultado~~, ~~piso de liquidação e faixas sob demanda~~, ~~vários formadores cotando combos~~.

**Dependem do dono** (precisam de conta, compra ou decisão dele):
- [ ] **Repositório público:** hoje qualquer pessoa pode ver o código. Tornar privado é uma opção nas configurações do repositório no GitHub
- [x] ~~**Domínio próprio**~~: feito em 15/12/2026, **palpita.predibeacon.com**
- [x] ~~**E-mail automático**~~: feito em 15/12/2026. Conta do Resend: palpitapredibeacon@gmail.com; domínio **palpita.predibeacon.com** verificado (região sa-east-1); remetente `Palpita <nao-responda@palpita.predibeacon.com>`. Registros no Cloudflare (todos "DNS only"): `_dmarc` TXT `v=DMARC1; p=none;`, `send.palpita` CNAME `send.forge.rmta.net`, `rsend.palpita` CNAME `rsend-sae1.forge.rmta.net`, `resend._domainkey.palpita` TXT (chave DKIM)
- [x] ~~**Entrar com Google**~~: feito em 15/12/2026. Google Cloud, projeto "Palpita" (`palpita-517817`), cliente "Palpita Web", retorno `https://palpita.predibeacon.com/api/auth/google/callback`, app publicado ("In production", público External, só escopos básicos: nome, e-mail e foto, sem verificação do Google)
- [ ] **Celular com código por SMS (a Kalshi exige para quem não entra com Google/Apple; Apple não será usada):** precisa de um serviço pago de SMS (ex.: Twilio Verify). Não implementado
- [ ] **Primeiro acesso do dono:** entrar com dbdanielbaracho@gmail.com (vira administrador pelo `ADMIN_EMAIL`)
- [ ] **Varredura de segurança StackHawk:** criar conta e fornecer a chave

**Opcionais (melhorias futuras):**
- [x] ~~Frações de contrato e décimos de centavo~~: feito na v4.2
- [ ] Grades de centésimo de centavo e frações em combos
- [ ] WebSocket com livro completo para robôs de alta frequência (hoje: SSE + API REST)
- [ ] Velas (candles) no gráfico

---

## 9. Histórico de mudanças

| Data | Versão | O que mudou |
|---|---|---|
| 15/12/2026 | 1.0 | Plataforma inicial: login, mercados Sim/Não, preço automático (LMSR), carteira, ranking, admin. Publicada no Railway. |
| 15/12/2026 | 1.0.1 | Documento mestre com endereço, deploy, comparação com a Kalshi e situação legal no Brasil |
| 15/12/2026 | **2.0** | **Lógica da Kalshi completa:** livro de ofertas entre usuários, ordens limitadas e a mercado, colateral total, netting, taxas taker/maker com a fórmula da Kalshi, eventos com vários resultados e faixas, eventos exclusivos, limite de posição, pausa, revisão, encerramento automático, mercados recorrentes, robô formador de mercado, tempo real, notificações, comentários, API com chaves, limite de tentativas de login e página "Como funciona". O banco foi migrado da v1 para a v2: as contas e posições da v1 foram apagadas, já que o site tinha acabado de ser publicado. |
| 15/12/2026 | **2.1** | Contratos escalares com pagamento proporcional; bônus diário (sem contar como lucro); recuperação de senha (e-mail opcional via Resend + link gerado pelo admin); busca; favoritos; gráfico por período e de profundidade; Admin → Usuários; app instalável (PWA); correção do redirecionamento após login; migração v2→v3 sem perda de dados. |
| 15/12/2026 | **3.0** | **Regras de negócio completas da Kalshi:** validade (até cancelar, imediata ou cancela, tudo ou nada), vencimento, só maker, só reduzir, custo máximo, id do cliente, proteção contra autonegociação, alterar e diminuir ordem, cancelar ao pausar, taxa arredondada por ordem, limite de posição por perda máxima, combos com cotação do formador e rendimento (APY) de 3,5% a.a. sobre saldo e posições. Migração v3→v4 sem perda de dados. |
| 16/12/2026 | **4.5** | **O que valia a pena trazer da Kalshi (relatório Palpita × Kalshi):** formadores designados com desconto na taxa e conferência de presença; prêmio por ordens no livro e indicação por convite, desligados por padrão e pagos só com parte das taxas, dentro de um teto (padrão 30% da receita); API no formato da Kalshi (`/trade-api/v2`, chaves RSA-PSS/Ed25519) e WebSocket com livro ao vivo. Telas: Carteira → Prêmios e convites; Painel → Formadores e prêmios. Migração v13→v14 só acrescenta tabelas e colunas. 58 + 6 + 15 + 11 testes e 45/45 passos de ponta a ponta. |
| 15/12/2026 | **4.4** | **Modo intermediário (a Palpita não perde):** robô formador de mercado e formador automático de combos viram parâmetros, desligados por padrão; trava automática de perda do robô (% da receita, padrão 0%); "Resultado da Palpita" no painel com receita de taxas por dia e resultado líquido; RFQ sem cotação da plataforma quando desligado; textos do site se ajustam. 58 + 6 + 15 testes. |
| 15/12/2026 | **4.3** | **Rendimento (APY) virou opção do administrador, desligado por padrão:** chave liga/desliga em Painel → Parâmetros (com histórico); desligado, nada acumula nem é pago e o assunto some do site; `POST /api/admin/interest/run` recusa enquanto estiver desligado. 58 + 6 + 12 testes. |
| 15/12/2026 | **4.2** | **Frações de contrato e décimos de centavo, como a Kalshi:** quantidades de 0,01 em 0,01 contrato, 10 grades de preço por mercado (botão "Grade" no Admin), arredondamento de varejo da Kalshi com sobra guardada na ordem e devolvida em centavos inteiros, cancelamento `tick_size_change` ao mudar a grade. Migração v12→v13 com cópia das tabelas e conferência dos totais. O backup do Railway não foi possível (só no plano Pro). 57 + 6 + 12 testes. |
| 15/12/2026 | **4.1** | **Site fechado, a pedido do dono:** tudo pede login (API e tempo real), só convidados criam conta (Admin → Convidados; vale também para o "Continuar com Google"), contas existentes continuam entrando, fora das buscas (`noindex` e `robots.txt`). `PUBLIC_SITE=true` reabre. 53 testes. |
| 15/12/2026 | **4.0** | **Taxas parametrizadas como na Kalshi e parâmetros no painel:** séries com tipo de taxa e multiplicador, ajuste por evento, mudanças de taxa imediatas ou agendadas (aplicadas sozinhas pelo agendador, com histórico e cancelamento), garantia de maker completada ou ordem cancelada quando a taxa sobe, novas telas "Séries e taxas" e "Parâmetros", API `/api/series`, `/api/series/fee_changes`, `/api/events/fee_changes`, `/api/config`. Fichas iniciais por conta. Migração v11→v12 sem perda de dados (eventos atuais ficam sem série e mantêm suas taxas). 52 + 6 + 12 testes. |
| 15/12/2026 | **3.9.1** | **Decisão do dono: login rápido só com Google.** O "Continuar com Apple" foi retirado (exigiria Apple Developer pago). Continuam: Google e e-mail com senha + código de acesso. |
| 15/12/2026 | **3.9** | **Os três jeitos de entrar da Kalshi:** Google, Apple e e-mail. Botão "Continuar com Apple" (Sign in with Apple pelo servidor: segredo ES256 assinado com a chave `.p8`, retorno por POST com cookie SameSite=None, checagem de state, nonce, emissor, destinatário e validade; o nome só vem na primeira vez). Login com e-mail e senha agora pede também um **código de acesso** enviado ao e-mail (vale 15 min, 5 tentativas, reenvio a cada 60 s), com a opção "confiar neste aparelho por 30 dias". Contas Google e Apple com o mesmo e-mail viram uma só. Migração v10→v11 sem perda de dados. 52 + 7 testes (6 de login após retirar a Apple). |
| 15/12/2026 | **3.8** | **Entrar com Google e confirmação de e-mail, como na Kalshi:** botão "Continuar com Google" (OpenID Connect no servidor, checagem de state, emissor, destinatário, validade e e-mail verificado); conta Google com o mesmo e-mail é ligada à existente. Cadastro por e-mail exige código de 6 dígitos enviado pelo Resend (15 minutos, 5 tentativas, reenvio a cada 60 s); até confirmar, a conta só consulta. Páginas de Termos de Uso e Política de Privacidade (`/termos.html`, `/privacidade.html`). Migração v9→v10 sem perda de dados (contas antigas ficam confirmadas). 52 + 3 testes. |
| 15/12/2026 | **3.7** | **Vários formadores cotando o mesmo combo, como na Kalshi:** pedido de cotação aberto a todos, lances de Sim e de Não para a quantidade toda, substituição da cotação, cada formador só vê a sua, quem pede escolhe a cotação e o lado. Página "Cotar combos". Carteira, ranking e rendimento mostram os dois lados do combo. Perna anulada devolve a cada lado o que pagou. Migração v8→v9 sem perda de dados. 52 testes. |
| 15/12/2026 | **3.6** | **Piso de liquidação e faixas sob demanda, como na Kalshi:** em escalares, o admin sobe o piso; quem tem Sim recebe a diferença na hora; Sim passa a custar preço − piso e receber valor − piso; ordens fora do novo piso são canceladas e as outras devolvem garantia. Carteira, ranking, rendimento e robô consideram o piso. Admin adiciona resultado ou faixa a evento aberto. Migração v7→v8 sem perda de dados. 50 testes. |
| 15/12/2026 | **3.5** | **Determinado, contestação e correção, como na Kalshi:** o resultado definido pelo admin fica `determinado` com prazo de contestação (padrão 1 hora); quem tem posição contesta; o admin corrige (prazo recomeça) ou rejeita; ao fim do prazo o agendador paga. Botões no painel (pagar agora, corrigir, rejeitar), lista de contestações e formulário de contestação na página do mercado. Migração v6→v7 sem perda de dados. 48 testes. |
| 15/12/2026 | **3.4** | **Mercado anulado, como na Kalshi (regra 2.8):** o admin anula um mercado; todas as ordens são canceladas, cada pessoa recebe de volta o custo das posições abertas e as taxas pagas nele, e combos com essa perna são desfeitos (cada lado recebe o que colocou). Aparece como "Anulado" no site e na carteira. 46 testes. |
| 15/12/2026 | **3.3** | **Grupos de ordens, como na Kalshi:** limite de 1 a 1.000.000 contratos executados numa janela de 15 segundos; passou do limite, o grupo dispara, cancela todas as ordens abertas dele e recusa novas até ser reiniciado. Disparo manual, mudança de limite (abaixo do volume atual dispara) e exclusão. Ordem alterada continua no mesmo grupo. Migração v5→v6 sem perda de dados. 45 testes. |
| 15/12/2026 | **3.2** | **Pausa geral e ordens em lote, como na Kalshi:** o admin pausa a negociação de toda a plataforma (cancela as ordens marcadas "cancelar ao pausar", bloqueia novas ordens, alterações, combos e o robô; cancelar continua livre; aviso no topo do site com o horário previsto de volta). Ordens em lote: até 20 ordens ou cancelamentos por chamada, cada um com seu resultado. 44 testes. |
| 15/12/2026 | **3.1** | **Revisão das regras contra a Kalshi:** só liquida depois de encerrar; evento exclusivo recusa um segundo Sim; resultado em revisão bloqueia ordens; ordem no livro trava a taxa máxima de maker; limite de perda conta o custo real das ordens a mercado; formador de mercado com preço médio da última hora, passo máximo de 1¢ ou 3¢ e limite de estoque; limite de perda em combos; motivo nas ordens renovadas pelo robô; botões de liquidar só em mercado encerrado; documento corrigido (repositório público, testes, esquema, histórico) e lista do que a Kalshi tem e o Palpita não. Migração v4→v5 sem perda de dados. |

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
