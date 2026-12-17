# Contrato de datos · Módulo de Compras (demo didáctica)

Fuente de verdad: Supabase (PostgreSQL 17). Todo el esquema está en `supabase/migrations/` (18 migraciones versionadas, prefijo `pwa_erp_`). Este documento describe los nombres reales, las operaciones transaccionales, los permisos y el contrato que usará el prompt 2 (agentes, UI y Gmail).

- Zona horaria de negocio: `America/Argentina/Buenos_Aires`. Moneda operativa: solo ARS.
- Un único operador (el docente). Los solicitantes y las áreas son datos de negocio, no cuentas.
- La base **solo registra trabajo pendiente**. Ningún trigger ni función llama a IA, búsqueda web ni Gmail.

## 1. Convenciones

| Tema | Regla |
|---|---|
| Nombres | Tablas y RPC en `public` con prefijo `pwa_erp_`; vistas `pwa_erp_v_*`; helpers, credenciales y lógica interna en el esquema `pwa_erp_private` (no expuesto por la Data API). |
| Claves | `id uuid` interna + código legible separado (`number` `REQ-000001`, `RFQ-…`, `OC-…`, `REC-…`, `PLAN-…`, `MAIL-…`; o `code`). |
| Escenarios | Toda tabla de negocio tiene `scenario_id`; las FK son **compuestas** `(scenario_id, fk) → (scenario_id, id)`: una referencia a otro escenario es imposible. Un trigger impide cambiar `scenario_id`. |
| Unicidad | `UNIQUE (scenario_id, code/number)` y `UNIQUE (documento, line_no)`. |
| Numeración | `pwa_erp_doc_counters` con `INSERT … ON CONFLICT DO UPDATE … RETURNING`: fila bloqueada, nunca `MAX()+1`. |
| Versionado | `version integer` en tablas editables: el trigger la incrementa; el cliente filtra `.eq('version', v)` y las RPC reciben `p_expected_version` (error `40001` si no coincide). |
| Tiempos | `timestamptz` para vencimientos y eventos; `date` para fechas documentales. `created_at`/`updated_at` en todas las tablas. |
| Cantidades | `numeric(18,4) > 0`. Importes `numeric(20,4) >= 0`. Salidas monetarias redondeadas a 2 decimales **en SQL** (`round`) o con `decimal.js` (`src/lib/erp/money.ts`), nunca con floats de JS. |
| JSONB | Solo para snapshots, especificaciones variables (`specs`), criterios y evidencia breve, resultados validados y payloads crudos de importación. Los documentos son cabecera y renglones relacionales. |
| Escritura confiable | Las RPC son `SECURITY DEFINER` (`search_path = ''`). Los triggers distinguen escritura confiable por `current_user`: dentro de una RPC es el dueño de la función; una escritura directa del cliente llega como `authenticated`, que no puede falsificarse. |

## 2. Diagramas por subproceso

### 2.1 Configuración, maestros y escenarios

```mermaid
erDiagram
  pwa_erp_settings ||--|| auth_users : "owner_user_id"
  pwa_erp_scenarios }o--|| auth_users : "owner_id"
  pwa_erp_scenarios ||--o{ pwa_erp_areas : ""
  pwa_erp_areas ||--o{ pwa_erp_requesters : ""
  pwa_erp_scenarios ||--o{ pwa_erp_categories : ""
  pwa_erp_categories ||--o{ pwa_erp_catalog_items : ""
  pwa_erp_scenarios ||--o{ pwa_erp_suppliers : ""
  pwa_erp_suppliers ||--o{ pwa_erp_supplier_contacts : ""
  pwa_erp_suppliers ||--o{ pwa_erp_evidence : ""
```

### 2.2 Requisición → planificación → RFQ (cantidades)

```mermaid
erDiagram
  pwa_erp_requisitions ||--|{ pwa_erp_requisition_lines : "renglones"
  pwa_erp_purchase_plans ||--|{ pwa_erp_plan_groups : "grupos"
  pwa_erp_plan_groups ||--|{ pwa_erp_plan_group_lines : "cantidad propuesta"
  pwa_erp_plan_group_lines }o--|| pwa_erp_requisition_lines : ""
  pwa_erp_requisition_lines ||--o{ pwa_erp_requisition_allocations : "libro de cantidades"
  pwa_erp_requisition_allocations }o--o| pwa_erp_plan_group_lines : "kind=plan_group"
  pwa_erp_requisition_allocations }o--o| pwa_erp_rfq_lines : "kind=rfq_line"
  pwa_erp_requisition_allocations }o--o| pwa_erp_purchase_order_lines : "kind=po_line"
  pwa_erp_requisition_allocations }o--o| pwa_erp_requisition_allocations : "parent_allocation_id"
  pwa_erp_rfqs ||--|{ pwa_erp_rfq_lines : ""
```

### 2.3 Búsqueda y aprobación de proveedores

