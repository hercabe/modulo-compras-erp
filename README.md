# Módulo de Compras · ERP didáctico (demo ficticia)

Next.js 16 + Supabase. Este README cubre **solo la capa de datos** (prompt 1). Pantallas, agentes reales y Gmail quedan para el prompt 2.
Contrato completo (diagramas, diccionario, estados, RPC, permisos, `agent_runs`): [docs/erp-data-contract.md](docs/erp-data-contract.md).

## Estado

| | Qué |
|---|---|
| **Escrito** | 18 migraciones en `supabase/migrations/` (39 tablas `pwa_erp_*`, 3 vistas, 51 RPC públicas, esquema privado `pwa_erp_private`), seed didáctico idempotente (RPC), scripts de seed/importación/tipos, tipos TS generados, 29 pruebas de integridad, documentación. |
| **Ejecutado** | Todo sobre **PostgreSQL 17 local embebido** (con roles y `auth` simulados como en Supabase): migraciones aplicadas sin errores, `npm run test:db` 29/29 OK, importación del Excel real (9.447 filas) en una base local, `tsc` y `eslint` sin errores. |
| **Pendiente** | **Nada se aplicó al proyecto Supabase remoto** (`umxsiypamzvquqnjorzv`): no hay credenciales de base ni clave secreta en el entorno (la clave publicable no permite inspeccionar ni modificar el esquema). Tampoco se inspeccionó ni se borró ninguna tabla existente allí. Ver "Aplicar en Supabase". |

## Requisitos

- Node 20+ y npm. `npm install` (incluye `embedded-postgres` para las pruebas; no necesita Docker).
- `.env.local` (no versionado), basado en `.env.example`:
  - `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`: navegador.
  - `SUPABASE_SECRET_KEY`: **solo servidor** (scripts y futuro trabajador). Nunca `NEXT_PUBLIC_`.
  - `PWA_ERP_PG_URL` (opcional): conexión Postgres directa para los scripts.

## Comandos

```bash
npm install
npm run test:db     # levanta Postgres 17 local, aplica migraciones y corre las pruebas de integridad
npm run db:types    # regenera src/lib/erp/database.types.ts desde las migraciones
npx tsc --noEmit && npx eslint src scripts tests
```

## Aplicar en Supabase (pendiente; hacerlo en un proyecto exclusivo de la demo)

1. Verificar que el proyecto es de desarrollo/demo. Las migraciones **no borran nada**: solo crean objetos con prefijo `pwa_erp_`. Si ya existen tablas `pwa_erp_*` de un intento anterior, decidir explícitamente qué hacer antes de aplicar.
2. Enlazar y aplicar (la CLI pide la contraseña de la base; no se guarda en el repo):
   ```bash
   npx supabase init            # solo si no existe supabase/config.toml
   npx supabase link --project-ref umxsiypamzvquqnjorzv
   npx supabase db push --dry-run
   npx supabase db push
   ```
   Alternativa sin CLI: pegar cada archivo, en orden, en el SQL Editor.
3. Auth → desactivar "Allow new users to sign up". Crear el usuario docente (Auth → Users → Add user).
4. SQL Editor (rol administrador):
   ```sql
   select pwa_erp_private.admin_set_owner('<uuid-del-docente>');
   select public.pwa_erp_seed_demo_scenario(current_date, 'DEMO-COMPRAS', false);
   ```
5. Tipos contra la base remota (opcional, para contrastar): `npx supabase gen types typescript --project-id umxsiypamzvquqnjorzv --schema public`.

## Seed y reinicio

```bash
npm run db:seed -- --date=2026-12-16            # crea/actualiza el escenario DEMO-COMPRAS (idempotente)
npm run db:seed -- --date=2026-12-16 --reset    # reinicia SOLO ese escenario semilla
# contra Postgres directo: agregar --pg-url=postgres://...
```
El reinicio nunca toca escenarios importados, otros escenarios ni Gmail (informa cuántos borradores de Gmail quedaron sin tocar).

## Importar el Excel histórico

El archivo **no se versiona** (`*.xlsx`/`*.csv` en `.gitignore`). Crear antes el escenario destino (SQL Editor):
```sql
insert into public.pwa_erp_scenarios (code, name, origin) values ('IMPORT-HIST', 'Histórico importado', 'import');
```
```bash
npm run db:import -- --file="$HOME/Downloads/00_cotizaciones_consolidado.xlsx" --scenario=IMPORT-HIST --dry-run
npm run db:import -- --file="$HOME/Downloads/00_cotizaciones_consolidado.xlsx" --scenario=IMPORT-HIST
```
Todas las filas quedan en staging; solo ARS + rubros de bienes confirmados quedan elegibles. Luego, en SQL o desde la futura UI: `pwa_erp_import_confirm_default_categories`, `pwa_erp_import_set_category` (p. ej. "Limpieza"), `pwa_erp_import_resolve_revision` y `pwa_erp_import_promote_rfq` (asistente que arma un RFQ simulado). Reimportar el mismo archivo no duplica.

## Seguridad

- RLS en todas las tablas; `anon` sin acceso; otro usuario autenticado ve 0 filas; solo el docente opera.
- Escrituras de negocio solo por RPC transaccionales; los triggers bloquean atajos directos.
- Sin secretos en tablas públicas ni en migraciones. El token OAuth de Gmail irá cifrado en `pwa_erp_private.gmail_credentials` (sin acceso por Data API). La app solo crea borradores; nunca envía.
- Proveedores `PRxxxx` del Excel: solo código histórico, sin nombre, ubicación ni email inventados. Proveedores de demo: "(ficticio)" con `@example.com`.
