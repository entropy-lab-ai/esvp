# ESVP Bundle v0 (`.esvp`)

Especificação inicial do bundle portátil do ESVP para export/import entre:

- App Lab Discovery
- `esvp-local`
- `esvp-server-reference`
- `esvp-control`
- times internos e compartilhamento público

Objetivo:

- empacotar uma captura/teste completa em um único arquivo
- preservar replay, transcript, rede, artifacts e contexto de projeto
- permitir import/export sem depender do produto privado
- separar claramente **formato aberto** de **assinatura oficial**

## Formato

- arquivo: `*.esvp`
- container físico: `zip`
- encoding interno: UTF-8
- caminhos internos: relativos, com `/`

Exemplo:

```text
checkout-login-2026-03-14.esvp
```

## Estrutura recomendada

```text
bundle/
  manifest.json
  project.json
  transcript.jsonl
  presentation/
    cover.png
    icon.png
    presentation.json
  meta/
    context.json
    capture.json
    provenance.json
  source/
    automation.flow.yaml
    playwright.spec.ts
  network/
    entries.json
    capture.json
    traces/
      001-http-trace.json
      002-har.json
  video/
    recording.mp4
  screenshots/
    001.png
    002.png
    003.png
  artifacts/
    001-ui-tree.json
    002-logcat.txt
    003-diagnostic-report.json
    004-crash-clip.mp4
  signatures/
    bundle.sig
    bundle.cert.json
```

Notas:

- `source/` pode conter apenas `automation.flow.yaml`, apenas `playwright.*`, ambos, ou nenhum
- `network/traces/` guarda os payloads brutos quando existirem
- `signatures/` é opcional
- `presentation/cover.png` é o asset visual canônico do bundle para cards, listagens e importadores
- quando houver `app icon` ou `favicon`, ele deve ser preferido como base para `presentation/cover.png`

## `manifest.json`

`manifest.json` é o índice canônico do bundle.

Campos mínimos:

```json
{
  "bundle_version": "0.1",
  "bundle_format": "esvp",
  "bundle_id": "esvp_01jqx9v3v0m3y0xk9j2w7r0n8a",
  "created_at": "2026-03-14T18:20:00.000Z",
  "producer": {
    "name": "AppLab Discovery",
    "version": "1.2.2"
  },
  "protocol": {
    "name": "ESVP",
    "version": "v0"
  },
  "entrypoints": {
    "project": "project.json",
    "transcript": "transcript.jsonl",
    "context": "meta/context.json",
    "presentation": "presentation/presentation.json"
  },
  "files": [
    {
      "path": "project.json",
      "kind": "project",
      "sha256": "..."
    },
    {
      "path": "transcript.jsonl",
      "kind": "transcript",
      "sha256": "..."
    }
  ],
  "signing": {
    "status": "unsigned"
  }
}
```

Campos opcionais úteis:

- `replay_entrypoint`
- `source_entrypoints`
- `session_ids`
- `platform`
- `app_id`
- `primary_video`
- `primary_trace`
- `primary_cover`
- `primary_icon`

Exemplo de campos opcionais de apresentação:

```json
{
  "primary_cover": "presentation/cover.png",
  "primary_icon": "presentation/icon.png"
}
```

## `project.json`

`project.json` representa o contexto funcional e editorial do projeto.

Ele **deve incluir** informações úteis para compartilhamento:

- nome
- plataforma
- status
- tags
- links de Jira / Notion / Figma
- `taskHubLinks`
- `taskRequirements`
- `taskTestMap`
- metadados de captura
- metadados de apresentação/capa

Ele **não deve incluir**:

- tokens
- cookies
- segredos de integração
- credenciais Jira/Notion/Drive
- variáveis de ambiente privadas
- headers sensíveis não redigidos

Shape recomendado:

```json
{
  "id": "proj_01jqx9w2a0j7v3x6mrq8n2k1zd",
  "name": "Checkout Login Regression",
  "source": "mobile-testing",
  "platform": "ios",
  "status": "analyzed",
  "created_at": "2026-03-14T18:10:00.000Z",
  "updated_at": "2026-03-14T18:22:00.000Z",
  "duration_seconds": 14.2,
  "frame_count": 8,
  "tags": ["checkout", "login", "regression"],
  "linked_jira_url": "https://company.atlassian.net/browse/APP-321",
  "linked_notion_url": "https://www.notion.so/company/checkout-notes",
  "linked_figma_url": "https://www.figma.com/design/abc123/Checkout",
  "task_hub_links": [
    {
      "id": "jira_app_321",
      "type": "jira",
      "url": "https://company.atlassian.net/browse/APP-321",
      "title": "APP-321",
      "status": "linked",
      "metadata": {
        "key": "APP-321"
      }
    }
  ],
  "task_requirements": [
    {
      "id": "req_login_error",
      "title": "Show error state on invalid login",
      "status": "derived"
    }
  ],
  "task_test_map": [
    {
      "id": "tm_login_invalid",
      "title": "Invalid credentials should render inline error",
      "checked": false
    }
  ],
  "capture": {
    "recording_type": "interactive",
    "device_name": "iPhone 16e",
    "device_id": "0AB7A8FA-E3F5-48DF-8B17-C058E771EB87",
    "app_id": "com.company.app",
    "locale": "pt-BR"
  },
  "presentation": {
    "cover_path": "presentation/cover.png",
    "icon_path": "presentation/icon.png",
    "source": "app_icon"
  },
  "analysis": {
    "ocr_text_available": true,
    "ai_summary_available": true
  }
}
```

### Regra de capa oficial

`presentation/cover.png` passa a ser o **asset visual oficial** do bundle `.esvp`.

Ordem recomendada de precedência:

1. app icon do aplicativo
2. favicon / site icon
3. frame/screenshot escolhido pelo produtor

`presentation/icon.png` é opcional e representa o ícone bruto quando fizer sentido preservá-lo além da capa composta.

`presentation/presentation.json` pode registrar:

```json
{
  "cover_path": "presentation/cover.png",
  "icon_path": "presentation/icon.png",
  "source": "app_icon",
  "label": "Application icon cover"
}
```

Valores sugeridos para `source`:

- `app_icon`
- `favicon`
- `frame`
- `manual`

## `transcript.jsonl`

Mantém o transcript canônico do ESVP.

- um evento por linha
- formato compatível com `protocols/esvp/v0/schema.json`
- pode representar execução `fake`, `adb`, `ios-sim` ou import de outras origens

## `meta/context.json`

Contexto operacional mínimo para replay e auditoria.

Exemplo:

```json
{
  "session_id": "sess_01jqx9y2d5h0m5nq0a1j3f8w6x",
  "replay_session_id": "sess_01jqxaa7ryq3t2w8d3h9m1s4v2",
  "executor": "ios-sim",
  "app_id": "com.company.app",
  "app_version": "2.14.0",
  "build_id": "21400",
  "platform": "ios",
  "os_version": "26.1",
  "device_name": "iPhone 16e",
  "device_id": "0AB7A8FA-E3F5-48DF-8B17-C058E771EB87",
  "locale": "pt-BR",
  "timezone": "America/Sao_Paulo",
  "started_at": "2026-03-14T18:10:00.000Z",
  "finished_at": "2026-03-14T18:10:14.000Z"
}
```

## `network/`

Estrutura recomendada:

- `entries.json`
  - lista normalizada de requests para UI/analysis
- `capture.json`
  - metadados do capture (`source`, `resourceTypes`, `managed_proxy`, `effective_profile`)
- `traces/`
  - payloads brutos (`http_trace`, `har`, etc.)

Campos importantes:

- `requestHeaders`
- `responseHeaders`
- `requestBodyPreview`
- `responseBodyPreview`
- `requestBodyBytes`
- `responseBodyBytes`

Regras:

- query values devem sair redigidos no material derivado de UI
- traces brutos podem existir, mas precisam respeitar a política de redaction do produtor

## `artifacts/`

Pode incluir:

- screenshots por checkpoint
- UI tree
- logs
- crash clip
- diagnostic reports
- symbolication inputs públicos

