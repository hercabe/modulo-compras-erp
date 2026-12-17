# Módulo de Compras · ERP didáctico (demo ficticia)

App para talleres de Compras: el docente opera un ERP ficticio de bienes físicos (ARS, es-AR, hora de Buenos Aires) con 5 agentes de IA. Next.js 16.5 + Supabase + Vercel Workflow SDK + Claude (Anthropic) + Gmail (**solo borradores**).

- Contrato de datos (tablas, estados, RPC, permisos, runtime): [docs/erp-data-contract.md](docs/erp-data-contract.md)
- Guías de práctica (5 recorridos de 20 min): [docs/practicas.md](docs/practicas.md)
- Configurar Google Cloud para Gmail: [docs/google-cloud-gmail.md](docs/google-cloud-gmail.md)

## Qué hay

| Ruta | Para qué |
|---|---|
| `/erp` | Tablero. Al entrar revisa vencidos (comparativas y ejecuciones pendientes de despacho), de forma idempotente. |
| `/solicitar-compra` | Requisición con renglones técnicos (borrador / enviar). Enviar dispara la búsqueda de proveedores. |
| `/erp/requisiciones` | Listado, detalle, revisión por renglón (nueva versión → nueva búsqueda), cancelación. |
| `/agentes/proveedores` | Agente 1: candidatos reales CABA/GBA con evidencia de páginas oficiales; aprobación por renglón. |
| `/agentes/cotizaciones` | Agente 2: RFQ y un correo por proveedor; borrador en Gmail; envío simulado o confirmado a mano. |
| `/agentes/planificacion` | Agente 3: agrupaciones compatibles con filtros; aprobar, rechazar, ajustar, convertir en RFQ. |
| `/agentes/entregas` | Agente 4: reclamo solo del saldo pendiente de OC atrasadas, un correo por proveedor. |
| `/agentes/comparativas` | Agente 5: matriz numérica determinística + comentario de IA (máx. 5 puntos, sin ganador global). |
| `/erp/ofertas` | Carga manual de ofertas e importación del Excel (staging + asistente de promoción). |
| `/erp/ordenes-compra` | Adjudicación por renglón, recepciones parciales, anulación. |
| `/configuracion` | Escenarios (seed/reinicio), reloj de negocio, límites de búsqueda y territorio, conexión Gmail, estado de integraciones. |

## Requisitos

- Node 20+ (las pruebas unitarias usan *type stripping*: Node 23.6+), npm.
- Proyecto Supabase con las migraciones aplicadas (ver abajo) y un usuario docente.
- Para IA real: clave de Anthropic. Para Gmail: cliente OAuth de Google Cloud.

## Variables de entorno

Todo va en `.env.local` (no versionado; cada sección indica dónde obtener el valor). En Vercel, cargar las mismas variables. **Nunca** pegar secretos en issues, chats ni commits.

| Variable | Dónde | Obligatoria | Uso |
|---|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | navegador + servidor | sí | Sesión del docente (RLS). Las únicas `NEXT_PUBLIC_`. |
| `SUPABASE_SECRET_KEY` | solo servidor | para agentes y Gmail | Runtime de agentes (claim/lease/publicación) y credenciales Gmail. Sin ella la app funciona pero las ejecuciones quedan "sin despachar" con el motivo visible. |
| `APP_BASE_URL` | servidor | recomendada | URL pública para el redirect OAuth. |
| `APP_SIGNING_SECRET` | servidor | para Gmail | ≥ 32 caracteres; firma la cookie de estado OAuth. |
| `ERP_AI_MODE` | servidor | no | `real` (por defecto) u `offline`. |
| `ANTHROPIC_API_KEY` | servidor | modo real | Sin ella, los agentes fallan con "Falta configurar ANTHROPIC_API_KEY" (nunca pasan solos a fixtures). |
| `ERP_AI_MODEL`, `ERP_AI_EFFORT` | servidor | no | Por defecto `claude-opus-5-5` y `medium`. |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | servidor | para Gmail | Cliente OAuth "Aplicación web". |
| `GOOGLE_OAUTH_REDIRECT_URI` | servidor | no | Por defecto `<APP_BASE_URL>/api/gmail/callback`. |
| `GMAIL_TOKEN_ENCRYPTION_KEY`, `GMAIL_TOKEN_ENCRYPTION_KEY_ID` | servidor | para Gmail | 32 bytes base64 (AES-256-GCM) e id de clave (`k1`). |
| `CRON_SECRET` | servidor | no | Habilita `GET /api/cron/sweep`. Sin ella esa ruta responde 404. |
| `PWA_ERP_PG_URL` | scripts | no | Conexión Postgres directa para seed/importación por CLI. |

