# IMA Integração

Serviço Node.js 22+ independente. Crie o banco vazio **alma_integracao_db** no pgAdmin. Use esta pasta como raiz do serviço, copie .env.example para .env, preencha as variáveis e execute:

```sh
npm install
npm run db:migrate
npm start
```

A migração cria e atualiza as tabelas de impressões, eventos e auditoria. Abra a página inicial (`/`) e entre com `ADMIN_USER` e `ADMIN_PASSWORD`. O acesso é exclusivo do administrador configurado no ambiente. Após o login, o painel fica em `/admin`. A sessão expira após oito horas e pode ser encerrada no botão **Sair**. Publique o serviço atrás de HTTPS. O endpoint `/health` verifica a conexão. O painel tem abas para as duas conexões e permite filtrar por máquina, abrir os JSONs e correlacionar chamadas pelo ID da requisição. A auditoria guarda apenas campos conhecidos do protocolo e exclui os cabeçalhos, credenciais e campos livres. Chamadas anteriores à migração não têm JSON registrado.

## Observabilidade e mapa

Em **Requisições**, filtre por UUID e por conflitos (`409`), limites (`429`) ou falhas (`5xx`). Em **Observabilidade**, compare o volume e a latência p95 de cada conexão, veja os eventos pendentes e consulte o uso e a espera no pool de conexões da instância que respondeu. As janelas do histórico vêm da auditoria gravada. Os dados da instância são instantâneos e o painel não gera carga de teste.

Em **Mapa de máquinas**, cadastre o UUID, o nome do cliente e as coordenadas manualmente. Um clique no mapa preenche latitude e longitude. Os dados do cadastro são guardados no banco da API e podem ser editados por UUID. O último contato corresponde à última chamada de entrada bem-sucedida registrada na auditoria. O mapa usa Leaflet e o mapa-base OpenStreetMap. A lista e o formulário podem ser usados quando o mapa-base estiver indisponível.

Inclua `admin-observability.js` no repositório e execute `npm run db:migrate` antes de iniciar a versão atualizada. O cadastro de localização é informativo. A atribuição de créditos por máquina deve ser implementada no webservice responsável pelas compras e pelo saldo.

## Protocolo da perfiladeira

### Aprovação pelo app Android

Para habilitar a exigência no servidor, defina `IMA_QR_REQUIRED_MACHINES` com os UUIDs das máquinas piloto, separados por vírgula. Os outros UUIDs mantêm o protocolo de autorização atual. O webservice oferece `GET /api/me/production-access` para a tela de máquinas, `POST /api/me/mobile-token` para emitir o token móvel e `GET /api/mobile/production-access/{machineId}` para validar o token e a titularidade da máquina.

1. Na abertura, o cliente da máquina chama `POST /v1/mobile-challenges` com `{"purpose":"session"}` e os mesmos cabeçalhos das rotas da máquina. Recebe `challengeId`, `expiresAt`, `qrSize` e `qrCells`. A matriz é um texto de zeros e uns em ordem de linhas, sem margem. Exiba uma margem branca de quatro módulos.
2. O app lê a carga `ima:approve:<challengeId>`, consulta `GET /v1/mobile/approvals/{id}` e, após confirmação, envia `POST /v1/mobile/approvals/{id}` com `latitude`, `longitude`, `accuracyMeters` e `capturedAt` em ISO 8601. Nessas duas rotas o app usa `Authorization: Bearer <token móvel do webservice>`, limitado à aprovação e com validade de cinco minutos. A API confirma a titularidade no webservice.
3. A máquina consulta `POST /v1/mobile-challenges/status` com `challengeId` e sua credencial. Quando `state` for `approved` e `sessionValidForSeconds` for positivo, libera o uso e guarda esse ID em memória. A leitura precisa ser confirmada em até três minutos. A sessão vale por até 12 horas e o simulador solicita outra ao reabrir.
4. Em cada lote, envie `{"requestedMeters":2.5,"sessionId":"<challengeId aprovado>"}` em `/v1/print-authorizations`. A API valida a sessão da mesma máquina e a disponibilidade de saldo para emitir o `printId`. Clientes anteriores ainda podem usar a aprovação de QR por lote, enviando `requestedMeters` ao criar o desafio e `challengeId` ao autorizar.

O painel mostra em azul a posição do telefone na última aprovação. As coordenadas ficam no banco da integração e os cabeçalhos de autenticação ficam fora da auditoria. O QR e a posição do celular fornecem evidências da aprovação, sem verificar proximidade física com a máquina.

Envie JSON com Content-Type application/json. Use Authorization Bearer com a chave cadastrada no webservice e x-machine-id com o UUID da máquina em cada chamada. Na autorização, machineId também pode ser enviado no JSON.

| Chamada POST | Corpo | Resultado |
| --- | --- | --- |
| /v1/print-authorizations | {"machineId":"UUID","requestedMeters":30.5} | authorized e printId quando aprovado |
| /v1/prints/{printId}/consumption | {"eventId":"evt-17","consumedMeters":1} | accepted e remainingMeters |
| /v1/prints/{printId}/close | {} | closed |

O consumo aceita até 1 metro por evento, com precisão de milímetro. Envie a fração final antes de encerrar. Em caso de timeout, reenvie o mesmo ID com o mesmo valor. O webservice existente recebe uma chave de idempotência derivada da impressão e do evento. A perfiladeira deve guardar os eventos sem confirmação e usar remainingMeters para avaliar o alerta de baixo saldo.

A API usa GET /api/machines/balance e POST /api/machines/consume do webservice existente e encaminha a credencial da máquina via x-machine-id e x-machine-key. A autorização inicial consulta o saldo. O webservice atual não oferece reserva de créditos entre máquinas e pode recusar um débito se o saldo compartilhado for consumido nesse intervalo. A política de bloqueio diante de falhas e saldo insuficiente durante o lote deve ser homologada no programa da perfiladeira.

## Simulação com os três serviços

Na raiz do projeto, configure o simulador com `ALMA_INTEGRATION_URL=http://localhost:3200`. Em outros servidores, use a URL HTTPS da API. A máquina deve estar atribuída a um cliente com créditos no webservice. Use a mesma credencial no simulador e configure opcionalmente `LOW_BALANCE_METERS=5` para ajustar o alerta.

Na raiz do projeto, execute `npm run db:agent` para adicionar o identificador de lote à tabela local. Reinicie o webservice, a API de integração e o simulador. Antes de trocar do modo direto para o intermediário, pare a impressão e sincronize quaisquer débitos antigos com o modo direto.

No simulador, carregue um lote de 2,5 metros e inicie. No painel da API, confira a autorização, dois eventos de 1 metro, a fração final de 0,5 metro e o encerramento. Compare o saldo com o extrato do cliente. Um lote acima do saldo deve ser recusado. Para conferir o alerta, use um saldo inicial que termine abaixo do limite configurado.
