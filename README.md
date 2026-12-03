# Rentcase

Aplicação web (funciona no computador e no telemóvel; pode ser instalada no ecrã inicial em Android e iOS).

## Correr

    npm install
    ADMIN_EMAIL=voce@empresa.pt ADMIN_PASSWORD='uma-palavra-passe-forte' COMPANY_NAME='A Minha Empresa' npm start

Abra http://localhost:3000. Sem `ADMIN_PASSWORD`, é gerada uma palavra-passe e escrita na consola no primeiro arranque.
Para ver dados de exemplo use `SEED_DEMO=1` na primeira execução.

Requer Node 22.13 ou superior. Os dados ficam em `data/app.db` (SQLite); faça cópias de segurança desse ficheiro.

## Em produção

- Coloque atrás de HTTPS (Caddy, nginx ou o proxy da sua plataforma) e defina `COOKIE_SECURE=1`.
- Variáveis: `PORT`, `DB_FILE`, `COMPANY_NAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `SEED_DEMO`, `COOKIE_SECURE`.

## Modelo de inventário (inspirado no Rentman)

- **Artigo**: stock em quantidade.
- **Caixa**: sai inteira, com conteúdo fixo e stock próprio de caixas. As unidades que vivem em caixas deixam de estar disponíveis soltas.
- **Kit**: sem stock próprio; ao adicioná-lo a um projeto entra o conteúdo, que pode ser ajustado.

## Categorias

As categorias formam uma árvore com até 6 níveis (por exemplo Som, Colunas, Ativas). Crie-as primeiro no Inventário, no cartão "Categorias", e depois crie os artigos dentro delas. Uma categoria só pode ser apagada quando está vazia. Ao renomear ou mover uma categoria, os artigos e os PDFs acompanham a alteração.

## Perfis

- **admin**: tudo, incluindo inventário, artistas, comissões e utilizadores.
- **comercial**: projetos e orçamentos; vê inventário e artistas, sem editar.

## Documentos em PDF de cada projeto

- **Orçamento**: para o cliente, com equipamento, artistas e equipa. Sem custos nem margens.
- **Processo**: para a equipa. Tem local do serviço, dormidas, função e viatura de cada pessoa, artistas e lista de material (com o conteúdo das caixas). Não tem valores.


## Deslocações (por km)

- Em cada projeto: **Deslocações** com km (só ida), opção "ida e volta" (conta a dobrar), **€/km cobrado ao cliente** e **€/km de custo**.
- Ao cliente: aparece no orçamento em PDF numa secção "DESLOCAÇÕES" e entra na base tributável e no IVA.
- Internamente: o resumo mostra cobrado, custo e margem das deslocações, incluídos no ganho estimado. Com cobrado a 0, é só custo interno (não aparece no PDF).
- Os preços por km por defeito definem-se em **Administração** (apenas admin). Os km são introduzidos à mão (não há cálculo automático por mapa).


## Armazéns e pedido de material a outra empresa

- **Armazéns internos** (Administração, Armazéns): cada artigo tem stock em cada um. A disponibilidade, as caixas e os conflitos de stock são calculados por armazém; o conteúdo de uma caixa bloqueia o stock solto do mesmo armazém.
- **Cada linha de material de um projeto sai de um armazém**, e o mesmo projeto pode usar vários (o mesmo artigo pode aparecer em dois armazéns). Pode mudar o armazém de uma linha no próprio projeto.
- **Armazém externo = outra empresa** (nome, contacto, email, telefone). Não tem stock nem conflitos. Quando falta stock, o botão "Pedir o que falta a esta empresa" passa a quantidade em falta de cada linha para essa empresa. Em cada linha externa pode indicar o custo por dia que a empresa lhe cobra, e a margem do projeto passa a contá-lo.
- **Pedido de material (PDF)**: um por empresa externa, com o evento, as datas, o local e a lista por categoria, sem preços. Botão no fim do projeto.
- O **orçamento do cliente** junta as linhas do mesmo artigo e não mostra armazéns. O **Processo da equipa** agrupa o material por armazém (e indica o que é de fornecedor externo).
- Bases de dados anteriores migram sozinhas: todo o stock e as linhas ficam no "Armazém principal".


## Estados do projeto

Rascunho, Orçamento enviado, Pendente, Confirmado, Efetuado e Cancelado. Muda-se no próprio projeto e filtra-se na lista. Confirmado e Efetuado exigem material garantido (sem conflitos de stock); Cancelado liberta o material. A lista está em `STATUSES` no `server.js` e em `statuses` no `public/app.js`.

## Email: convites de agenda

Quando um projeto passa a **Confirmado**, cada colaborador e empresa externa com email recebe um **convite de calendário** (no Gmail aparece com Sim/Não e entra no Google Agenda). Se o projeto deixar de estar confirmado (Cancelado, Pendente, etc.), recebem o **cancelamento**. Depois de alterar datas, local ou equipa, o botão "Enviar ou atualizar convites" (no projeto) envia a atualização. O convite não leva valores. Junte o email na ficha de cada colaborador e empresa; os que não têm são indicados no projeto.

O servidor precisa de enviar email (SMTP). Com uma conta Gmail: ative a verificação em 2 passos e crie uma **palavra-passe de aplicação** (Conta Google, Segurança). Depois arranque com:

```
SMTP_HOST=smtp.gmail.com SMTP_PORT=587 SMTP_TLS=starttls \
SMTP_USER=agenda@gmail.com SMTP_PASS=palavra-passe-de-aplicacao \
MAIL_FROM=agenda@gmail.com MAIL_FROM_NAME="A sua empresa" node server.js
```

`SMTP_TLS`: `starttls` (porta 587, por defeito), `ssl` (porta 465) ou `none` (só para testes). Em Administração, "Email de convites" mostra se está configurado e envia um email de teste.

## Subcontratação de projetos

Quando outra empresa executa um projeto em nome da nossa: crie a empresa em Administração (Armazéns, tipo externo, com email) e, no projeto, escolha-a em **Subcontratação**, com o **valor a pagar** (sem IVA) e a descrição do serviço.

- O **orçamento ao cliente não muda** e a empresa nunca o vê. Recebe só a **Ordem de serviço (PDF)**: local, descrição, material (sem preços) e o valor acordado com ela, mais o convite de agenda. O nome do cliente só aparece se marcar a opção.
- O **lucro** do projeto passa a ser o cobrado ao cliente (sem IVA) menos o valor pago à empresa. Os custos internos de equipamento, equipa e deslocações deixam de contar, porque quem executa é a outra empresa.
- Na lista, os projetos subcontratados têm a etiqueta "Subcontratado: empresa".

## Empresas externas: inventário e valor final

No Inventário, "Inventário das empresas externas": para cada empresa, o material que tem (só administradores editam). É informativo: a app avisa quando um projeto pede mais do que a empresa tem listado, ou material que não consta, mas nunca bloqueia.

**Sem preço por dia.** No projeto, por baixo do material, indica-se só o **valor final a pagar a cada empresa externa** pelo material (sem IVA). Esse valor entra no resumo interno ("Material de empresas externas") e na margem. Nos projetos subcontratados conta o valor da Subcontratação.

Ao escolher "Armazém de origem" = empresa externa, o material dela aparece primeiro, com a quantidade que tem. Nos projetos subcontratados, a **Ordem de serviço** e o convite separam o **material a utilizar (da empresa)** do **material fornecido por nós**. Para material que só a empresa tem, crie o artigo no inventário com stock 0 nos nossos armazéns.

## Refeições

Cada projeto tem o campo **Refeições** (a seguir a Dormidas). Aparece no **Processo da equipa** e no convite de agenda dos colaboradores; nunca no orçamento do cliente.

## Aspeto

Visual limpo e moderno, inspirado no Rentman: barra lateral azul-escura, conteúdo claro e acento azul (modo escuro automático se o sistema o usar). As cores estão nas variáveis no topo de `public/style.css`; para mudar o azul, altere `--accent`.

## Várias empresas (multi-empresa)

A mesma app serve várias empresas. Cada empresa tem a **sua própria base de dados** (`data/empresas/<código>.db`), por isso inventário, projetos, artistas, colaboradores e utilizadores ficam totalmente separados.

- **Super-administrador:** entra em `/super` (ou `/super.html`). Cria empresas (nome + email do administrador; a palavra-passe inicial é gerada e mostrada uma só vez), muda o nome, gera nova palavra-passe a um administrador e suspende/reativa empresas (os dados ficam guardados). Na primeira arranque é criado com `SUPER_EMAIL` / `SUPER_PASSWORD` (se não definir, usa `ADMIN_EMAIL` e uma palavra-passe aleatória escrita no registo do servidor).
- **Utilizadores de cada empresa:** entram na página normal com email e palavra-passe; a app descobre a empresa sozinha. Se o mesmo email e palavra-passe existirem em duas empresas, pede o **código da empresa**.
- **Dados existentes:** a base de dados antiga (`DB_FILE`) passa automaticamente a ser a primeira empresa (código `principal`, nome `COMPANY_NAME`), sem perder nada.
- **Email:** o servidor SMTP (variáveis `SMTP_*`) é partilhado; o nome do remetente de cada convite é o da empresa.
- **Cópias de segurança:** guardar a pasta `data/` inteira (inclui `master.db` e `empresas/`).

## Imagens dos artigos

Ao escrever o nome de um artigo novo (e sair do campo), a app pesquisa imagens na internet (Openverse e Wikimedia Commons, bancos de imagens livres) e mostra sugestões; clique numa para a ligar ao artigo. Num artigo existente, clique no quadrado "+ foto" junto ao nome (pode procurar de novo com outro nome, por exemplo em inglês, ou remover). A imagem fica guardada na base de dados e a fonte/licença ficam registadas (passe o rato por cima da imagem). O **servidor** precisa de acesso à internet para pesquisar (`api.openverse.org` e `commons.wikimedia.org`); a app só descarrega imagens desses endereços.

## Etiquetas com QR code

- No Inventário, **QR** (em cada artigo) ou **Etiquetas QR da lista** (todos os artigos filtrados) geram um PDF para imprimir.
- Formatos: folha A4 com 21 etiquetas (63,5 × 38,1 mm, tipo Avery L7160) ou etiqueta individual 62 × 29 mm (impressoras de etiquetas).
- "Uma etiqueta por unidade" cria etiquetas numeradas (1/10, 2/10…), úteis para marcar cada peça.
- O QR contém o endereço da app, por isso o servidor tem de saber o seu endereço público: defina `PUBLIC_URL` (por exemplo `https://app.empresa.pt`); sem ela usa o endereço com que foi aberto. Ao ler o QR com o telemóvel (com sessão iniciada) abre o inventário nesse artigo; com o QR de uma unidade, o botão "Reportar avaria" já vem com o número da peça.