```mermaid
erDiagram
  pwa_erp_agent_runs ||--o{ pwa_erp_sourcing_candidates : "publica"
  pwa_erp_requisitions ||--o{ pwa_erp_sourcing_candidates : ""
  pwa_erp_suppliers ||--o{ pwa_erp_sourcing_candidates : ""
  pwa_erp_sourcing_candidates ||--|{ pwa_erp_sourcing_candidate_lines : "renglones que cubre"
  pwa_erp_sourcing_candidate_lines }o--|| pwa_erp_requisition_lines : ""
  pwa_erp_sourcing_candidates ||--o{ pwa_erp_evidence : "por criterio"
  pwa_erp_sourcing_candidate_lines ||--o{ pwa_erp_rfq_invitation_lines : "habilita"
```

### 2.4 RFQ, ofertas y comparativas

```mermaid
erDiagram
  pwa_erp_rfqs ||--|{ pwa_erp_rfq_invitations : ""
  pwa_erp_rfq_invitations ||--|{ pwa_erp_rfq_invitation_lines : ""
  pwa_erp_rfq_invitation_lines }o--|| pwa_erp_rfq_lines : ""
  pwa_erp_rfq_invitations ||--o{ pwa_erp_supplier_quotes : "revisiones"
  pwa_erp_supplier_quotes ||--o{ pwa_erp_quote_lines : ""
  pwa_erp_supplier_quotes ||--o{ pwa_erp_quote_charges : "flete, etc."
  pwa_erp_quote_lines }o--|| pwa_erp_rfq_lines : ""
  pwa_erp_rfqs ||--o{ pwa_erp_comparisons : "historial"
  pwa_erp_comparisons ||--|{ pwa_erp_comparison_lines : ""
```

### 2.5 Adjudicación, OC y recepciones

```mermaid
erDiagram
  pwa_erp_rfqs ||--o{ pwa_erp_purchase_orders : "adjudicación"
  pwa_erp_purchase_orders ||--|{ pwa_erp_purchase_order_lines : ""
  pwa_erp_purchase_order_lines }o--o| pwa_erp_quote_lines : "origen"
  pwa_erp_purchase_order_lines ||--o{ pwa_erp_requisition_allocations : "kind=po_line"
  pwa_erp_purchase_orders ||--o{ pwa_erp_receipts : ""
  pwa_erp_receipts ||--|{ pwa_erp_receipt_lines : ""
  pwa_erp_receipt_lines }o--|| pwa_erp_purchase_order_lines : ""
```

### 2.6 Ejecuciones, correos, importación y auditoría

```mermaid
erDiagram
  pwa_erp_agent_runs ||--o{ pwa_erp_agent_run_events : ""
  pwa_erp_agent_runs ||--o{ pwa_erp_mail_drafts : "redacta"
  pwa_erp_mail_drafts ||--|{ pwa_erp_draft_sources : ""
  pwa_erp_draft_sources }o--o| pwa_erp_rfq_invitations : "RFQ"
  pwa_erp_draft_sources }o--o| pwa_erp_purchase_order_lines : "reclamo"
  pwa_erp_import_batches ||--|{ pwa_erp_import_rows : "todas las filas"
  pwa_erp_import_rows }o--o| pwa_erp_quote_lines : "target_quote_line_id"
  pwa_erp_import_category_map }o--o| pwa_erp_categories : ""
  pwa_erp_scenarios ||--o{ pwa_erp_audit_events : ""
```

## 3. Diccionario de tablas

