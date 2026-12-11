# ESVP Server Reference

Servidor HTTP de referência para o contrato público do ESVP (Entropy Session Virtualization Protocol).

Pacote npm planejado:

- `@entropylab/esvp-local`

Objetivo:

- ser a implementação open source e segura do contrato público;
- servir como alvo estável para `App Lab`, MCPs, plugins e outros clientes OSS;
- manter a fronteira clara entre `ESVP` e `Entropy Lab`.

## O que entra aqui

- sessões
- transcript ESVP v1 (cadeia de hash, `canonicalization: "rfc8785"`) ou v0
- verificação da cadeia do transcript, dos artifacts e das cápsulas Kelvin anexadas
- import de transcripts v1 (por exemplo de um pacote Kelvin), guardados byte a byte
- artifacts
- replay
- devices `adb` e `ios-sim`
- executor `kelvin` (Android pelo Kelvin CLI, com pacote selado)
- `network_profile`
- `network_trace`
- proxy HTTP gerenciado por sessão para capture/fault injection no contrato público

## O que não entra aqui

- portal/workspace do `Entropy Lab`
- auth/RBAC/SSO enterprise
- classificação privada de falhas
- debug assets privados
- symbolication privada
- features operacionais que não façam parte do contrato aberto

## Subir

Pelo root do repositório:

```bash
node esvp-server-reference/cli.js --host 127.0.0.1 --port 8787
```

Ou usando env vars:

```bash
export ESVP_SERVER_HOST=0.0.0.0
export ESVP_SERVER_PORT=8787
export ESVP_SERVER_ROOT_DIR=/data/esvp/runs
export ESVP_SERVER_API_TOKEN=change-me
export ESVP_SERVER_CORS_ORIGINS=http://localhost:3847,http://localhost:8788
export ESVP_MANAGED_PROXY_BIND_HOST=127.0.0.1
export ESVP_MANAGED_PROXY_ADVERTISE_HOST=10.0.2.2
export ESVP_TRANSCRIPT_VERSION=v1            # v1 (padrão) ou v0
export ESVP_TRUSTED_KEYS=/keys/kelvin-a.pub  # chaves aceitas ao verificar cápsulas (separadas por vírgula)
node esvp-server-reference/cli.js
```

Flags equivalentes: `--transcriptVersion v0|v1`, `--trustedKeys a.pub,b.pub`.

## Segurança básica incluída

- `Authorization: Bearer <token>` ou header `x-esvp-token` opcional
- CORS por allowlist opcional
- limite de body configurável (`ESVP_SERVER_MAX_BODY_BYTES`)
- headers HTTP básicos de hardening
- artifacts servidos com proteção contra path traversal

## Persistência

- transcript em `transcript.jsonl`: por padrão ESVP v1, cada linha com `schemaVersion`, `id`
  (UUID estável do evento), `sequence`, `previousHash`, `payloadHash` e
  `canonicalization: "rfc8785"` (a linha é a sua própria forma JCS; spec em
  `protocols/esvp/v1/README.md`). Com `ESVP_TRANSCRIPT_VERSION=v0` as linhas saem sem cadeia,
  como antes. Cada sessão mantém a versão com que foi criada.
- resumo público da sessão em `session.json`
- bootstrap automático das sessões persistidas ao iniciar

Sessões não finalizadas são restauradas como `status=interrupted` e ficam em modo somente leitura.
Transcripts importados (`POST /transcripts`) são imutáveis: o servidor nunca os reescreve.

## Endpoints públicos

- `GET /health`
- `GET /sessions`
- `POST /sessions`
- `GET /sessions/:id`
- `POST /sessions/:id/actions`
- `POST /sessions/:id/checkpoint`
- `POST /sessions/:id/finish`
- `GET /sessions/:id/transcript` (`?format=jsonl` devolve os bytes exatos do arquivo, que é onde a cadeia v1 é verificável; o JSON lista os payloads e `event_ids`)
- `GET /sessions/:id/verification`
- `POST /transcripts`
- `POST /verify/transcript`
- `POST /verify/capsule`
- `GET /sessions/:id/artifacts`
- `GET /sessions/:id/artifacts/:path`
- `GET /sessions/:id/network`
- `POST /sessions/:id/network/profile`
- `POST /sessions/:id/network/clear`
- `POST /sessions/:id/network/trace`
- `POST /sessions/:id/replay-run`
- `GET /sessions/:id/replay-consistency`
- `POST /sessions/:id/replay-validate`
- `GET /devices/adb`
- `GET /devices/ios-sim`

