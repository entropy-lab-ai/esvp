# ESVP Server Reference

Servidor HTTP de referência para o contrato público do ESVP.

Pacote npm planejado:

- `@entropylab/esvp-local`

Objetivo:

- ser a implementação open source e segura do contrato público;
- servir como alvo estável para `App Lab`, MCPs, plugins e outros clientes OSS;
- manter a fronteira clara entre `ESVP` e `Entropy Lab`.

## O que entra aqui

- sessões
- transcript
- artifacts
- replay
- devices `adb` e `ios-sim`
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
node esvp-server-reference/cli.js
```

## Segurança básica incluída

- `Authorization: Bearer <token>` ou header `x-esvp-token` opcional
- CORS por allowlist opcional
- limite de body configurável (`ESVP_SERVER_MAX_BODY_BYTES`)
- headers HTTP básicos de hardening
- artifacts servidos com proteção contra path traversal

## Persistência

- transcript em `transcript.jsonl`
- resumo público da sessão em `session.json`
- bootstrap automático das sessões persistidas ao iniciar

Sessões não finalizadas são restauradas como `status=interrupted` e ficam em modo somente leitura.

## Endpoints públicos

- `GET /health`
- `GET /sessions`
- `POST /sessions`
- `GET /sessions/:id`
- `POST /sessions/:id/actions`
- `POST /sessions/:id/checkpoint`
- `POST /sessions/:id/finish`
- `GET /sessions/:id/transcript`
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

## Arquitetura

- `esvp-server-reference/`
  implementação pública do contrato
- `control-plane/`
  implementação e superfície do `Entropy Lab`, que pode ter features privadas e de produto
- `web-console/`
  cliente visual técnico do `Entropy Lab`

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

Smoke oficial:

```bash
npm run network:proxy:smoke
```