| Tabla | Propósito | Claves e índices relevantes |
|---|---|---|
| `pwa_erp_settings` | Fila única: `owner_user_id`, zona `CABA_GBA`, `allowed_jurisdictions` (CABA, GBA), `default_clock_mode`, límites de ejecuciones (`max_runs_per_hour`, `max_concurrent_runs`, `max_run_attempts`, `run_lease_seconds`) y `plan_reservation_days`. **Sin secretos.** | PK `id=true`; `owner_user_id` único |
| `pwa_erp_scenarios` | Escenarios de práctica. `origin` demo/import/manual, `seed_key` (solo semilla), `reference_date`, reloj `clock_mode` real/frozen/offset + anclas. | `code` único; `seed_key` único |
| `pwa_erp_doc_counters` | Numeración por escenario y tipo de documento. | PK `(scenario_id, doc_type)` |
| `pwa_erp_areas`, `pwa_erp_requesters` | Áreas (centro de costo) y solicitantes (contacto opcional). | `(scenario_id, code)` |
| `pwa_erp_categories` | Rubros con `kind` goods/services/ambiguous y confirmación. | `(scenario_id, code)`, `(scenario_id, name)` |
| `pwa_erp_catalog_items` | Artículos: `code`, `external_code`, descripción técnica, unidad, `specs`, `status` active/incomplete/inactive. `active` exige descripción ≥ 15 caracteres, unidad y rubro. | `(scenario_id, code)`, `(scenario_id, external_code)` |
| `pwa_erp_suppliers` | Proveedores con `origin` historical_code_only / fictional_demo / verified_real. Históricos: sin dirección, web, CUIT ni contactos (CHECK + trigger). Ficticios: nombre con "(ficticio)". Reales: evidencia obligatoria al activarse. | `(scenario_id, code)`, `(scenario_id, external_code)` |
| `pwa_erp_supplier_contacts` | Contactos. Ficticios solo `@example.com/.net/.org`; reales con `source_url`. | `(supplier_id, email)`; un primario activo |
| `pwa_erp_requisitions` | Cabecera: número, solicitante, área, centro de costo, destino, justificación, prioridad, estado, `submitted_at`, `requirements_version`, `submit_idempotency_key`. | `(scenario_id, number)`, `(scenario_id, submit_idempotency_key)`, por estado/solicitante/área |
| `pwa_erp_requisition_lines` | Renglones: artículo opcional, descripción técnica, cantidad, unidad, fecha requerida, lugar, `specs`, `requirements_version` (sube con cada cambio material). | `(requisition_id, line_no)` |
| `pwa_erp_purchase_plans` | Propuestas de planificación: `filters`, `data_cutoff_at`, `business_now`, `rationale`, estado, decisión y `reservation_expires_at`. | `(scenario_id, number)` |
| `pwa_erp_plan_groups`, `pwa_erp_plan_group_lines` | Grupos (razón, unidad) y cantidad propuesta por necesidad. Una necesidad puede repartirse entre grupos. | `(plan_id, group_no)`, `(group_id, requisition_line_id)` |
| `pwa_erp_requisition_allocations` | **Libro de cantidades** por necesidad: `kind` plan_group / rfq_line / po_line, `status` active/consumed/released, `parent_allocation_id`, `expires_at` (reservas de plan). Invariante: suma de activas vigentes ≤ cantidad del renglón. | índices por renglón, RFQ y OC; únicos parciales por origen |
| `pwa_erp_sourcing_candidates` | Candidato por requisición y versión de requisitos; estado, criterios breves, `is_current`. | único `(requisition_id, supplier_id)` vigente |
| `pwa_erp_sourcing_candidate_lines` | Renglones que el candidato puede cubrir: `technical_fit`, `zone_status`, aprobación (actor, fecha, `approved_requirements_version`), invalidación. | `(candidate_id, requisition_line_id)` |
| `pwa_erp_evidence` | URL, título, extracto (≤ 600), `retrieved_at`, criterio, `verified`. | por proveedor/criterio y candidato |
| `pwa_erp_rfqs` | Número, `revision`, asunto, condiciones, `deadline_at`, estado, origen (manual/plan/import/seed), plan/grupo, lote de importación, `sent_at`, `sent_confirmed_by`. | `(scenario_id, number)`, `(status, deadline_at)`, clave de creación |
| `pwa_erp_rfq_lines` | Descripción, especificaciones, cantidad, unidad, lugar y fecha **congelados**. | `(rfq_id, line_no)` |
| `pwa_erp_v_rfq_line_sources` (vista) | Equivale a `rfq_line_sources`: cada renglón de RFQ ↔ necesidades y cantidades, con grupo de plan de origen. | — |
| `pwa_erp_rfq_invitations`, `pwa_erp_rfq_invitation_lines` | Invitación por proveedor (revisión, contacto elegido, `selection_origin`) y renglones invitados con la línea de aprobación que la habilita. | `(rfq_id, supplier_id)`, `(invitation_id, rfq_line_id)` |
| `pwa_erp_supplier_quotes` | Revisiones de oferta: `received_at` (negocio, explícito), `loaded_at` (real), validez, condiciones de pago, `ARS`, origen manual/import/demo, `content_hash`, `is_late`, excepción del docente. | único vigente `(rfq_id, supplier_id)` |
| `pwa_erp_quote_lines` | Cantidad ofrecida (NULL = desconocida), unidad, precio, `price_basis` unit/line_total/unknown, descuento, `vat_treatment` net/gross/exempt/unknown, alícuota, entrega, alternativa técnica, fecha original, procedencia, `import_key`. | `(quote_id, rfq_line_id)`, `(scenario_id, import_key)` |
| `pwa_erp_quote_charges` | Costos comunes (flete, etc.) con `allocation_policy` none/by_line_value/by_quantity/equal. | por oferta |
| `pwa_erp_comparisons` | RFQ/revisión, `input_fingerprint`, `algorithm_version`, corte, hora de negocio, `result` (numérico), `ai_comment` (separado), `is_current`. | **único `(rfq_id, rfq_revision, input_fingerprint, algorithm_version)`** |
| `pwa_erp_comparison_lines` | Por renglón y proveedor: `outcome`, rango, cobertura, cantidad, neto, IVA, costos asignados, total comparable, diferencias, `amount_sources`, motivos. | `(comparison_id, rfq_line_id, supplier_id)` |
| `pwa_erp_purchase_orders`, `pwa_erp_purchase_order_lines` | OC por proveedor, origen award/seed/manual, actor de la adjudicación; renglones con cantidad, precio neto unitario, alícuota, `committed_date` y origen RFQ/oferta. | `(scenario_id, number)`, `(po_id, line_no)`, clave de adjudicación |
| `pwa_erp_receipts`, `pwa_erp_receipt_lines` | Recepciones con fecha; anulación (`voided`) en lugar de borrado. | `(receipt_id, po_line_id)`, clave de idempotencia |
| `pwa_erp_v_po_line_delivery` (vista) | Ordenado, recibido válido, pendiente, día de negocio, `delivery_state`, `is_overdue`, `days_overdue`. | — |
| `pwa_erp_v_requisition_line_availability` (vista) | Reservado por plan, en RFQ, ordenado y disponible por necesidad. | — |
| `pwa_erp_agent_runs`, `pwa_erp_agent_run_events` | Cola y bitácora de agentes (ver §7). | `(scenario_id, idempotency_key)` único; cola `(status, queued_at)` |
| `pwa_erp_mail_drafts`, `pwa_erp_draft_sources` | Borradores de correo y sus fuentes (invitaciones u OC reclamadas, con cantidades y fechas usadas). | `(scenario_id, idempotency_key)`, `gmail_draft_id` único, `reconciliation_marker` único |
| `pwa_erp_import_batches`, `pwa_erp_import_rows`, `pwa_erp_import_category_map` | Staging del Excel (ver §8). | `(scenario_id, file_sha256, sheet_name)`, `(batch_id, row_number)`, `(scenario_id, rubro)` |
| `pwa_erp_audit_events` | Acciones humanas y transiciones: actor, fecha real y de negocio, entidad, versión anterior/nueva, cambios. | por entidad y escenario |
| `pwa_erp_private.gmail_credentials` | Refresh token **cifrado por el servidor**; esquema no expuesto, RLS sin políticas, sin grants. | PK `owner_user_id` |