Cada artifact deve aparecer no `manifest.json` com:

- `path`
- `kind`
- `sha256`
- `bytes`
- `content_type`

## `presentation/`

Diretório reservado para assets de apresentação do bundle.

Arquivos recomendados:

- `presentation/cover.png`
  - capa visual oficial do bundle
- `presentation/icon.png`
  - ícone bruto do app/site quando houver
- `presentation/presentation.json`
  - metadados de apresentação

Uso esperado:

- cards de projeto
- preview em importadores
- galeria/listagem de bundles
- compartilhamento externo

Regra:

- produtores OSS podem gerar `cover.png` a partir de app icon, favicon ou frame
- importadores devem usar `presentation/cover.png` como thumbnail preferencial quando existir

## `source/`

Representa a origem editável do teste/captura.

Exemplos:

- `source/automation.flow.yaml`
- `source/playwright.spec.ts`
- `source/playwright.recording.json`

Regra:

- esse diretório guarda **fonte útil para replay/entendimento**
- não deve guardar segredos locais nem configs privadas do usuário

## Export

Um produtor OSS como o App Lab pode exportar `.esvp` se conseguir montar:

- `manifest.json`
- `project.json`
- `transcript.jsonl` ou transcript equivalente derivado
- artifacts conhecidos
- source conhecido
- metadados mínimos em `meta/context.json`

No App Lab:

- Web / Playwright:
  - `source/playwright.*`
  - `network/entries.json` do recorder web
- Mobile:
  - `source/automation.flow.yaml`
  - `network/entries.json` a partir do bridge ESVP quando existir

## Import

Um importador de `.esvp` deve:

1. abrir `manifest.json`
2. validar checksums disponíveis
3. ler `project.json`
4. restaurar transcript/artifacts/source/network
5. registrar o bundle como projeto importado, sem assumir que tudo é reexecutável

No App Lab, um import mínimo pode:

- criar projeto local
- anexar mídia/screenshots
- exibir timeline e rede
- mostrar source
- preservar links de Jira/Notion/Figma

## Assinatura

Assinatura **não faz parte do segredo do formato**.  
Ela é uma capacidade adicional do signer.

Modelo recomendado:

- OSS:
  - exporta `.esvp` unsigned
  - importa `.esvp`
  - verifica assinatura com chave pública
- `esvp-control`:
  - assina bundle
  - emite provenance
  - atesta origem oficial ou corporativa

Estados de assinatura:

- `unsigned`
- `signed-enterprise`
- `signed-official`
- `verification-failed`

Campos sugeridos em `signatures/bundle.cert.json`:

```json
{
  "signing_status": "signed-official",
  "signer": {
    "name": "Entropy Lab",
    "key_id": "entropy-prod-2026-01"
  },
  "signed_at": "2026-03-14T18:24:00.000Z",
  "manifest_sha256": "...",
  "signature_algorithm": "ed25519"
}
```

Regra crítica:

- chave privada de assinatura oficial **não entra** no App Lab open source
- App Lab só exporta unsigned ou bundles assinados com chave configurada explicitamente pelo operador

## Compatibilidade

`project.json` e `manifest.json` devem ser **aditivos**.

Importadores devem:

- ignorar campos desconhecidos
- tratar ausência de diretórios opcionais como válida
- aceitar bundle parcial sem `network/` ou sem `source/`

## Recorte v0 recomendado

Para a primeira implementação no App Lab + ESVP:

- exportar `.esvp` unsigned
- importar `.esvp`
- incluir:
  - `manifest.json`
  - `project.json`
  - `transcript.jsonl` quando existir
  - `presentation/cover.png` quando existir
  - `presentation/presentation.json` quando existir
  - `network/entries.json`
  - `network/capture.json`
  - `video/recording.mp4` quando existir
  - `screenshots/`
  - `source/automation.flow.yaml` ou `source/playwright.*`
  - `meta/context.json`
- deixar assinatura oficial para `esvp-control`

Esse recorte já é suficiente para:

- compartilhamento entre times
- upload/download público
- import/export entre App Lab e runtimes ESVP
- demonstração clara do valor visual do protocolo
