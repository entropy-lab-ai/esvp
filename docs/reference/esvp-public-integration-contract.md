# ESVP Public Integration Contract

ESVP = Entropy Session Virtualization Protocol.

Data: 14 de março de 2026, atualizado em 11 de dezembro de 2026 (transcript v1)  
Status: working contract para clientes open source (`App Lab`, MCPs, plugins, CLIs)

## Objetivo

Definir a superfície **pública e open source** que qualquer cliente pode consumir sem depender de código privado do `Entropy Lab`.

Este documento existe para travar a fronteira correta:

- `ESVP` = protocolo/contrato público
- `Entropy Lab` = produto/workspace/control-plane que pode ter partes privadas
- `App Lab Discovery` = cliente open source do protocolo, nunca espelho do produto privado

## Regra de fronteira

Pode ir para clientes open source:

- schema público do transcript
- actions públicas
- kinds públicos de artifact
- payloads JSON do servidor ESVP público
- exemplos de `curl`, CLI e MCP
- anexos de `network_trace`
- metadados de sessão e replay

Não pode ir para clientes open source:

- heurísticas privadas de scheduling
- regras internas de priorização/operação
- detalhes privados de observabilidade ou classificação que não forem publicados como spec
- código interno de produto/operação do `Entropy Lab`
- qualquer credencial, endpoint privado, política operacional ou lógica de produto não-open-source

## Superfícies públicas atuais

### 1. Transcript ESVP

Arquivos canônicos:

- `protocols/esvp/v1/README.md` (spec v1), `protocols/esvp/v1/schema.json`,
  `protocols/esvp/v1/canonical-json.md` e os vetores em `protocols/esvp/v1/vectors/`
- `protocols/esvp/v0/schema.json` (v0, ainda lido e validado)

Versões:

- **v1** (padrão do servidor de referência e formato do Kelvin): cada linha carrega a cadeia
  de hash `schemaVersion`, `id`, `sequence`, `previousHash`, `payloadHash`; linhas novas levam
  `canonicalization: "rfc8785"`. Linhas sem esse membro são o modo legado, com significado
  congelado, e continuam verificando. O vocabulário de eventos e de actions é aberto: clientes
  devem aceitar tipos e campos desconhecidos.
- **v0**: sem cadeia, cinco eventos, `additionalProperties: false`.

Eventos de sessão (v0 e v1):

- `session_started`
- `action`
- `checkpoint`
- `artifact`
- `session_finished`

Eventos do Kelvin (v1): `screen`, `action_selected`, `action_observed`, `action_failed`,
`stale_discard`, `finish_refused`, `answer_proposed`, `decision`, `decision_config`.

Actions públicas atuais (v1 aceita também `long_press`, `drag`, `menu`, `enter` e outras):

- `launch`
- `terminate`
- `openUrl`
- `tap`
- `type`
- `keyevent`
- `wait`
- `waitFor`
- `swipe`
- `scrollUntil`
- `back`
- `home`
- `screenshot`
- `getUITree`
- `screenrecord`
- `network.configure`
- `network.clear`

Artifact kinds públicos atuais:

- `screenshot`
- `ui_tree`
- `logcat`
- `video`
- `debug_asset`
- `network_profile`
- `network_trace`
- `kelvin_capsule`, `kelvin_capsule_signature` (pacote selado do executor `kelvin`; v1)

Verificação: `runtime/reference/v1.js` (`verifyTranscriptBytes`, `verifyCapsuleDir`) e a CLI
`runtime/reference/validate-cli.js` validam transcripts v0 e v1 e pastas de cápsula Kelvin
(`capsule.json` + `capsule.sig`).

### 2. ESVP Server HTTP

Endpoints públicos mínimos para clientes:

- `POST /sessions`
- `GET /sessions`
- `GET /sessions/:id`
- `POST /sessions/:id/actions`
- `POST /sessions/:id/checkpoint`
- `POST /sessions/:id/finish`
- `POST /sessions/:id/replay-run`
- `GET /sessions/:id/replay-consistency`
- `GET /sessions/:id/transcript`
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
- `GET /devices/adb`
- `GET /devices/ios-sim`

Esses endpoints agora têm uma implementação pública de referência em `esvp-server-reference/server.js`.

Observação importante:

- o control-plane do `Entropy Lab` (fora deste repositório) pode continuar expondo um superset
- clientes open source devem mirar o `esvp-server-reference`
- o protocolo é o contrato; o `Entropy Lab` é apenas uma implementação possível
- para modo embutido/local, clientes podem usar o runtime OSS `esvp-local`

### 3. Server entrypoint

Entrypoint público atual no repositório:

- `esvp-server-reference/cli.js`

## Contrato recomendado para clientes open source

### Sessão

Cliente cria sessão declarando:

- `executor`
- `deviceId`
- `meta`

Exemplo:

```json
{
  "executor": "ios-sim",
  "deviceId": "0AB7A8FA-E3F5-48DF-8B17-C058E771EB87",
  "meta": {
    "source": "applab-discovery",
    "case_id": "CX-123",
    "customer_ref": "user-42",
    "appId": "com.example.ios"
  }
}
```

### Rede

O contrato público separa três coisas:

1. `network_profile`
   Declara a intenção de rede da sessão.