## 4. Estados

| Entidad | Estados y transiciones permitidas (trigger) |
|---|---|
| Requisición | `draft → submitted → in_sourcing → ready_for_rfq → partially_ordered → ordered → closed`; `cancelled` desde draft/submitted/in_sourcing/ready_for_rfq; `ready_for_rfq → in_sourcing` si cambian requisitos. El agente nunca aprueba ni adjudica. |
| Plan | `proposed → approved/rejected`; `approved → superseded` (al retirarlo libera reservas). |
| Candidato | `pending_review → approved/rejected/needs_information`. Renglón: `pending → approved/rejected/invalidated`. |
| RFQ | `draft → drafts_ready → sent_confirmed` (confirmación **manual** del docente); `draft → sent_simulated` (carga ficticia); `drafts_ready → draft` (nueva revisión); `sent_* → closed/cancelled`. Crear borradores Gmail **no** marca enviado. |
| Ejecución | `queued → running → waiting_review/succeeded/failed/superseded/needs_reconciliation`; `running → queued` (lease vencido con intentos); `failed → queued` (reintento manual). |
| Borrador de correo | `prepared → creating → created / failed / needs_reconciliation`; `failed → prepared/creating`; `needs_reconciliation → created/failed`; `prepared/failed/created → stale`. |
| OC | `open → partially_received → received`; `closed` (cierre corto); `cancelled`. |
| Recepción | `valid → voided` (nunca se borra). |
| Fila importada | `eligible / excluded / needs_mapping / error → imported`. |
| Resultado comparativo | `best`, `tie_best`, `comparable`, `partial_offer`, `not_quoted`, `insufficient_information`, `late_excluded`, `technical_alternative`. |

## 5. Operaciones transaccionales (RPC)

Todas validan actor y escenario (`assert_scenario`), usan `search_path = ''`, bloquean las filas afectadas y registran auditoría. "Docente" = solo el dueño autenticado (el trabajador con clave secreta **no** puede tomar decisiones humanas).

