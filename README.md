# IMA Integração

Serviço Node.js 22+ independente. Crie o banco vazio **alma_integracao_db** no pgAdmin. Use esta pasta como raiz do serviço, copie .env.example para .env, preencha as variáveis e execute:

```sh
npm install
npm run db:migrate
npm start
```

A migração cria e atualiza as tabelas de impressões, eventos e auditoria. Abra a página inicial (`/`) e entre com `ADMIN_USER` e `ADMIN_PASSWORD`. O acesso é exclusivo do administrador configurado no ambiente. Após o login, o painel fica em `/admin`. A sessão expira após oito horas e pode ser encerrada no botão **Sair**. Publique o serviço atrás de HTTPS. O endpoint `/health` verifica a conexão. O painel tem abas para as duas conexões e permite filtrar por máquina, abrir os JSONs e correlacionar chamadas pelo ID da requisição. A auditoria guarda apenas campos conhecidos do protocolo e exclui os cabeçalhos, credenciais e campos livres. Chamadas anteriores à migração não têm JSON registrado.

## Protocolo da perfiladeira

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
