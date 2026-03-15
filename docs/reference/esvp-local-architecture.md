# ESVP Local vs Entropy Lab

Data: 14 de março de 2026

## Objetivo

Definir o corte entre:

- `ESVP` como protocolo aberto
- `esvp-local` como runtime OSS embutível
- `Entropy Lab` como produto privado

## Camadas

### 1. `esvp-spec`

Open source.

Inclui:

- schema
- transcript
- actions
- artifact kinds
- exemplos
- validator

### 2. `esvp-local`

Open source.

É o runtime embutível para clientes como `App Lab`.

Inclui:

- sessão local
- transcript persistido
- artifacts
- replay básico
- executors OSS (`fake`, `adb`, `ios-sim`)
- `network_profile`
- `network_trace`
- proxy HTTP gerenciado por sessão para capture/fault injection no runtime OSS
- servidor HTTP local opcional

Não inclui:

- colaboração
- auth/RBAC/SSO
- indexação de incidentes
- observabilidade privada
- heurísticas de produto

### 3. `esvp-server-reference`

Open source.

É a forma HTTP oficial do `esvp-local`.

Uso:

- client local com runtime embutido
- client remoto apontando para um host compartilhado
- base de compatibilidade para terceiros

### 4. `Entropy Lab`

Privado.

Inclui:

- workspace web
- UX multiusuário
- links compartilháveis
- auth, RBAC, auditoria
- incident lookup e busca
- fleet/runners remotos
- proxy/fault injection avançado
- classificação, symbolication e diagnósticos privados

## Regra prática

Se o `App Lab` precisar disso para funcionar sozinho, então isso precisa ser aceitável como open source.

Se a feature é moat de produto, ela não entra no `App Lab`; ela fica no `Entropy Lab`.

## Modo de uso esperado do App Lab

### Modo local

- sem `ESVP_BASE_URL`
- o App Lab sobe `esvp-local` automaticamente
- uso single-user/local

### Modo remoto

- com `ESVP_BASE_URL`
- o App Lab fala com um `esvp-server-reference` ou outro servidor compatível
- uso de time, ambiente compartilhado ou integração corporativa

### Bridge atual no App Lab

- gravações mobile do App Lab já conseguem sincronizar `network_trace` do ESVP para o mesmo modelo `networkEntries` usado pelo recorder web
- isso permite reaproveitar as tabs segmentadas de requests/rotas no portal web sem criar UI paralela para mobile
- validação de replay via ESVP já pode ser acionada para gravações Android
- em `ios-sim`, o bridge de rede continua útil para observabilidade e screenshots
- o `esvp-local` já consegue provisionar `managed_proxy` por sessão, drenar requests automaticamente em `network.clear` / `finish` e aplicar faults HTTP básicos no runtime OSS
- a validação segue baseada em `score + checkpoints`; replay determinístico completo continua restrito ao executor `fake`

## Rede no `esvp-local`

### Modo externo

- o cliente informa `proxy.host/port`
- o runtime apenas persiste `network_profile`
- traces podem ser anexados manualmente por `POST /sessions/:id/network/trace`

### Modo gerenciado pelo ESVP

- o cliente envia `capture.mode=esvp-managed-proxy`
- o `esvp-local` provisiona um proxy HTTP efêmero por sessão
- o endpoint efetivo aparece em `GET /sessions/:id/network` como `managed_proxy`
- `network.clear` e `finish` drenam automaticamente as entradas capturadas para `artifact kind=network_trace`
- faults públicos suportados hoje:
  - `delay_ms`
  - `timeout`
  - `offline_partial`
  - `status_code`
  - `body_patch`

Limites atuais:

- sem MITM TLS completo no runtime OSS
- `adb` já pode aplicar o proxy efetivo no device/emulator
- `ios-sim` registra o endpoint no bundle, mas a aplicação do proxy ao Simulator ainda depende de configuração externa/App Lab

## Decisão atual

- `App Lab` deve preferir `esvp-local`
- `ESVP_BASE_URL` vira override para modo remoto
- `Entropy Lab` deixa de ser dependência conceitual do App Lab
