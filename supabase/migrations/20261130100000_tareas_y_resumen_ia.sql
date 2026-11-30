-- Tareas para el asesor y resumen de la IA en la ficha del lead.
--
-- Objetivo: que el asesor sepa a quién llamar hoy y por qué, sin leer todo el chat.
--
-- tasks: pendientes por lead. Las crea una persona (source 'manual') o el sistema (source 'sistema')
-- ante eventos del lead, con un "kind" que dice por qué:
--   calificado  la IA lo calificó como CALIFICADO          → "Contactar hoy"
--   silencio    entró al seguimiento automático por silencio → "Llamar: no contesta"
--   reactivado  volvió a escribir estando en seguimiento o nutrición
--   cita        se agendó una cita (manual o detectada por la IA) → "Preparar ficha de la propiedad"
-- Solo una tarea de sistema pendiente por lead y kind. Si el lead llega a venta, se pierde o se
-- descarta, sus tareas de sistema pendientes se descartan solas.
--
-- Resumen IA: prospects.resumen_ia lo escribe la Edge Function lead-summary con la IA del canal.
-- Se pide solo (resumen_ia_motivo) cuando el lead queda calificado o agenda una cita; también desde
-- el panel con el botón "Actualizar". Si la empresa activa followup_settings.resumen_whatsapp, el
-- resumen se le envía además por WhatsApp al asesor responsable.
-- Todo se dispara con triggers: no hace falta tocar los webhooks de WhatsApp.

-- ── Tareas ───────────────────────────────────────────────────────────────────
create table public.tasks (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  prospect_id uuid not null references public.prospects (id) on delete cascade,
  agent_id uuid references public.agents (id) on delete set null,
  title text not null,
  detail text,
  due_at timestamptz not null default now(),
  status text not null default 'pendiente',
  source text not null default 'manual',
  kind text not null default 'manual',
  created_by uuid default auth.uid(),
  done_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint tasks_status_check check (status in ('pendiente', 'hecha', 'descartada')),
  constraint tasks_source_check check (source in ('manual', 'sistema')),
  constraint tasks_kind_check check (kind in ('manual', 'calificado', 'silencio', 'reactivado', 'cita')),
  constraint tasks_title_check check (char_length(title) between 1 and 200)
);

create index idx_tasks_organization on public.tasks (organization_id);
create index idx_tasks_prospect on public.tasks (prospect_id);
create index idx_tasks_pending_due on public.tasks (due_at) where status = 'pendiente';
create unique index uq_tasks_system_pending on public.tasks (prospect_id, kind)
  where status = 'pendiente' and source = 'sistema';

create trigger set_tasks_updated_at before update on public.tasks
  for each row execute function public.set_updated_at();

-- Tabla hija de prospects: la empresa se copia del lead, nunca viene del cliente.
create trigger tasks_set_org before insert on public.tasks
  for each row execute function public.set_org_from_prospect();

-- done_at acompaña al estado.
create or replace function public.tasks_done_at()
returns trigger language plpgsql set search_path = ''
as $$
begin
  if new.status = 'hecha' and (tg_op = 'INSERT' or old.status is distinct from 'hecha') then
    new.done_at := now();
  elsif new.status <> 'hecha' then
    new.done_at := null;
  end if;
  return new;
end;
$$;
create trigger tasks_done_at before insert or update of status on public.tasks
  for each row execute function public.tasks_done_at();

alter table public.tasks enable row level security;
revoke truncate, references, trigger on public.tasks from authenticated;

-- Quien puede ver el lead ve y maneja sus tareas (el asesor, sus leads; el admin, todos).
-- El asesor asignado debe ser de la misma empresa.
create policy tasks_select on public.tasks for select to authenticated
  using (public.can_access_prospect_id(prospect_id));
create policy tasks_insert on public.tasks for insert to authenticated
  with check (
    public.can_access_prospect_id(prospect_id)
    and source = 'manual' and kind = 'manual'
    and (agent_id is null or public.agent_in_my_org(agent_id))
  );