| RPC | Quién | Qué garantiza |
|---|---|---|
| `pwa_erp_submit_requisition(id, expected_version, idempotency_key)` | docente | Exige ≥ 1 renglón activo con descripción ≥ 15, cantidad, unidad y fecha; cierra la edición; crea **exactamente una** ejecución `sourcing` (`sourcing:<req>:v<n>`) con evento `dispatched`. Repetir con la misma clave devuelve la misma requisición y run (también con dos pestañas concurrentes). El borrador no dispara nada. |
| `pwa_erp_revise_requisition_line(line, expected_version, changes, reason)` | docente | Cambio material → nueva versión de requisitos, invalida aprobaciones de ese renglón, libera reservas de plan, `superseded` a búsquedas en curso y encola una nueva. Rechaza si hay RFQ/OC activos. |
| `pwa_erp_cancel_requisition` | docente | Libera reservas; rechaza si hay RFQ/OC activos. |
| `pwa_erp_approve_sourcing(candidate, expected_version, line_ids[], note)` | docente | Candidato vigente, versión de requisitos coincidente, técnico ≠ noncompliant, zona verificada con evidencia (o ficticio de demo), proveedor no histórico. Pasa la requisición a `ready_for_rfq` cuando todos los renglones tienen proveedor aprobado. |
| `pwa_erp_review_sourcing_candidate(candidate, version, 'rejected'|'needs_information', note)` | docente | |
| `pwa_erp_request_purchase_plan(scenario, filters, key)` | docente | Encola `purchase_planning` con el snapshot de necesidades disponibles. |
| `pwa_erp_approve_purchase_plan` / `pwa_erp_reject_purchase_plan` | docente | La aprobación **reserva** (asignaciones `plan_group` con vencimiento) con bloqueo por renglón; la propuesta no reserva. Rechazo o retiro libera. `pwa_erp_release_expired_reservations` libera vencidas (además, las vencidas no cuentan para el disponible). |
| `pwa_erp_create_rfq(scenario, payload, key)` | docente | Cada renglón suma sus necesidades (`rfq_line` allocations); unidad, artículo y especificaciones compatibles; necesidades con proveedor aprobado; invitaciones `sourcing_approval` verificadas contra la aprobación. Desde un grupo de plan consume la reserva (`parent_allocation_id`). |
| `pwa_erp_request_rfq_drafts`, `pwa_erp_mark_rfq_sent_simulated`, `pwa_erp_confirm_rfq_sent`, `pwa_erp_reopen_rfq`, `pwa_erp_cancel_rfq` | docente | Transiciones del RFQ; cancelar libera cantidades y deja borradores `stale`. |
| `pwa_erp_record_quote(rfq, supplier, payload)` | docente | Nueva revisión (la anterior se conserva); `received_at` obligatorio; misma oferta recargada no crea revisión; `is_late` calculado contra `deadline_at`. |
| `pwa_erp_grant_late_exception(quote, version, reason)` | docente | Registra la excepción (si no, la tardía queda excluida). |
| `pwa_erp_ensure_due_comparisons(scenario)` | docente o trabajador | RFQ `sent_simulated/sent_confirmed`, no cancelados, `deadline_at <= business_now`: crea tareas `comparison` idempotentes por huella de insumos. **No crea correos.** Dos llamadas (o dos pestañas) no duplican. |
| `pwa_erp_build_comparison(run, worker)` | trabajador | Recalcula la huella; si cambió → run `superseded`. Si no, inserta comparativa + renglones y cambia la vigente en la misma transacción (`ON CONFLICT` por la clave única). |
| `pwa_erp_set_comparison_comment(comparison, run, worker, text)` | trabajador | Comentario IA separado del resultado numérico. |
| `pwa_erp_preview_comparison(rfq)` | docente | Cálculo de solo lectura. |
| `pwa_erp_award(rfq, expected_version, awards, comparison, note, key)` | docente | Bloquea el RFQ y sus asignaciones; valida ofertas vigentes, no tardías sin excepción, información suficiente y cantidades ≤ solicitado/ofrecido; crea una OC por proveedor, sus renglones y asignaciones `po_line` ligadas a la necesidad de origen; libera lo no adjudicado; cierra el RFQ. Adjudicación parcial permitida. Clave idempotente. |
| `pwa_erp_record_receipt(po, date, lines, key, notes)` | docente | Bloquea la OC y cada renglón; rechaza sobre-recepción; idempotente. |
| `pwa_erp_void_receipt`, `pwa_erp_cancel_po_line` | docente | Anulación registrada; cancelación sin recepciones libera cantidades, con recepciones hace cierre corto. |
| `pwa_erp_request_follow_up(scenario, supplier)` | docente | Encola `delivery_follow_up` con los renglones atrasados del proveedor (puede agrupar varias OC). |
| `pwa_erp_set_scenario_clock`, `pwa_erp_business_now`, `pwa_erp_business_date` | docente | Reloj de negocio por escenario (no toca el reloj del sistema). |
| `pwa_erp_seed_demo_scenario(date, code, reset)`, `pwa_erp_reset_seed_scenario(id, date)` | docente o admin | Seed idempotente; reinicio **solo** de escenarios semilla. Nunca toca Gmail ni escenarios importados. |

**Concurrencia.** El invariante de cantidades se aplica en un trigger de `pwa_erp_requisition_allocations` que bloquea (`FOR UPDATE`) el renglón de la necesidad antes de sumar; las recepciones bloquean el renglón de OC. No depende de la UI ni de la RPC: también protege escrituras del trabajador o del administrador.

**Cálculo comparativo (`v1-neto-sin-iva`).** Se compara el neto sin IVA (crédito fiscal) más los costos comunes prorrateados según su política. `unit` → precio × cantidad ofrecida; `line_total` → precio; `gross` → neto = bruto / (1 + alícuota). Sin unidad, cantidad, base o tratamiento de IVA → `insufficient_information` (se muestra el precio original, sin ranking). Oferta parcial, alternativa y tardía sin excepción no se rankean. Empate = mismo total a 2 decimales. Los totales por proveedor son solo de sus propios renglones: nunca se suman ofertas de distintos proveedores como total de compra. No se adjudica automáticamente.

## 6. Permisos