## Avarias e perfil "colaborador"

- Separador **Avarias**: qualquer utilizador reporta uma avaria num artigo (peça opcional, gravidade baixa/média/alta, descrição). Administradores e comerciais mudam o estado (aberta, em reparação, resolvida) e registam a resolução; só administradores apagam. Os artigos com avarias por resolver mostram uma etiqueta no inventário e há um contador no menu.
- Perfil **colaborador** (Administração → Novo utilizador): só vê o material, **sem preços nem custos**, e a área de avarias. Não acede a projetos, orçamentos, artistas, equipas nem administração.

## A minha empresa (nome e logótipo)
Em **Administração → A minha empresa** o administrador altera o nome da empresa, a morada, NIF, telefone e email, e carrega o logótipo (PNG/JPG, reduzido automaticamente). Aparecem no topo dos orçamentos, folhas de processo, pedidos de material e ordens de serviço.

## Clientes
O menu **Clientes** guarda nome, NIF, morada, pessoa de contacto, email, telefone e notas. No projeto escolhe-se o cliente numa lista (ou escreve-se um nome livre, como antes). O orçamento passa a mostrar o NIF, a morada e o contacto do cliente. Renomear um cliente atualiza os seus projetos; apagar um cliente mantém o nome nos projetos como texto. Colaboradores (perfil limitado) não veem clientes.
O cliente pode ter um **desconto direto (%)**: ao associar o cliente a um projeto, o desconto do projeto passa a ser esse valor (continua editável em cada projeto). Alterar o desconto do cliente não muda projetos já associados.