create policy tasks_update on public.tasks for update to authenticated
  using (public.can_access_prospect_id(prospect_id))
  with check (public.can_access_prospect_id(prospect_id) and (agent_id is null or public.agent_in_my_org(agent_id)));
create policy tasks_delete on public.tasks for delete to authenticated
  using (public.can_access_prospect_id(prospect_id) and source = 'manual');

alter publication supabase_realtime add table public.tasks;

-- Crea una tarea de sistema para el lead (una pendiente por kind) asignada a su asesor responsable.
create or replace function public.create_system_task(p_prospect uuid, p_kind text, p_title text, p_detail text, p_due timestamptz)
returns void language sql security definer set search_path = ''
as $$
  insert into public.tasks (prospect_id, agent_id, title, detail, due_at, source, kind, created_by)
  select p.id, coalesce(p.handled_by_agent_id, v.assigned_agent_id), p_title, p_detail, coalesce(p_due, now()), 'sistema', p_kind, null
  from public.prospects p
  join public.vendors v on v.id = p.vendor_id
  where p.id = p_prospect
  on conflict (prospect_id, kind) where status = 'pendiente' and source = 'sistema' do nothing;
$$;
revoke all on function public.create_system_task(uuid, text, text, text, timestamptz) from public, anon, authenticated;

-- ── Resumen IA ───────────────────────────────────────────────────────────────
alter table public.prospects
  add column if not exists resumen_ia text,
  add column if not exists resumen_ia_at timestamptz,
  add column if not exists resumen_ia_motivo text;
alter table public.prospects drop constraint if exists prospects_resumen_ia_motivo_check;
alter table public.prospects
  add constraint prospects_resumen_ia_motivo_check check (resumen_ia_motivo is null or resumen_ia_motivo in ('calificado', 'cita'));
create index if not exists idx_prospects_resumen_pendiente on public.prospects (resumen_ia_motivo) where resumen_ia_motivo is not null;

alter table public.followup_settings
  add column if not exists resumen_whatsapp boolean not null default false;

-- ── Eventos del lead → tareas y resumen ─────────────────────────────────────
-- BEFORE: pide el resumen cuando queda calificado (se escribe en la misma fila).
create or replace function public.arm_prospect_before()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.label = 'CALIFICADO' and (tg_op = 'INSERT' or old.label is distinct from 'CALIFICADO') then
    new.resumen_ia_motivo := 'calificado';
  end if;
  return new;
end;
$$;
revoke all on function public.arm_prospect_before() from public, anon, authenticated;

drop trigger if exists arm_prospect_before on public.prospects;
create trigger arm_prospect_before
  before insert or update of label on public.prospects
  for each row execute function public.arm_prospect_before();

-- AFTER: crea o descarta tareas. Nunca debe impedir que se guarde el lead.
create or replace function public.arm_prospect_after()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  v_days integer;
  v_closed boolean;
begin
  begin
    v_closed := coalesce(new.etapa, '') in ('venta', 'perdido', 'lead_perdido') or new.label = 'DESCARTADO';

    if v_closed then
      if tg_op = 'UPDATE' and (old.etapa is distinct from new.etapa or old.label is distinct from new.label) then
        update public.tasks set status = 'descartada'
         where prospect_id = new.id and status = 'pendiente' and source = 'sistema';
      end if;
      return null;
    end if;

    if new.label = 'CALIFICADO' and (tg_op = 'INSERT' or old.label is distinct from 'CALIFICADO') then
      perform public.create_system_task(new.id, 'calificado', 'Contactar hoy: lead calificado',
        'La IA lo calificó con score ' || coalesce(new.score, 0) || '/100. Revisa el resumen y llámalo.', now());
    end if;

    if new.seguimiento = 'activo' and (tg_op = 'INSERT' or old.seguimiento is distinct from 'activo') then
      select silence_days into v_days from public.followup_settings where organization_id = new.organization_id;
      perform public.create_system_task(new.id, 'silencio', 'Llamar: no contesta',
        'Lleva ' || coalesce(v_days, 1) || ' día(s) sin responder. Entró al seguimiento automático por WhatsApp.', now());
    end if;

    if new.aviso_reactivado is not null and (tg_op = 'INSERT' or old.aviso_reactivado is null) then
      update public.tasks set status = 'descartada'
       where prospect_id = new.id and status = 'pendiente' and source = 'sistema' and kind = 'silencio';
      perform public.create_system_task(new.id, 'reactivado', 'Atender hoy: volvió a escribir',
        case when new.aviso_reactivado = 'nutricion' then 'Estaba en nutrición y respondió.'
             else 'Respondió al seguimiento automático.' end, now());
    end if;
  exception when others then
    raise warning '[arm_prospect_after] %', sqlerrm;
  end;
  return null;