| Rol | Acceso |
|---|---|
| `anon` | Ninguno: sin grants en tablas, vistas ni funciones del módulo. |
| `authenticated` distinto del dueño | Grants de lectura existen, pero RLS devuelve 0 filas y toda RPC falla en `assert_scenario` (`42501`). |
| Dueño (`pwa_erp_settings.owner_user_id`) | SELECT de su escenario. Escritura directa solo en maestros, requisiciones/renglones en borrador, asunto/condiciones/vencimiento de RFQ en borrador y asunto/cuerpo/destinatarios de correos aún no creados (grants por columna + triggers). Todo lo demás, por RPC. `WITH CHECK` = `USING` (no se puede mover a otro escenario ni cambiar propietario). |
| `service_role` (trabajador servidor) | SELECT y RPC. Cada RPC valida que el escenario pertenezca al dueño configurado. No puede aprobar, adjudicar ni confirmar envíos. La clave secreta nunca va al frontend ni a herramientas del modelo. |
| Administrador (SQL editor / psql) | Alta del dueño (`pwa_erp_private.admin_set_owner`), seed y mantenimiento. |

- RLS activo en **todas** las tablas del módulo. Vistas con `security_invoker = true`.
- Desde el 30/10/2026 Supabase no expone automáticamente tablas nuevas de `public`: los `GRANT` están explícitos en la migración 16.
- **Sin registro público**: desactivar "Allow new users to sign up" en Supabase Auth. Registrarse no otorga nada: el propietario solo se asigna por procedimiento administrativo.
- Gmail: alcance `https://www.googleapis.com/auth/gmail.compose` (el mínimo que permite crear borradores; técnicamente también permitiría enviar, por eso la app **nunca** invoca `messages.send` ni `drafts.send`). El refresh token se guarda cifrado (AES-256-GCM en el servidor, clave en variable de entorno) en `pwa_erp_private.gmail_credentials`, que no tiene grants ni políticas.

## 7. Contrato de `agent_runs`

Agentes: `sourcing` (búsqueda de proveedores reales CABA/GBA), `purchase_planning`, `rfq_drafting`, `comparison`, `delivery_follow_up`.

```
queued ──claim──▶ running ──publish_*──▶ waiting_review ──decisión docente──▶ succeeded
                     │                         └──(datos cambiaron)──▶ superseded
                     ├─ complete(failed, retryable) ─▶ queued (si quedan intentos)
                     ├─ complete(failed) ─▶ failed ──retry manual──▶ queued
                     └─ lease vencido ─▶ queued (o failed si no quedan intentos)
```

| Campo | Contenido |
|---|---|
| `agent`, `trigger_kind` | Agente; `automatic` (submit, comparativas vencidas) o `manual`. |
| `entity_type`, `entity_id`, `entity_version` | Requisición (versión de requisitos), RFQ (revisión), proveedor (reclamo), pedido de planificación. |
| `input_snapshot`, `input_hash` | Snapshot de insumos y su SHA-256. **Es lo único que el agente debe usar.** |
| `business_now` | Hora de negocio del escenario al encolar (el trabajador la recibe; no usa el reloj del sistema). |
| `idempotency_key` | Única por escenario (`sourcing:<id>:v<n>`, `comparison:<rfq>:r<rev>:<huella>:<algoritmo>`, `rfq_drafting:…`, `follow_up:…`, `plan:<clave>`). |
| `attempts`, `max_attempts`, `lease_owner`, `lease_expires_at`, `heartbeat_at`, `runtime_run_id` | Control de ejecución. |
| `provider`, `model` | Proveedor y modelo de IA usados (si aplica). |
| `error_code`, `error_message` | Error **saneado** (se redactan tokens/claves; máx. 1000). |
| `result_refs` | Referencias a resultados (`candidate_ids`, `purchase_plan_id`, `comparison_id`, `mail_draft_ids`). |

Protocolo del trabajador:

1. `pwa_erp_claim_agent_run(p_worker, p_agents[], p_scenario_id?)` → devuelve 0 o 1 run en `running` (`FOR UPDATE SKIP LOCKED`; respeta `max_concurrent_runs` y `max_runs_per_hour`; recupera leases vencidos).
2. Trabajo externo (IA, búsqueda, Gmail) **fuera** de la transacción. `pwa_erp_heartbeat_agent_run` cada < `run_lease_seconds`. `pwa_erp_add_run_event` para pasos y tiempos (nunca razonamiento privado, prompts con secretos ni tokens).
3. Publicar con la RPC del agente (`AGENT_PUBLISH_RPC` en `src/lib/erp/contracts.ts`). Todas recalculan el snapshot: si cambió, la ejecución queda `superseded` y nada se publica como vigente.
4. `pwa_erp_complete_agent_run(run, worker, status, result_refs, provider, model, error_code, error_message, retryable)`. `succeeded`/`waiting_review` con snapshot cambiado → `superseded`.

Gmail (solo borradores): `pwa_erp_begin_gmail_draft(draft, revision)` → `creating` + `reconciliation_marker` → el servidor llama `users.drafts.create` con cabecera `X-PWA-ERP-Draft: <marker>` → `pwa_erp_confirm_gmail_draft(draft, marker, draft_id, message_id, thread_id)` o `pwa_erp_fail_gmail_draft(draft, marker, 'not_created'|'uncertain', error)`. Ante `uncertain` (timeout, 5xx tras enviar) el estado es `needs_reconciliation`: **no reintentar**; buscar el marcador en Gmail y confirmar o fallar. `pwa_erp_flag_stuck_gmail_drafts` pasa a reconciliación los `creating` colgados. Cuando todas las invitaciones tienen borrador `created`, el RFQ pasa a `drafts_ready`; el envío lo confirma el docente con `pwa_erp_confirm_rfq_sent`.