## Aspeto
Tema escuro profissional por defeito, com menu lateral agrupado (Operações, Material, Equipa, Sistema) e ícones; barra inferior no telemóvel. O botão "Tema claro/escuro" no fundo do menu muda e guarda a escolha neste dispositivo.

## Faturação: exportar para o Moloni
Em **Administração → Faturação: Moloni** o administrador liga a Rentcase ao Moloni com o Developer ID e o Client Secret (moloni.pt/dev) e os dados de acesso. A palavra-passe não é guardada, só a autorização (refresh token). A Rentcase escolhe a primeira série de documentos, o IVA de 23% e cria a categoria "Rentcase" e produtos genéricos (equipamento, artistas, equipa, deslocações).
Em cada projeto, **Exportar para o Moloni** cria um **orçamento em rascunho** com o cliente (procurado pelo NIF e criado se não existir; sem NIF usa 999999990) e as linhas do orçamento; o desconto do projeto vai nas linhas de equipamento. Se o total no Moloni diferir do da Rentcase, a app avisa. O projeto mostra quando foi exportado e pede confirmação antes de exportar outra vez. Também há **Orçamento em CSV** para importar noutros programas.
Variável opcional `MOLONI_API_BASE` (por defeito `https://api.moloni.pt/v1`).

## Despesas e recibos dos colaboradores
- **Ligar utilizador a colaborador:** em Administração → Utilizadores, o utilizador de perfil *colaborador* liga-se à sua ficha de colaborador (assim vê só os seus projetos e dias).
- **Despesas:** o colaborador lança tipo, valor, data e foto do talão num projeto; o administrador aprova (e pode indicar um valor a faturar ao cliente, que passa a linha "Despesas" no orçamento e no Moloni) ou recusa, e marca como reembolsada. As despesas aprovadas entram no custo do projeto.
- **Recibos:** depois de o projeto terminar, o colaborador envia o recibo (PDF ou foto) com o valor; o administrador vê o valor acordado (dias × pago/dia), marca como pago ou recusa com motivo.

## Ficheiros dos projetos

Em cada projeto, a secção **Ficheiros do projeto** permite anexar PDF, imagens, Word, Excel, PowerPoint, TXT/CSV, ZIP e DWG/DXF (máx. 8 MB cada, 60 por projeto; HTML, SVG e executáveis são recusados). Cada ficheiro pode ficar **visível à equipa**: os colaboradores ligados (Administração → Utilizadores) a uma ficha que esteja na equipa do projeto veem-no na página **Projetos** deles e só nesses projetos. Para clientes ou externos, **Criar link** gera uma ligação pública (`/s/<empresa>/<token>`) que abre só esse ficheiro; **Revogar** desativa-a. Os ficheiros ficam na base de dados da empresa (fazem parte das cópias de segurança).

