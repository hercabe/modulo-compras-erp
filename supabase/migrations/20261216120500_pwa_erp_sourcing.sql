-- =============================================================================
-- PWA ERP · 05 Búsqueda de proveedores: candidatos, cobertura y evidencia
-- El agente propone; solo el docente aprueba (pwa_erp_approve_sourcing).
-- =============================================================================

create table public.pwa_erp_sourcing_candidates (
  id                         uuid primary key default gen_random_uuid(),
  scenario_id                uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  requisition_id             uuid not null,
  requirements_version       integer not null check (requirements_version >= 1),
  agent_run_id               uuid,
  supplier_id                uuid not null,
  status                     text not null default 'pending_review' check (status in
                               ('pending_review', 'approved', 'rejected', 'needs_information')),
  is_current                 boolean not null default true,
  summary                    text check (summary is null or length(summary) <= 2000),
  -- Criterios breves: [{criterion, assessment, note}] (sin razonamiento privado)
  criteria                   jsonb not null default '[]'::jsonb check (jsonb_typeof(criteria) = 'array'),
  origin                     text not null default 'agent' check (origin in ('agent', 'seed', 'manual')),
  reviewed_by                uuid,
  reviewed_at                timestamptz,
  review_note                text,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now(),
  version                    integer not null default 1,
  unique (scenario_id, id),
  foreign key (scenario_id, requisition_id) references public.pwa_erp_requisitions (scenario_id, id) on delete cascade,
  foreign key (scenario_id, agent_run_id) references public.pwa_erp_agent_runs (scenario_id, id),
  foreign key (scenario_id, supplier_id) references public.pwa_erp_suppliers (scenario_id, id)
);
create unique index pwa_erp_sourcing_candidates_current_uq on public.pwa_erp_sourcing_candidates
  (requisition_id, supplier_id) where is_current;
create index pwa_erp_sourcing_candidates_req_idx on public.pwa_erp_sourcing_candidates (scenario_id, requisition_id, status);
select pwa_erp_private.install_std_triggers('public.pwa_erp_sourcing_candidates', true);

-- Qué renglones puede cubrir cada candidato, con resultado técnico y de zona.
create table public.pwa_erp_sourcing_candidate_lines (
  id                     uuid primary key default gen_random_uuid(),
  scenario_id            uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  candidate_id           uuid not null,
  requisition_line_id    uuid not null,
  line_requirements_version integer not null check (line_requirements_version >= 1),
  technical_fit          text not null check (technical_fit in ('compliant', 'noncompliant', 'unknown')),
  zone_status            text not null check (zone_status in ('verified', 'unverified', 'out_of_scope')),
  notes                  text check (notes is null or length(notes) <= 1000),
  approval_status        text not null default 'pending' check (approval_status in
                           ('pending', 'approved', 'rejected', 'invalidated')),
  approved_by            uuid,
  approved_at            timestamptz,
  approved_requirements_version integer,
  invalidated_at         timestamptz,
  invalidation_reason    text,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  version                integer not null default 1,
  unique (candidate_id, requisition_line_id),
  unique (scenario_id, id),
  foreign key (scenario_id, candidate_id) references public.pwa_erp_sourcing_candidates (scenario_id, id) on delete cascade,
  foreign key (scenario_id, requisition_line_id) references public.pwa_erp_requisition_lines (scenario_id, id),
  check (approval_status <> 'approved'
         or (approved_by is not null and approved_at is not null and approved_requirements_version is not null
             and technical_fit <> 'noncompliant' and zone_status = 'verified'))
);
create index pwa_erp_sourcing_candidate_lines_line_idx on public.pwa_erp_sourcing_candidate_lines
  (requisition_line_id, approval_status);
select pwa_erp_private.install_std_triggers('public.pwa_erp_sourcing_candidate_lines', true);

-- Evidencia por criterio (consultable; no un JSON opaco).
create table public.pwa_erp_evidence (
  id                   uuid primary key default gen_random_uuid(),
  scenario_id          uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  supplier_id          uuid not null,
  candidate_id         uuid,
  candidate_line_id    uuid,
  agent_run_id         uuid,
  criterion            text not null check (criterion in
                         ('existence', 'zone', 'technical', 'contact', 'commercial', 'other')),
  url                  text not null check (url ~* '^https?://'),
  title                text check (title is null or length(title) <= 300),
  excerpt              text check (excerpt is null or length(excerpt) <= 600),
  retrieved_at         timestamptz not null,
  verified             boolean not null default false,
  created_at           timestamptz not null default now(),
  unique (scenario_id, id),
  foreign key (scenario_id, supplier_id) references public.pwa_erp_suppliers (scenario_id, id) on delete cascade,
  foreign key (scenario_id, candidate_id) references public.pwa_erp_sourcing_candidates (scenario_id, id) on delete cascade,
  foreign key (scenario_id, candidate_line_id) references public.pwa_erp_sourcing_candidate_lines (scenario_id, id) on delete cascade,
  foreign key (scenario_id, agent_run_id) references public.pwa_erp_agent_runs (scenario_id, id)
);
create index pwa_erp_evidence_supplier_idx on public.pwa_erp_evidence (scenario_id, supplier_id, criterion);
create index pwa_erp_evidence_candidate_idx on public.pwa_erp_evidence (candidate_id);