2. `managed_proxy`
   Quando `capture.mode=esvp-managed-proxy`, o servidor público pode provisionar um proxy HTTP efêmero por sessão e devolver o endpoint em `GET /sessions/:id/network`.

3. `network_trace`
   Anexa o tráfego capturado por uma ferramenta externa ou drenado automaticamente pelo proxy gerenciado do ESVP.

Isso é importante porque o App Lab pode capturar/simular rede sem precisar incorporar código privado do Entropy.

Exemplo de profile com proxy externo:

```json
{
  "profile": "applab-proxy",
  "label": "applab-proxy",
  "proxy": {
    "host": "127.0.0.1",
    "port": 8080
  },
  "capture": {
    "enabled": true,
    "mode": "external-proxy"
  }
}
```

Exemplo de profile com proxy gerenciado pelo ESVP:

```json
{
  "profile": "cx-managed-proxy",
  "label": "cx-managed-proxy",
  "capture": {
    "enabled": true,
    "mode": "esvp-managed-proxy"
  },
  "fault_injection": {
    "status_code": 503,
    "body_patch": {
      "error": "Injected by ESVP"
    }
  }
}
```

Exemplo de trace:

```json
{
  "trace_kind": "http_trace",
  "label": "login-500",
  "source": "applab-discovery",
  "method": "POST",
  "url": "https://api.example.com/login",
  "status_code": 500,
  "payload": {
    "request": {
      "email": "cx@example.com"
    },
    "response": {
      "status": 500
    }
  }
}
```

Comportamento público atual do proxy gerenciado:

- `POST /sessions/:id/network/profile` pode subir um proxy HTTP efêmero por sessão
- `GET /sessions/:id/network` passa a expor `managed_proxy` e `effective_profile`
- `POST /sessions/:id/network/clear` e `POST /sessions/:id/finish` drenam automaticamente os requests capturados para `artifact kind=network_trace`
- faults públicos suportados hoje:
  - `delay_ms`
  - `timeout`
  - `offline_partial`
  - `status_code`
  - `body_patch`

Limites públicos atuais:

- o proxy de referência é HTTP/CONNECT pragmático
- não há MITM TLS completo no runtime OSS
- em `ios-sim`, o endpoint do proxy pode ser registrado no bundle, mas a aplicação do proxy ao Simulator ainda depende de configuração externa/App Lab

## Integração com App Lab Discovery

O `App Lab Discovery` deve integrar como **adapter fino**.

Responsabilidades aceitáveis do adapter:

- descobrir devices/simulators
- criar sessão ESVP
- enviar `actions`
- configurar `network profile`
- anexar `network trace`
- abrir transcript/artifacts
- iniciar replay

Responsabilidades que **não** devem migrar para o App Lab:

- reimplementar o `SessionManager`
- copiar executors do Entropy
- portar lógica privada de classificação/replay
- embutir regras internas não publicadas

### Mapeamento sugerido para App Lab

- `captureIOSSimulatorScreenshot` -> `network`/artifact auxiliar do próprio App Lab ou ação `screenshot`
- inferência local Ollama -> continua no App Lab
- sessão/replay/trace correlacionado -> ESVP

O App Lab deve ser cliente do ESVP, não fork do runtime.

## Compatibilidade

Versão atual do contrato:

- `ESVP v1` (transcript com cadeia de hash; v0 continua aceito)
- `HTTP working contract v0` (com as adições compatíveis de verificação e import)

Regras:

- adições compatíveis podem entrar sem quebrar clientes
- remoções/renomeações exigem nova versão
- campos desconhecidos devem ser ignorados por clientes open source

## Estado atual por backend

### `adb`

Hoje suporta:

- actions de UI
- `network.configure`
- `network.clear`
- proxy HTTP global por device
- online/offline via `svc`
- attach de `network_trace`
- proxy HTTP gerenciado por sessão via `capture.mode=esvp-managed-proxy`
- auto-drain de capture para `network_trace` em `network.clear` / `finish`

### `kelvin`

Hoje suporta (Android, pelo Kelvin CLI em `KELVIN_BIN`):

- `tap`/`long_press` por pixel, `type`, `swipe`/`drag`, `back`, `home`, `menu`, `enter`,
  `keyevent` (back/home/menu/enter), `launch`, `screenshot`, `getUITree`, `wait`, checkpoints
- cada sessão é um `kelvin run` selado; o pacote volta como artifact `kelvin_capsule`
- não suporta seletores, `waitFor`, `scrollUntil`, `openUrl`, `screenrecord` nem rede

### `ios-sim`

Hoje suporta:

- controle base via `simctl`
- `launch`, `terminate`, `openUrl`, `wait`, `screenshot`, `screenrecord`
- checkpoints visuais
- `network_profile` registrado no bundle
- attach de `network_trace`
- registro de `managed_proxy` / `effective_profile` no bundle quando o ESVP provisiona proxy por sessão
- reserva para asset canônico de apresentação no bundle (`presentation/cover.png`), preferindo `app icon` ou `favicon` quando o produtor conseguir derivá-los

## Regra prática para qualquer integração OSS futura

Antes de mover qualquer coisa para um cliente open source, a pergunta é:

`isso é contrato aberto do ESVP ou detalhe interno do Entropy Lab?`

Se for contrato aberto, pode sair.
Se for detalhe interno, fica fora.