Generar secretos localmente (no compartir la salida):

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"   # GMAIL_TOKEN_ENCRYPTION_KEY
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))" # APP_SIGNING_SECRET y CRON_SECRET
```

## Comandos

```bash
npm install
npm run dev          # http://localhost:3000 (Workflow usa el "Local World" en .workflow-data/)
npm run build        # incluye la compilación de workflows
npm run typecheck    # tsc --noEmit
npm run lint         # eslint
npm run test:unit    # agentes, evidencia, formatos, guardas de seguridad (sin red)
npm run test:db      # Postgres 17 embebido: migraciones + integridad + runtime (sin Docker)
npm test             # unit + db
npm run db:types     # regenera src/lib/erp/database.types.ts desde las migraciones
npm run db:seed -- --date=2026-12-16 [--reset]
npm run db:import -- --file=<ruta.xlsx> --scenario=IMPORT-HIST [--dry-run]
npx workflow inspect runs   # ejecuciones durables locales
```

## Supabase

1. Aplicar las migraciones pendientes (incluye `20261217120100_pwa_erp_runtime.sql`, del runtime de la app). Verificar primero que la CLI apunta al proyecto correcto:
   ```bash
   npx supabase link --project-ref umxsiypamzvquqnjorzv
   npx supabase db push --remote --dry-run   # debe listar solo las migraciones nuevas
   npx supabase db push --remote
   ```
2. Auth → Sign In / Providers → desactivar **Allow new users to sign up**. Crear el usuario docente en Auth → Users.
3. Si aún no se hizo: `select pwa_erp_private.admin_set_owner('<uuid-del-docente>');` en el SQL Editor.
4. Entrar a la app → `/configuracion` → "Cargar / seleccionar demo DEMO-COMPRAS" (o `npm run db:seed`).

Solo el docente (owner) ve y opera datos: otro usuario autenticado ve 0 filas y no puede ejecutar acciones.

## Deploy en Vercel (proyecto existente)

1. Settings → Environment Variables:
   - Marcar **Enable access to System Environment Variables**. **Es indispensable**: Workflow detecta Vercel por `VERCEL_DEPLOYMENT_ID`; sin ese permiso cae al Local World y todas las ejecuciones fallan (sistema de archivos de solo lectura).
   - Cargar las variables de la tabla anterior (Production y, si se usa, Preview). `APP_BASE_URL` = dominio de producción.
2. Settings → Functions: Fluid Compute activado (por defecto). En Hobby la duración máxima por función es **300 s**; cada paso de agente está acotado por debajo de eso (cada turno de búsqueda: 240 s; la búsqueda se parte en hasta 4 turnos durables). La subida del Excel usa `maxDuration = 120`.
3. `vercel deploy` (o push a la rama conectada). No requiere configuración extra de Workflow: usa el Vercel World y las ejecuciones se ven en el dashboard del proyecto (pestaña de Workflows/Observability) o con `vc workflow inspect runs`.
4. En Google Cloud, agregar `https://<dominio>/api/gmail/callback` como URI de redirección autorizado.

### Latencia y recuperación sin cron

- Cada acción que dispara un agente registra la ejecución en la base (outbox) **y** la despacha en el mismo request. Si el despacho falla, la ejecución queda "sin despachar" con el motivo.
- La pantalla consulta `/api/runs/<id>` cada 2,5 s y se pausa con la pestaña oculta; el trabajo sigue en el servidor aunque se cierre la pestaña.
- Recuperación sin cron: al entrar a `/erp` se hace un barrido idempotente (comparativas vencidas, ejecuciones sin despachar o con lease vencido, borradores de Gmail colgados). También: botón "Revisar vencidos" y botones "Reintentar" / "Reintentar inicio" en cada ejecución.
- Cron opcional: con `CRON_SECRET` cargado, crear `vercel.json` con `{"crons":[{"path":"/api/cron/sweep","schedule":"0 11 * * *"}]}` (Vercel envía `Authorization: Bearer <CRON_SECRET>`). En Hobby solo se permite **una vez por día**, por eso la app no depende de él.
- Latencias típicas (orientativas, no medidas en este entorno): búsqueda de proveedores 1–4 min; planificación, correos y comentario de comparativa 10–40 s; borrador en Gmail 1–3 s.

## Costos (orientativos)

| Servicio | Precio de referencia | Uso por práctica |
|---|---|---|
| Claude Opus 5.5 | USD 4 / 1M tokens de entrada, USD 20 / 1M de salida | Búsqueda: decenas a pocos cientos de miles de tokens (páginas leídas) → ≈ USD 0,5–2 por requisición. Correos/comparativa/plan: ≈ USD 0,02–0,15 c/u. |
| Web search | USD 10 / 1.000 búsquedas | Máx. configurable (por defecto 8 por búsqueda) → ≤ USD 0,08. Web fetch no tiene recargo aparte de los tokens. |
| Vercel (Hobby) / Workflow | Incluido con límites del plan | Verificar cuotas vigentes del plan. |
| Supabase (Free) | USD 0 | Suficiente para la demo. |
| Gmail API | Sin costo | Solo creación/lectura de borradores. |

Para practicar sin costo de IA: `ERP_AI_MODE=offline` (proveedores ficticios rotulados y plantillas; la UI lo indica en el encabezado y en cada ejecución).

## Seguridad (resumen)

- Owner-only en todas las páginas, acciones y APIs; aislamiento por escenario (cookie validada contra RLS).
- La clave secreta de Supabase se usa solo en el runtime del servidor, que valida el alcance (run, worker, lease, escenario) antes de actuar; nunca llega al navegador ni al modelo. Las herramientas del modelo son solo `web_search`/`web_fetch` (sin SQL, sin service role, sin envío).
- Gmail: scope `gmail.compose`, OAuth con `state` + PKCE, refresh token cifrado (AES-256-GCM) en `pwa_erp_private`, sin acceso por Data API. **Nunca** se llama `messages.send` ni `drafts.send` (hay una prueba que lo verifica). No se llama a Gmail al cargar páginas, en el seed ni en el build.
- URLs externas: solo `http(s)` a hosts públicos (protección SSRF); enlaces con `noopener noreferrer`.
- Proveedores `PRxxxx` del Excel: solo código histórico. Proveedores de demo: "(ficticio)" con `@example.com`.
- El Excel no se versiona ni se carga en cada render: se importa una vez a staging.

## Estado de verificación

Verificado localmente: `typecheck`, `lint`, `build`, pruebas unitarias y de base (Postgres embebido). **No** verificados en vivo: Gmail, Vercel, Anthropic ni la migración de runtime sobre el Supabase remoto.