## Verificação (ESVP v1)

`GET /sessions/:id/verification` relê o transcript do disco e devolve:

- `transcript`: versão (`v1`/`v0`), modo (`rfc8785`/`legacy`), `chainHead`, número de eventos,
  completude (`not_started`, `not_terminated`, `session_id_mismatch`, `status_mismatch`) e erros
  de schema; ou o código de erro da cadeia (`payload_hash_mismatch`, `broken_link`,
  `sequence_not_dense`, `duplicate_key`, `chain_head_mismatch`, `event_count_mismatch`, ...).
  A completude entra no `ok`: o transcript tem que ser da sessão, com o veredito que o servidor
  gravou, e terminado (só uma sessão `running` pode estar sem `session_finished`);
- `anchor`: a âncora que o servidor guardou ao escrever (ou importar) o transcript, em memória
  e no `session.json`: SHA-256 dos bytes exatos, versão, `chain_head`, `event_count` e
  `session_id`. Erros: `transcript_digest_mismatch`, `version_mismatch` (por exemplo uma sessão
  v1 reescrita como v0), `event_count_mismatch` e `anchor_missing` (sessão gravada antes das
  âncoras: não fica `ok`). A cadeia sozinha não pega uma linha apagada, reordenada ou
  re-hasheada (o `payloadHash` não cobre o elo, README v1 seção 5.1); a âncora pega. Ela vale
  o que vale o diretório `runs/` do servidor: para evidência que sai do servidor, use uma
  cápsula selada;
- `artifacts`: cada artifact do transcript conferido por SHA-256 e tamanho no disco;
- `capsules`: cada cápsula anexada (`kind: kelvin_capsule`) verificada por completo: assinatura
  Ed25519 (`seal.status` `trusted` só para chaves de `ESVP_TRUSTED_KEYS`; com outra chave,
  `untrusted` e a integridade conferida pela própria chave do pacote, só para diagnóstico),
  digests de todos os arquivos, cadeia com âncoras `esvpChainHead`/`esvpEventCount`, perfil
  kelvin-cli (`report.json`) e schema;
- `ok`: transcript válido e completo, âncora conferida, artifacts íntegros e cada cápsula com
  `ok` (selo de chave confiável, integridade, schema e perfil). Uma cápsula selada por chave
  fora de `ESVP_TRUSTED_KEYS` deixa a sessão `ok: false`;
- `problems`: lista curta do que impediu o `ok`.

`POST /verify/transcript` verifica um transcript enviado sem guardar (200 válido, 422 inválido).
A sessão tem que estar completa (começada e terminada) e, quando o chamador manda
`session_id`/`status` (query ou corpo JSON), ser dessa sessão e desse veredito; qualquer lacuna
de completude devolve 422 com `error.code` `incomplete_session`.
`POST /transcripts` verifica e guarda um transcript byte a byte como sessão somente leitura
(201; 422 se não verificar). O corpo é o JSONL cru (`content-type: application/x-ndjson`,
`?session_id=` opcional) ou JSON `{"transcript": "<jsonl>", "session_id": "...", "meta": {...}}`.
Sem `session_id`, usa o `session_started.session_id` do transcript.

`POST /verify/capsule` verifica uma cápsula enviada sem guardar:
`{"files": {"capsule.json": "<base64>", "capsule.sig": "<base64>", "transcript.jsonl": "<base64>", ...}, "trusted_keys": ["<base64>"], "allow_untrusted": false}`
(200 válida, 422 inválida). As chaves de `trusted_keys` somam-se às de `ESVP_TRUSTED_KEYS`.

Linha de comando equivalente, para arquivos e pastas de cápsula:

```bash
node runtime/reference/validate-cli.js <transcript.jsonl | pasta-da-capsula> [--trusted-key k.pub] [--allow-untrusted]
```

## Executor `kelvin`

Roda as ações Android de uma sessão ESVP pelo Kelvin CLI. Uma sessão é um `kelvin run` selado:

1. `POST /sessions` com `{"executor":"kelvin","deviceId":"emulator-5554","meta":{"appId":"com.example.app","goal":"..."}}`
   escreve um journey de um passo e inicia
   `kelvin run --journey ... --package <appId> --output <run_dir>/kelvin --decision openai --decision-endpoint http://127.0.0.1:<porta>/v1 --decision-scale 1`.
   O executor é o "chooser" do Kelvin: um endpoint local compatível com OpenAI que segura cada
   pedido de decisão até chegar a próxima ação ESVP.