## 8. Importación del Excel

Archivo de referencia: `00_cotizaciones_consolidado.xlsx`, hoja `Cotizaciones`, 9 columnas, 9.447 filas (ARS 7.642 · USD 1.515 · EUR 134 · BRL 156). **El archivo no se versiona.**

| Columna | Destino |
|---|---|
| Solicitud | `requisition_code` → `pwa_erp_requisitions.external_code` (al promover) |
| Fecha ingreso a Compras | `intake_date` (no es la fecha del RFQ) |
| Artículo / servicio | `item_code` → `pwa_erp_catalog_items.external_code` (queda `incomplete`) |
| Rubro | `rubro` → `pwa_erp_import_category_map` (goods/services/ambiguous) |
| Proveedor | `supplier_code` → proveedor `historical_code_only` (solo el código; sin datos inventados) |
| Fecha cotización | `quote_date` → `quote_lines.original_quote_date` (no es vencimiento) |
| Moneda cotizada | `currency_original` (sin conversión) |
| Precio en moneda cotizada | `price_original` (no se asume unitario ni total) |
| Observación | `observation` |

Reglas:
- Todas las filas quedan en `pwa_erp_import_rows` con `raw` (JSON original), campos parseados, `row_fingerprint` (SHA-256 del crudo) e `import_key` (SHA-256 normalizado, estable entre archivos).
- Estado por fila: moneda ≠ ARS → `excluded` (`moneda_no_ars:USD`…); rubro de servicios → `excluded`; ambiguo (`Limpieza`) o sin clasificar → `needs_mapping`; bienes sin confirmar → `needs_mapping` hasta `pwa_erp_import_confirm_default_categories`; misma Solicitud+Artículo+Proveedor con distinto contenido → `needs_mapping` hasta `pwa_erp_import_resolve_revision`; datos inválidos → `error`; misma fila ya importada en otro archivo → `excluded` (`duplicado_de_importacion_previa`).
- Mismo archivo (mismo SHA-256) → mismo lote, sin filas nuevas.
- `pwa_erp_import_promote_rfq(batch, payload, key)` (asistente): solo filas `eligible`; el docente define renglones (descripción técnica ≥ 15, cantidad, unidad), invitaciones implícitas por proveedor, `received_at` de negocio, base de precio, IVA y `deadline_at`/`sent_at`. Crea requisición(es), RFQ `sent_simulated`, invitaciones y ofertas `import` con procedencia. Lo desconocido queda NULL/`unknown` y la comparativa lo marca `insufficient_information`, mostrando el precio original sin ranking. `import_key` único en `quote_lines` impide duplicar ofertas.
- Resultado verificado localmente con el archivo real: 9.447 filas en staging; tras confirmar rubros, 6.936 elegibles, 2.471 excluidas (1.805 por moneda, 666 servicios ARS) y 40 `Limpieza` para revisión manual.

## 9. Seed didáctico

`pwa_erp_seed_demo_scenario(p_demo_date, 'DEMO-COMPRAS', p_reset)`. Reloj **congelado** en `p_demo_date 10:00` (Buenos Aires): los casos siguen valiendo semanas después. Para "mover" el tiempo: `pwa_erp_set_scenario_clock`.

- 3 áreas, 4 solicitantes "(ficticio/a)", 7 rubros de bienes, 8 artículos con especificación.
- 6 proveedores `fictional_demo` con contactos `@example.com` + 2 códigos históricos (PR0007, PR0012) sin datos.
- 12 requisiciones (1–3 renglones): 1 en borrador, 1 enviada sin búsqueda, 1 en búsqueda con 2 candidatos ficticios pendientes, 1 lista para RFQ con candidatos aprobados, 4 con RFQ y 4 con OC.
- RFQ vencidos (`sent_simulated`): tornillería (3 proveedores, **empate** en tuercas, una oferta con precio total bruto), cajas y film (**no cotizado**, **IVA desconocido**, **base desconocida**), pallets (**flete prorrateado** y **oferta tardía**). RFQ no vencido: aceite (vence en 5 días).
- OC: rodamientos **atrasada**, filtros **parcial** (4/10), tornillos **futura**, pallets **completa**.
- No crea `agent_runs` ni correos.

## 10. Tipos TypeScript

`src/lib/erp/database.types.ts` se **genera** con `npm run db:types` introspectando el esquema que producen las migraciones en PostgreSQL 17 local (no contra la base remota). Compatible con `createClient<Database>()`. Cuando el proyecto esté enlazado, puede contrastarse con `npx supabase gen types typescript --project-id <ref> --schema public`. Estados y payloads de agentes: `src/lib/erp/contracts.ts`. Dinero: `src/lib/erp/money.ts`.

## 11. Runtime de la app (migración `20261217120100_pwa_erp_runtime`)

Agrega, sin borrar nada:

| Objeto | Qué hace |
|---|---|
| `agent_runs.dispatch_status` (`pending`/`dispatched`/`failed`), `dispatched_at`, `dispatch_attempts`, `dispatch_error` | Outbox: la ejecución se registra en la transacción de negocio y el servidor la despacha después. |
| `pwa_erp_mark_run_dispatched`, `pwa_erp_mark_run_dispatch_failed` | Resultado del despacho (solo service role). |
| `pwa_erp_runs_needing_dispatch(scenario, limit)` | Ejecuciones `queued` sin despachar, con despacho fallido o con lease vencido: las redespacha el barrido. |
| `pwa_erp_claim_agent_run_by_id(run, worker, lease)` | Claim de **una** ejecución concreta (el workflow recibe el `run_id`). Respeta concurrencia/hora; si hay que esperar devuelve un motivo que el workflow trata como "reintentar luego". Dos despachos del mismo run → un solo trabajador. |
| `pwa_erp_run_status(run)` | Estado mínimo para que un paso decida no actuar. |
| `pwa_erp_request_follow_up_selection(supplier, po_line_ids[], new_revision)` | Reclamo de entregas sobre los renglones elegidos (solo saldo pendiente); el snapshot se revalida al publicar. |
| `pwa_erp_gmail_save/get/delete_credentials`, `pwa_erp_gmail_status` | Credencial Gmail cifrada en `pwa_erp_private.gmail_credentials`. Guardar/leer/borrar: solo service role. `status` (conectado, email, fecha) para el docente; nunca devuelve el token. |
| `pwa_erp_settings.sourcing_max_candidates/searches/fetches`, `territory` | Límites de búsqueda y zona, editables por el docente. Desde `20261218120000`, `territory.zone` es la zona de búsqueda en texto libre (p. ej. "Buenos Aires") que recibe la IA; `CABA`/`GBA` son alias opcionales que se suman al nomenclador interno (CABA + conurbano/AMBA) usado para verificar el domicilio. |
| Migración `20261218130000_pwa_erp_sourcing_simpler` | La aprobación de un renglón exige zona `verified` o `unverified` (antes solo `verified`); `out_of_scope` o proveedor con jurisdicción `other` sigue bloqueado. Hasta 20 candidatos; defaults 10 candidatos / 15 búsquedas / 25 lecturas. |
| Migración `20261218140000_pwa_erp_rfq_sync` | `pwa_erp_sync_rfq_invitations(rfq)` (docente, RFQ en borrador): completa el email de invitados sin contacto y suma a los proveedores aprobados después. `pwa_erp_request_rfq_drafts` completa emails antes de redactar (no suma proveedores) y falla con mensaje claro si ningún invitado tiene email. "Borradores listos" cuenta solo a los invitados con email. El agente redactor no vuelve a redactar a quien ya tiene borrador en Gmail. |
| `pwa_erp_suppliers.website_domain` (generada) | Deduplicación de proveedores reales por dominio. |
| Tipos de evento `runtime_dispatched`, `runtime_dispatch_failed`, `tool_call`, `warning` | Bitácora visible de cada ejecución. `pwa_erp_add_run_event` acepta `tool_call`/`warning` desde la migración `20261218120000`. |

Arquitectura (Next.js 16 + Vercel Workflow SDK):

```
acción del docente (server action, owner + escenario)
  └─ RPC de negocio ──▶ agent_runs (queued, dispatch_status=pending)   [misma transacción]
  └─ dispatchRun ──▶ start(agentRunWorkflow, [run_id]) ──▶ mark_run_dispatched
                           │  (si falla: mark_run_dispatch_failed; lo retoma el barrido)
agentRunWorkflow (durable; sigue aunque se cierre la pestaña)
  claimStep (claim_by_id; si hay que esperar: sleep 30 s, máx. 20 veces)
  └─ pasos con reintentos acotados: cada uno renueva el lease (heartbeat),
     usa SOLO input_snapshot, publica con la RPC del agente (revalida snapshot)
     y registra eventos. Error definitivo → failed con mensaje saneado.
gmailDraftWorkflow: begin_gmail_draft (UI) → drafts.create con marcador (0 reintentos)
  → confirm | fail(not_created) | uncertain → reconciliar a los 20 s y 2 min por marcador.
Barrido (/erp al entrar, "Revisar vencidos", cron opcional):
  ensure_due_comparisons → despachar nuevas → runs_needing_dispatch → flag_stuck_gmail_drafts(300 s)
UI: GET /api/runs/<id> cada 2,5 s (pausa con pestaña oculta); POST dispatch/retry/cancel.
```

Herramientas del modelo: solo `web_search`/`web_fetch` (Agente 1) o ninguna (resto). El modelo nunca recibe la clave de Supabase, SQL ni capacidad de envío. Salidas validadas con Zod; afirmaciones sin evidencia en páginas leídas quedan "sin confirmar"; emails solo si aparecen textualmente en una página oficial leída. Modo `offline` explícito (`ERP_AI_MODE=offline`): fixtures rotulados, nunca como recurso silencioso ante errores.