end;
$$;
revoke all on function public.arm_prospect_after() from public, anon, authenticated;

drop trigger if exists arm_prospect_after on public.prospects;
create trigger arm_prospect_after
  after insert or update of label, etapa, seguimiento, aviso_reactivado on public.prospects
  for each row execute function public.arm_prospect_after();

-- Cita nueva → tarea "preparar ficha" para el día anterior y resumen para el asesor.
create or replace function public.arm_appointment_after()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  begin
    if new.status <> 'cancelada' then
      perform public.create_system_task(new.prospect_id, 'cita', 'Preparar ficha de la propiedad',
        'Visita: ' || to_char(new.scheduled_at at time zone 'America/Lima', 'DD/MM HH24:MI') || '. Prepara la ficha y confirma la dirección.',
        greatest(now(), new.scheduled_at - interval '1 day'));
      update public.prospects set resumen_ia_motivo = 'cita' where id = new.prospect_id;
    end if;
  exception when others then
    raise warning '[arm_appointment_after] %', sqlerrm;
  end;
  return null;
end;
$$;
revoke all on function public.arm_appointment_after() from public, anon, authenticated;

drop trigger if exists arm_appointment_after on public.appointments;
create trigger arm_appointment_after
  after insert on public.appointments
  for each row execute function public.arm_appointment_after();

-- Si la cita se cancela, su tarea pendiente se descarta.
create or replace function public.arm_appointment_cancel()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.status = 'cancelada' and old.status is distinct from 'cancelada'
     and not exists (select 1 from public.appointments a
                      where a.prospect_id = new.prospect_id and a.id <> new.id and a.status <> 'cancelada'
                        and a.scheduled_at > now()) then
    update public.tasks set status = 'descartada'
     where prospect_id = new.prospect_id and status = 'pendiente' and source = 'sistema' and kind = 'cita';
  end if;
  return null;
end;
$$;
revoke all on function public.arm_appointment_cancel() from public, anon, authenticated;

drop trigger if exists arm_appointment_cancel on public.appointments;
create trigger arm_appointment_cancel
  after update of status on public.appointments
  for each row execute function public.arm_appointment_cancel();

-- ── Cola de resúmenes para lead-summary ─────────────────────────────────────
create or replace function public.leads_needing_summary()
returns table (prospect_id uuid, motivo text)
language sql stable security definer set search_path = ''
as $$
  select p.id, p.resumen_ia_motivo
  from public.prospects p
  join public.organizations o on o.id = p.organization_id
  where p.resumen_ia_motivo is not null
    and o.is_active
    and (o.plan_expires_at is null or o.plan_expires_at >= (now() at time zone 'America/Lima')::date)
  order by p.updated_at
  limit 20;
$$;
revoke all on function public.leads_needing_summary() from public, anon, authenticated;
grant execute on function public.leads_needing_summary() to service_role;

-- Cada 2 minutos. Mismo secreto compartido que lead-alerts y automation-runner (cron_secret en Vault).
select cron.unschedule('lead-summary') where exists (select 1 from cron.job where jobname = 'lead-summary');
select cron.schedule(
  'lead-summary',
  '*/2 * * * *',
  $cron$
  select net.http_post(
    url := 'https://znalzptpffnbnzuckiid.supabase.co/functions/v1/lead-summary',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')
    ),
    body := '{}'::jsonb
  );
  $cron$
);