2. Cada ação vira uma ação do Kelvin, que executa, observa o efeito e registra no transcript
   dele: `tap {x,y}` e `long_press` (pixels), `type {text}`, `swipe {x1,y1,x2,y2}`,
   `{from,to}` ou `{direction}`, `drag`, `back`, `home`, `menu`, `enter`,
   `keyevent` (back/home/menu/enter), `launch {appId}`. `screenshot` devolve o frame que o
   Kelvin capturou, `getUITree` lê a janela com `kelvin inspect`, `wait {ms}` espera localmente.
   Seletores, `waitFor`, `scrollUntil`, `openUrl`, `screenrecord` e rede não são suportados
   (a ação falha com `UNSUPPORTED_ACTION`).
3. `POST /sessions/:id/finish` responde `terminate: success`; o Kelvin julga o fim, sela o
   pacote e sai. Uma ação que falha encerra o run com `terminate: fail` (também selado).
4. O pacote volta como artifacts `kelvin_capsule` (`kelvin/capsule.json`, com o resultado da
   verificação no `meta`: verificador de referência ESVP v1 e `kelvin verify`) e
   `kelvin_capsule_signature` (`kelvin/capsule.sig`). Os demais arquivos do pacote ficam em
   `GET /sessions/:id/artifacts/kelvin/<arquivo>`. A sessão só termina `finished` (e
   `session_finished.status` `ok`) quando o run passou, foi selado e a cápsula verificou nas
   duas checagens (referência com chave confiável e `kelvin verify`); senão termina `failed`
   com o motivo em `error`.

O endpoint de decisão (`127.0.0.1`, porta aleatória) exige `Authorization: Bearer <token>`,
um token aleatório por sessão que o executor passa ao Kelvin pela variável de ambiente
`ESVP_KELVIN_DECISION_KEY` (`--decision-key-env`), nunca na linha de comando; o Kelvin não grava
chaves no transcript. Um pedido sem o token recebe 401 e não substitui o pedido do Kelvin nem
planta um frame.

Variáveis: `KELVIN_BIN` (obrigatória), `KELVIN_TRUSTED_KEYS` (arquivos de chave pública
aceitos; padrão: a chave que `kelvin key` imprime, a da instalação que selou),
`KELVIN_DECISION_TIMEOUT_S` (600), `KELVIN_AGENT_BUDGET` (2 a 256, padrão 256: uma decisão do
Kelvin por ação de dispositivo, mais o fim), `KELVIN_START_TIMEOUT_MS` (180000),
`KELVIN_ACTION_TIMEOUT_MS` (60000). O Kelvin lê a própria chave de selagem
(`KELVIN_SEAL_DIR`); o executor nunca lê nem grava essa chave. `meta.kelvin` aceita
`clear_state: true`, `effects: "session"|"step"` e `settle_ms`.

Limites: no máximo 255 ações de dispositivo por sessão (orçamento do Kelvin) e o prazo do
passo do Kelvin (max(150 s, 15 s × orçamento)).

## Arquitetura

- `esvp-server-reference/`
  implementação pública do contrato
- o control-plane e o console do `Entropy Lab` ficam fora deste repositório e podem ter
  features privadas e de produto

O `App Lab` e outros clientes OSS devem falar com este servidor de referência, não com código privado do `Entropy Lab`.

## Backends públicos atuais

### `ios-sim`

- controle nativo via `xcrun simctl`
- `launch`, `terminate`, `openUrl`, `wait`, `screenshot`, `screenrecord`
- checkpoints visuais
- `network_profile` registrado no bundle
- pode receber endpoint de proxy gerenciado pelo ESVP no bundle, mas a aplicação no Simulator ainda depende de configuração externa/App Lab

### Rede gerenciada pelo ESVP

- `network.configure` pode subir um proxy HTTP gerenciado por sessão
- o endpoint aparece em `GET /sessions/:id/network` como `managed_proxy`
- `network.clear` e `finish` drenam automaticamente os requests capturados para `artifact kind=network_trace`
- faults públicos iniciais: `delay_ms`, `timeout`, `offline_partial`, `status_code`, `body_patch`

Limite atual:

- a validação continua sendo por `score + checkpoints`, não por replay determinístico completo
- a fidelidade visual estrita permanece métrica secundária, não critério principal
- o proxy público atual é HTTP/CONNECT pragmático; não faz MITM TLS completo

Testes (incluem o servidor, a verificação v1 e o executor `kelvin` com um Kelvin falso):

```bash
npm test
npm run protocol:check
```
