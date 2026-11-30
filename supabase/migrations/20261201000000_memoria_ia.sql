-- Fase 1 de la IA comercial: memoria persistente, resumen acumulado, antibucles y auditoría.
--
-- Diagnóstico (2026-12-01): el bot cargaba el historial con "order by created_at asc limit 20", o sea
-- los 20 mensajes MÁS VIEJOS del chat. Pasados 20 mensajes la IA dejaba de ver lo último que se habló
-- y repetía preguntas (22 respuestas idénticas repetidas en 8 chats). Además, los prompts de los
-- canales no piden JSON, así que nunca se guardaban los datos del lead.
-- El arreglo vive en supabase/functions/_shared/agent.ts (lo usan whatsapp-handler y meta-webhook):
--   * historial: los últimos N mensajes en orden + resumen acumulado de los anteriores
--   * prospects.memoria: estado de la conversación (intención, modo agendamiento, última pregunta,
--     dato pendiente, datos de la cita, qué se envió, interés) que la IA actualiza en cada turno y
--     el backend fusiona sin borrar datos conocidos
--   * capa técnica fija agregada después del prompt comercial: interpretar respuestas cortas según la
--     última pregunta, no repetir, salida JSON
--   * antibucle: si la respuesta repite un mensaje o pregunta reciente, se regenera una vez con la
--     corrección; si vuelve a repetir, no se envía y se crea la tarea "revisar_ia" para una persona
--   * ai_runs: registro de cada llamada (modelo, latencia, tokens, bucle, error), 90 días
--   * messages.external_id: id del mensaje en WhatsApp para no procesar dos veces un webhook

-- ── Memoria del prospecto ────────────────────────────────────────────────────
alter table public.prospects
  add column if not exists memoria jsonb not null default '{}'::jsonb,
  add column if not exists memoria_resumen text,
  add column if not exists memoria_resumen_hasta timestamptz;

-- ── Idempotencia de webhooks ─────────────────────────────────────────────────
alter table public.messages add column if not exists external_id text;
create unique index if not exists uq_messages_external_id
  on public.messages (prospect_id, external_id) where external_id is not null;

-- ── Tarea cuando la IA se traba ──────────────────────────────────────────────
alter table public.tasks drop constraint if exists tasks_kind_check;
alter table public.tasks
  add constraint tasks_kind_check check (kind in ('manual', 'calificado', 'silencio', 'reactivado', 'cita', 'reconfirmar', 'asistencia', 'no_asistio', 'interes', 'revisar_ia'));

-- Las Edge Functions (service_role) crean la tarea revisar_ia con la misma función que los triggers.
grant execute on function public.create_system_task(uuid, text, text, text, timestamptz) to service_role;

-- Cita registrada: la conversación sale del modo agendamiento (se mantiene la memoria de la cita).
create or replace function public.arm_appointment_after()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  begin
    if new.status <> 'cancelada' then
      perform public.create_system_task(new.prospect_id, 'cita', 'Preparar ficha de la propiedad',
        'Visita: ' || to_char(new.scheduled_at at time zone 'America/Lima', 'DD/MM HH24:MI') || '. Prepara la ficha y confirma la dirección.',
        greatest(now(), new.scheduled_at - interval '1 day'));
      update public.prospects
         set resumen_ia_motivo = 'cita',
             etapa = case when public.etapa_automatica(etapa) then 'cita_agendada' else etapa end,
             memoria = coalesce(memoria, '{}'::jsonb) || jsonb_build_object('modo', 'cita_registrada')
       where id = new.prospect_id;
    end if;
  exception when others then
    raise warning '[arm_appointment_after] %', sqlerrm;
  end;
  return null;
end;
$$;
revoke all on function public.arm_appointment_after() from public, anon, authenticated;

-- ── Auditoría de la IA ───────────────────────────────────────────────────────
create table public.ai_runs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  prospect_id uuid references public.prospects (id) on delete cascade,
  vendor_id uuid references public.vendors (id) on delete set null,
  source text not null default 'whatsapp',
  provider text,
  model text,
  latency_ms integer,
  tokens_in integer,
  tokens_out integer,
  attempts integer not null default 1,
  loop_detected boolean not null default false,
  blocked boolean not null default false,
  error text,
  created_at timestamptz not null default now(),
  constraint ai_runs_source_check check (source in ('whatsapp', 'meta', 'lab'))
);
create index idx_ai_runs_org_created on public.ai_runs (organization_id, created_at desc);
create index idx_ai_runs_prospect on public.ai_runs (prospect_id);

alter table public.ai_runs enable row level security;
revoke all on public.ai_runs from authenticated;
grant select on public.ai_runs to authenticated;
create policy ai_runs_select on public.ai_runs for select to authenticated
  using (organization_id = (select public.current_org_id()) and (select public.is_org_admin()));

-- Retención: 90 días.
select cron.unschedule('ai-runs-retention') where exists (select 1 from cron.job where jobname = 'ai-runs-retention');
select cron.schedule('ai-runs-retention', '30 8 * * *', $cron$ delete from public.ai_runs where created_at < now() - interval '90 days' $cron$);