## Empresa de demonstração

Para mostrar a app a clientes: em `/super.html`, o botão **Criar empresa de demonstração** (ou a variável `DEMO_COMPANY=1`, que a cria no arranque) gera a empresa `demo` com artigos, caixas e kits, clientes, projetos em vários estados (com datas relativas a hoje), equipa, artistas, despesas e avarias. Entradas: `demo@rentme.pt` (administrador), `comercial@demo.rentme.pt` e `colaborador@demo.rentme.pt`, todas com a palavra-passe `DEMO_PASSWORD` (por omissão `Demo2026!`). Os dados ficam isolados das empresas reais.

## Fornecedores

O menu **Fornecedores** lista as empresas externas (subaluguer e trabalhos feitos por outras empresas): NIF, morada, contactos, notas, projetos e material que têm. As antigas "empresas parceiras" dos Clientes foram convertidas em fornecedores automaticamente (ficam também como clientes só se já tinham projetos).

## Google Maps

No projeto, o **Local do serviço** mostra o mapa incorporado e as ligações "Abrir no Google Maps" e "Como chegar" (também para os colaboradores). Não precisa de chave. Para escrever o local com sugestões do Google (Places), defina no Railway a variável `GOOGLE_MAPS_KEY` com uma chave da Google Maps Platform (Maps JavaScript API + Places API ativas, restrita ao seu domínio); aparece então o campo "Procurar no Google Maps" no projeto.

## Financeiro e Compras (só administradores)

- **Financeiro**: faturação confirmada/efetuada, pipeline, por faturar, a receber e recebido; custos, lucro e margem por projeto; estado de pagamento (por faturar / faturado / pago), nº da fatura e data de pagamento; resumo mensal; pendentes (despesas e recibos); exportação CSV. As somas de valores já não aparecem em Projetos.
- **Compras**: registo de material comprado a fornecedores (existente ou novo artigo). Entra automaticamente no stock do armazém escolhido e o custo (s/ IVA) é deduzido do lucro no Financeiro ("Lucro líquido"). Anular uma compra retira o stock, se ainda estiver livre.

## Ficheiros dos artistas

Na ficha de cada artista há "Ficheiros do artista" (contratos, riders, fotos, press kits…; PDF, imagens, Word, Excel, ZIP; máx. 8 MB, 40 por artista). Administradores anexam e apagam; comerciais veem e descarregam; colaboradores não têm acesso.

## Portal do cliente, IBAN e condições


Envio da ligação: no bloco "Portal do cliente" do projeto, o email e o telemóvel do cliente vêm preenchidos da ficha. "Enviar por email" envia a ligação pelo SMTP do servidor (ver "Email"); "Enviar por WhatsApp" abre o WhatsApp (wa.me) com a mensagem pronta, sem necessidade de API ou conta Business.

- Em Administração defina IBAN e condições: aparecem no fim do orçamento em PDF.
- Em cada projeto, "Portal do cliente" cria uma ligação pública (`/c/<empresa>/<código>`) onde o cliente vê datas, valores, o PDF do orçamento e o estado do pagamento, e pode aprovar online com o nome. Um orçamento enviado passa a "Pendente" e a aprovação fica registada (também no PDF e no registo de alterações). A ligação pode ser revogada.

## Alertas, iCal, importação e relatórios

- **Alertas**: cartão no topo de Projetos (projetos a começar, conflitos, aprovações do cliente por confirmar, pagamentos em atraso, por faturar, material por devolver, despesas/recibos por tratar, avarias graves). Se o email estiver configurado, os administradores recebem um resumo diário (desligar com `DIGEST=0`).
- **iCal**: em Administração crie a ligação do calendário e subscreva-a no Google/Apple Calendar.
- **Importar CSV**: clientes, fornecedores e inventário (Administração).
- **Relatórios** (administradores): faturação mês a mês vs ano anterior, rentabilidade por cliente, equipamento que mais rende e taxa de orçamentos ganhos.
- **Saída e devolução**: por projeto, com leitura do QR das etiquetas (cada leitura conta +1 no modo ativo) e registo de avarias na devolução.
- **Backups**: diários em `<dados>/backups` (14 dias); desligar com `BACKUPS=0`.

## Compras: fatura, contas a pagar e amortização

Cada compra pode ter a fatura do fornecedor anexada, estado de pagamento (por pagar/pago) com vencimento, e o custo pode ser diluído em N meses (amortização). No Financeiro, o lucro líquido usa o custo repartido pelos meses e há um total "A pagar a fornecedores"; compras vencidas e por pagar geram alerta.

## Saídas avulsas (sem projeto, com ou sem valor)

Menu "Saídas avulsas" (todos os perfis): a lista do que está fora do armazém aparece no topo e um único botão "+ Nova saída" abre o formulário. ao ler o QR de um artigo abre-se o ecrã com o material já preenchido; basta dizer o cliente (da lista ou nome livre) e, se quiser, a data de devolução. O cliente fica memorizado para ler vários QR seguidos. Ao ler o QR de algo já emprestado aparece com quem está e o botão de devolução. O material emprestado deixa de contar como livre para projetos nas datas do empréstimo, e empréstimos em atraso geram alerta. (A leitura de QR dentro de uma conferência de projeto, em "Saída e devolução", continua a ter prioridade enquanto houver um projeto ativo nessa conferência.)

Cada saída avulsa pode ter um **valor cobrado (s/ IVA)**: 0 = empréstimo sem custo. Os administradores e comerciais veem o valor e o estado de pagamento (por faturar/faturado/pago); os colaboradores não veem valores. No Financeiro, as saídas com valor entram num cartão próprio, no lucro líquido e no resumo mensal.

## Acesso dos colaboradores, foto e ficha para imprimir

Na ficha de cada colaborador (Colaboradores → clicar no nome): **Acesso à app** cria o utilizador (perfil colaborador) com uma palavra-passe gerada; as credenciais ficam guardadas na ficha, visíveis só a administradores, e podem ser impressas em **Imprimir ficha com credenciais** (foto, dados e acesso). "Repor palavra-passe" gera uma nova e termina as sessões; "Retirar acesso" apaga o utilizador e a palavra-passe guardada. Também há um campo para a **foto** (recortada para 400×400), que aparece na lista e na ficha.

Qualquer utilizador pode mudar a sua palavra-passe em **Alterar palavra-passe** (barra lateral): pede a atual, termina as outras sessões e, se for um colaborador com credenciais guardadas na ficha, apaga a palavra-passe guardada.

## Dados de exemplo da empresa demo

Com `DEMO_COMPANY=1`, a empresa demo recebe (uma única vez, também se já existia) exemplos das funcionalidades recentes: fornecedores de equipamento e compras (pagas, por pagar, em atraso, com amortização), projetos pagos/faturados/em atraso, orçamento aprovado online, conferência de material com devolução incompleta, saídas avulsas (empréstimos e alugueres com valor), credenciais de colaborador na ficha e um ficheiro de artista.


Recibos na ficha do colaborador: a ficha de cada colaborador (administrador) tem um cartão "Recibos" com os recibos que enviou, o valor acordado, o estado e as ações marcar como pago, recusar e reabrir. O menu "Recibos" continua a mostrar todos, e o colaborador continua a enviar os seus no menu Recibos.

Etiquetas de caixa: em "Etiquetas QR" escolha o formato "Etiqueta de caixa com o conteúdo (A6)" (vem escolhido quando o artigo é uma caixa). Cada etiqueta tem o QR, o nome, o código e a lista do que está lá dentro, uma por caixa (1/4, 2/4…). Ao ler o QR, a caixa conta como uma só peça: dá saída ou entrada de tudo o que contém, nas Saídas avulsas ou na conferência de um projeto.

Logótipo nas etiquetas: se a empresa tiver logótipo (Administração > A minha empresa), aparece em todas as etiquetas QR (A4, individual e de caixa), no lugar do nome da empresa. Sem logótipo, mantém-se o nome.

Parceiros Rentcase (empresas na mesma app): menu "Parceiros Rentcase". Cada empresa tem um código (o seu endereço de entrada). Um administrador envia um convite com o código da outra; quando ela aceita, a ligação fica ativa e cada uma passa a ter a outra como fornecedor e como cliente "parceira". A partir de um projeto (cartão "Parceiros na Rentcase") envia-se um pedido de material (linhas passadas para esse fornecedor) ou uma ordem de serviço (projeto subcontratado a essa empresa). A empresa parceira vê o pedido, aceita (com um valor opcional) ou recusa. Ao aceitar, é criado um projeto na empresa dela (confirmado se não houver conflitos de stock) com o material que existir no inventário dela com o mesmo nome, e o valor passa para o custo da empresa externa no projeto de quem pediu. Também se pode partilhar um projeto: a parceira vê o nome, datas, local, estado e o material que lhe foi pedido, em tempo real, sem preços nem cliente. Os dados ficam em master.db (tabelas partner_links, partner_requests, partner_shares); cada empresa só vê o que lhe diz respeito.

Subscrições e registo automático: a página pública /precos.html mostra os planos (mensal ou anual) e um formulário. O pagamento é feito no Stripe Checkout; quando o Stripe confirma (webhook) a empresa é criada automaticamente, o administrador recebe o acesso por email (se o SMTP estiver configurado) e a página mostra o acesso uma vez. Variáveis de ambiente: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, PUBLIC_URL (endereço público, ex. https://app.exemplo.pt), TRIAL_DAYS (dias grátis, por omissão 0) e PLANS_JSON (planos e preços em cêntimos, sem IVA; por omissão Essencial 19,90 €, Profissional 29,90 €, Empresa 49,90 € por mês, anual = 10 meses). No Stripe, crie um webhook para POST /stripe/webhook com os eventos checkout.session.completed, customer.subscription.updated, customer.subscription.deleted e invoice.payment_failed, e ative o portal de faturação (Customer portal) para os clientes gerirem a subscrição. Se a subscrição for cancelada ou ficar por pagar a empresa deixa de poder entrar (os dados ficam guardados) e volta a entrar se for reativada. Cada plano limita o número de utilizadores. No Profissional o administrador pode comprar utilizadores extra em Administração (2 € por mês cada, sem limite; variável EXTRA_USER_CENTS muda o preço): acrescenta uma linha à subscrição no Stripe. Na página de super-administrador escolhe-se o plano ao criar a empresa, pode mudar-se depois e pode definir-se o limite de utilizadores de cada empresa (0 = sem limite; mudar o plano repõe o limite do plano). Planos: Essencial 19,90 € (1 utilizador: inventário, projetos e valores da equipa), Profissional 29,90 € (10 utilizadores: + despesas e recibos dos colaboradores), Empresa 49,90 € (50 utilizadores: tudo). No Essencial o menu esconde os restantes módulos (Fornecedores, Parceiros, Calendário, Saídas avulsas, Artistas, Despesas, Recibos, Financeiro, Compras e Relatórios) e a API recusa-os. Em Administração, o administrador vê o plano e abre o portal de faturação. Os preços, as funcionalidades listadas e os textos legais (/termos.html e /privacidade.html, que são modelos) têm de ser revistos antes de abrir ao público.

Media da página de preços: os vídeos (.mp4) e as capturas (.jpg) estão em public/media e são servidos por /media/ com suporte a Range. Para os atualizar, volte a gravar com a empresa demo e substitua os ficheiros com os mesmos nomes (orcamento.mp4, material-qr.mp4, financeiro.mp4, poster-*.jpg e shot-*.jpg).

## Colaboradores a contrato (salário fixo + prémios)

Na ficha do colaborador (admin), "Tipo de pagamento" pode ser *Recibo verde* (valor pago por dia, como antes) ou *Contrato de trabalho*. No contrato indica-se o salário mensal bruto, os encargos da empresa (%, por omissão 23,75 %) e os dias úteis por mês; o custo por dia = salário × (1 + encargos) ÷ dias úteis e é esse valor que entra nos custos dos projetos (só para atribuições novas: as já feitas mantêm o custo gravado).

- **Prémios** (`/api/bonuses`): por colaborador e mês, com motivo e projeto opcional. Se ligado a um projeto, entra nos custos desse projeto ("Prémios da equipa").
- **Financeiro → Colaboradores a contrato** (`/api/payroll?month=AAAA-MM`): custo fixo do mês, prémios, parte alocada a projetos (pela data de início do projeto) e custo sem projeto.

### Valores por categoria de colaborador
Cada categoria (Colaboradores → Categorias) tem "Pagamos por dia" e "Cobramos por dia". Ao alterar um valor, é aplicado a todos os colaboradores da categoria (o custo dos colaboradores a contrato continua a vir do salário). Colaboradores novos, sem valor próprio, herdam os da categoria; na ficha pode sempre ajustar um colaborador à parte.

### Dispensar alertas
Cada alerta (e "Dispensar todos") tem um botão **Dispensar**: fica escondido para esse utilizador. Se o alerta mudar (por exemplo, de 2 para 3 despesas por aprovar) volta a aparecer. O resumo diário por email não é afetado.

### Menu no telemóvel
Em ecrãs pequenos há uma barra no topo com o botão ☰; ao tocar abre o menu completo em grelha (por secções) e fecha ao escolher uma opção. No computador mantém-se a barra lateral.

### Ler QR codes na app (telemóvel)
Na barra do topo (versão móvel) há um ícone de QR que abre a câmara dentro da app. Ao apontar a uma etiqueta de equipamento (ou de caixa) faz o mesmo que abrir o QR: dá saída/entrada no projeto em curso ou abre a saída avulsa. Usa o leitor do navegador (`BarcodeDetector`: Chrome/Edge/Samsung Internet em Android). No iPhone/Safari, onde esse leitor não existe, a câmara normal do telemóvel lê o QR e abre-o diretamente na app.

### Folha de carga
Já faz parte da **folha de processo** (um só PDF): inclui a carga, com o material do armazém do projeto, por armazém e categoria, com quadrados de **Saída** e **Volta**, quantidades, conteúdo das caixas e linhas de assinatura (sem preços). Está no detalhe do projeto ("Folha de carga (PDF)") e em *Saída e devolução* (também para colaboradores da equipa). Material de fornecedores externos aparece numa secção "A recolher". A conferência no ecrã continua a ser feita com os botões ou lendo os QR.

### Planeamento da equipa (conflitos e ausências)
- Na ficha do colaborador, **Férias e ausências** (datas e motivo).
- Ao planear um projeto, a lista de colaboradores a adicionar marca "⚠ ocupado" (já noutro projeto nas mesmas datas) ou "⚠ ausente", e na equipa do projeto cada conflito aparece escrito debaixo do nome.
- Os conflitos de projetos futuros também aparecem nos **Alertas** (e podem ser dispensados). Projetos em rascunho ou cancelados não contam.

### Contratos de aluguer com assinatura
- **Contrato em PDF** gerado a partir do projeto: partes, evento, material/serviços (sem preços por linha), valor total, condições de pagamento e **condições gerais**. As condições gerais editam-se em Administração (campo "Condições gerais do contrato"; vazio = texto-modelo da app, que deve ser revisto por um advogado).
- **Assinatura:** o cliente assina no portal (link do portal, com o dedo ou o rato) ou no telemóvel da equipa ("Assinar agora"). Fica gravado o nome, a data/hora UTC, o IP, uma cópia das condições nessa data e um código de verificação; o PDF assinado mostra a assinatura. Só se assina uma vez; o administrador pode anular a assinatura.
- Uma assinatura eletrónica simples como esta serve como prova de aceitação; não é assinatura qualificada (Chave Móvel Digital).

#### Cláusulas do contrato
O texto-modelo adapta-se ao projeto: o título passa a "Contrato de aluguer", "de prestação de serviços" ou "de aluguer e prestação de serviços", e só entram as cláusulas que se aplicam (aluguer de material, serviços de equipa/montagem, artistas) mais as comuns (pagamento, cancelamento, riscos do local, força maior, limitação de responsabilidade, dados pessoais, foro). Em Administração pode-se carregar o texto completo e editá-lo; texto próprio substitui o modelo. Os prazos de cancelamento do modelo (30 e 8 dias) são um ponto de partida.

### Importar dados de Excel ou de outro programa
Em Administração → *Importar dados*: escolher o tipo (clientes, fornecedores, inventário ou colaboradores) e um ficheiro **.xlsx** ou **.csv** (por exemplo uma exportação do Rentman). A app reconhece os cabeçalhos em português e inglês e propõe a correspondência das colunas; é possível corrigi-la e ver as primeiras linhas antes de importar. Registos com nome já existente são ignorados; até 2000 linhas por vez. Há um modelo CSV para descarregar.

### Pagamentos em prestações, margem real e previsão de tesouraria
- **Pagamentos do cliente** (no projeto, só administradores): "Criar plano" divide o total com IVA em *sinal* (% por omissão em Administração, 30 %) + *restante* (data do fim do evento + prazo configurável), ou adicionam-se prestações à mão. Cada pagamento marca-se como pago (com data); quando tudo está pago, o projeto passa a "Pago" no Financeiro. O cliente vê o plano no portal. Pagamentos vencidos geram alertas.
- **Lembretes automáticos por email** ao cliente (email da ficha do cliente; precisa de SMTP): 3 dias antes de vencer e em atraso, no máximo um por semana, desligável em Administração. Há também o botão "Lembrar" por pagamento.
- **Margem real vs estimada:** no resumo interno do projeto e no Financeiro: lucro previsto (orçamento) vs lucro real (depois de despesas aprovadas e prémios) e o desvio.
- **Previsão de tesouraria** (Financeiro): próximos 6 meses com entradas (pagamentos por receber; projetos confirmados sem plano na data do evento + prazo), saídas (salários e prémios, compras por pagar, recibos e despesas pendentes, custos variáveis dos projetos confirmados) e saldo, a partir do "saldo atual em conta" que se indica. Os orçamentos ainda não confirmados aparecem como "possível" e não entram no saldo.

## Domínio e página de venda
Num domínio principal (por exemplo `rentcase.pt`), `/` mostra a página pública de venda (apresentação, vídeos, preços e registo). A app fica em `/entrar`; links com `?c=`, `?i=` ou `?u=` (etiquetas QR, acessos das empresas) continuam a abrir a app diretamente. A app instalada no telemóvel abre sempre em `/entrar`. Defina `PUBLIC_URL` com o domínio (por exemplo `https://rentcase.pt`).

Num endereço que começa por `app.` (por exemplo `app.rentcase.pt`), `/` abre a própria app; a página de venda fica em `/precos.html`.

## Portal do cliente (todos os orçamentos)

Na ficha do cliente, "Criar portal do cliente" gera uma ligação única (`/p/<empresa>/<código>`) onde o cliente vê todos os seus projetos já enviados (sem rascunhos nem cancelados), aprova orçamentos e assina contratos (cada cartão abre o portal do projeto). Pode ser enviada por email ou WhatsApp e revogada. Não há pagamento online: os clientes pagam por transferência (IBAN no orçamento) e a prestação é marcada como paga na app. Disponível no plano Empresa.

## Lembretes ao cliente (aprovar / assinar)

Quando a ligação do portal é enviada por email a partir da app, ficam agendados lembretes por email ao cliente: 3 dias depois, e a cada 3 dias, no máximo 3, enquanto faltar aprovar o orçamento ou assinar o contrato (param quando o evento termina, é cancelado ou o cliente trata de tudo). Usam a opção "enviar lembretes de pagamento" das Definições e o email do cliente na ficha. Envios por WhatsApp não geram lembretes.

## Faturação (Moloni, InvoiceXpress, Vendus)

Em Administração, cada empresa escolhe o programa de faturação e liga-o (Moloni com Client ID/secret; InvoiceXpress com nome da conta + chave de API; Vendus com chave de API e ID da caixa opcional). Em cada projeto, "Exportar para o <programa>" cria um orçamento nesse programa com o cliente e as linhas. InvoiceXpress e Vendus seguem a documentação oficial das APIs mas ainda não foram testados contra contas reais (apenas contra servidores simulados): testar com uma conta real antes de anunciar. Variáveis para testes: `INVOICEXPRESS_API_BASE`, `VENDUS_API_BASE`.

## Integrações (plano Empresa)

- **Chave de API** só de leitura (`Authorization: Bearer rc_<empresa>_<segredo>`, só o hash fica guardado, 120 pedidos/min): `GET /api/v1/projects` (filtros `status`, `from`, `to`), `/api/v1/projects/<id>`, `/api/v1/clients`, `/api/v1/ping`.
- **Webhooks** de saída (máx. 10 por empresa) para: projeto criado, estado alterado, orçamento aprovado, contrato assinado, prestação paga. POST JSON com `X-Rentcase-Event` e `X-Rentcase-Signature: t=<hora>,v1=<HMAC-SHA256 de "hora.corpo">`. Só https para endereços públicos (bloqueia redes internas); 3 tentativas (0, 30 s, 5 min, em memória: perdem-se se o servidor reiniciar). `WEBHOOK_ALLOW_PRIVATE=1` só para testes.

## Horários da equipa

Em cada projeto, a secção "Horários" tem o cronograma dia a dia (montagem, ensaio, evento, desmontagem...) e, na equipa, a hora de chamada e de fim de cada colaborador. Tudo aparece na folha de processo (PDF): secção "Horários" e coluna "Chamada" na tabela da equipa.

## Manutenção programada

Em "Avarias e manutenção", os administradores agendam tarefas por material (revisão, teste, limpeza), com periodicidade em dias (0 = uma vez) e próxima data; a equipa marca-as como feitas (notas e custo opcionais), o que regista no histórico e calcula a próxima data. Tarefas em atraso ou a menos de 7 dias aparecem nos avisos e no resumo diário. Na ficha de cada material há o histórico de manutenções e avarias. Não disponível para o perfil de colaborador.

## Primeiros passos (onboarding)
Os administradores veem no ecrã de Projetos uma lista "Primeiros passos" (dados da empresa, logótipo, artigos, cliente, projeto, convidar colega) com barra de progresso; pode ser dispensada. O teste grátis usa a variável `TRIAL_DAYS` (ex.: 14) no checkout Stripe.

## App da equipa (perfil colaborador)
Ecrã **Hoje** com o próximo trabalho (chamada, viatura, local, horários do dia, como chegar, ligar ao escritório, folha de processo e carga). Cada colaborador confirma a escala ("Confirmo que vi a escala"); se datas, local, horários ou chamada mudarem depois, aparece **Alterado** até voltar a confirmar. Sem valores monetários.

## Painel de superutilizador (/super)
Métricas e empresas em risco; saúde do sistema (erros, disco, cópias); "Gerir" por empresa: entrar como a empresa (sessão de suporte de 2 h, com barra visível e registo), prolongar teste, faturas Stripe, módulos desativados, limite de projetos, domínio próprio (`/api/public/host-company`), restaurar cópia diária e apagar dados (RGPD, 30 dias em quarentena em `deleted/`); avisos dentro da app; email em massa; pedidos de suporte (`SUPPORT_EMAIL` opcional para notificação); registo de ações do superutilizador.

## Transferências, disponibilidade, push e offline
- **Transferências** (Material → Transferências, plano Profissional+): entre armazéns internos, com guia de transporte em PDF; o stock sai da origem ao enviar e entra no destino ao receber (aceita diferenças).
- **Disponibilidade**: o colaborador marca dias indisponíveis na app (Hoje); a empresa vê-os como ausências e, por omissão, só se propõem colaboradores livres.
- **Push** (Web Push com chaves VAPID geradas no servidor, sem dependências): avisa quando o colaborador é escalado ou a escala muda, e botão "Notificar equipa na app" no projeto. Só aceita serviços push oficiais (FCM, Mozilla, Apple, Windows); `VAPID_SUBJECT` opcional.
- **Offline**: o service worker guarda a última leitura dos dados (apagada ao entrar/sair); as saídas/devoluções por QR e a confirmação de escala feitas sem rede ficam em fila e sincronizam sozinhas (com identificador para nunca se aplicarem duas vezes).
