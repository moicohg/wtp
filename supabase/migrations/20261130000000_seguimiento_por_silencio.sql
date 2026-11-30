-- Seguimiento automático por silencio: el lead que deja de contestar ya no queda olvidado en la lista.
--
-- Hasta ahora una cadencia solo empezaba si alguien inscribía al lead a mano (botón ⚡ del chat).
-- Con esto cada empresa puede activar una regla:
--   1. Si el último mensaje del chat es nuestro y el lead lleva `silence_days` días sin contestar,
--      se inscribe solo en la cadencia elegida y queda con prospects.seguimiento = 'activo'.
--   2. Si responde en cualquier momento, sale de la cadencia (exit_reason 'respondio'), se limpia
--      `seguimiento` y lead-alerts avisa por WhatsApp a su asesor.
--   3. Si termina la cadencia y sigue sin contestar `silence_days` días más, pasa a
--      seguimiento = 'nutricion' (fuera del seguimiento activo). Si vuelve a escribir, se avisa igual.
--
-- La inscripción la hace process_silence_followups(), que llama automation-runner cada 5 minutos.
-- Solo se inscriben leads de canales QR (Evolution): por Meta no se puede mandar texto libre fuera
-- de la ventana de 24 h, así que la cadencia no llegaría.
-- Para no disparar mensajes a todo el historial al activarlo, solo entran leads cuyo silencio empezó
-- hace menos de silence_days + 3 días.

-- ── Configuración por empresa ────────────────────────────────────────────────
create table public.followup_settings (
  organization_id uuid primary key default public.current_org_id()
    references public.organizations (id) on delete cascade,
  silence_enabled boolean not null default false,
  silence_days integer not null default 1,
  automation_id uuid references public.automations (id) on delete set null,
  updated_at timestamptz not null default now(),
  constraint followup_settings_days_check check (silence_days between 1 and 30)
);

create trigger set_followup_settings_updated_at before update on public.followup_settings
  for each row execute function public.set_updated_at();

alter table public.followup_settings enable row level security;
revoke truncate, references, trigger on public.followup_settings from authenticated;

-- La cadencia elegida debe ser de la misma empresa: el RLS de automations ya solo deja ver las propias.
create policy followup_settings_select on public.followup_settings for select to authenticated
  using (organization_id = (select public.current_org_id()));
create policy followup_settings_insert on public.followup_settings for insert to authenticated
  with check (
    organization_id = (select public.current_org_id())
    and (select public.has_permission('messaging.manage_automations'))
    and (automation_id is null or exists (select 1 from public.automations a where a.id = automation_id))
  );
create policy followup_settings_update on public.followup_settings for update to authenticated
  using (organization_id = (select public.current_org_id()) and (select public.has_permission('messaging.manage_automations')))
  with check (
    organization_id = (select public.current_org_id())
    and (automation_id is null or exists (select 1 from public.automations a where a.id = automation_id))
  );

-- ── Estado del lead ──────────────────────────────────────────────────────────
-- seguimiento: null = normal · 'activo' = en la cadencia por silencio · 'nutricion' = la terminó sin responder.
-- aviso_reactivado: el lead respondió estando en seguimiento o nutrición; lead-alerts avisa y lo limpia.
-- Los escribe el sistema (sin grant de update al panel).
alter table public.prospects
  add column if not exists seguimiento text,
  add column if not exists seguimiento_at timestamptz,
  add column if not exists aviso_reactivado text;

alter table public.prospects drop constraint if exists prospects_seguimiento_check;
alter table public.prospects
  add constraint prospects_seguimiento_check check (seguimiento is null or seguimiento in ('activo', 'nutricion'));
alter table public.prospects drop constraint if exists prospects_aviso_reactivado_check;
alter table public.prospects
  add constraint prospects_aviso_reactivado_check check (aviso_reactivado is null or aviso_reactivado in ('activo', 'nutricion'));

create index if not exists idx_prospects_seguimiento on public.prospects (seguimiento) where seguimiento is not null;
create index if not exists idx_prospects_aviso_reactivado on public.prospects (aviso_reactivado) where aviso_reactivado is not null;

-- Cómo entró el lead a la cadencia: a mano (botón ⚡) o solo por silencio.
alter table public.automation_enrollments
  add column if not exists source text not null default 'manual';
alter table public.automation_enrollments drop constraint if exists automation_enrollments_source_check;
alter table public.automation_enrollments
  add constraint automation_enrollments_source_check check (source in ('manual', 'silencio'));

-- ── El lead respondió ───────────────────────────────────────────────────────
-- Trigger en messages: corre para cualquier canal (Evolution o Meta) sin tocar los webhooks.
-- Nunca debe impedir que se guarde un mensaje: cualquier error se registra como warning y sigue.
create or replace function public.followup_on_lead_reply()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.role <> 'user' then
    return new;
  end if;
  begin
    update public.prospects
       set aviso_reactivado = seguimiento, seguimiento = null, seguimiento_at = now()
     where id = new.prospect_id and seguimiento is not null;
    if found then
      update public.automation_enrollments
         set status = 'cancelada', ended_at = now(), exit_reason = 'respondio'
       where prospect_id = new.prospect_id and status = 'activa' and source = 'silencio';
    end if;
  exception when others then
    raise warning '[followup_on_lead_reply] %', sqlerrm;
  end;
  return new;
end;
$$;
revoke all on function public.followup_on_lead_reply() from public, anon, authenticated;

drop trigger if exists followup_on_lead_reply on public.messages;
create trigger followup_on_lead_reply
  after insert on public.messages
  for each row execute function public.followup_on_lead_reply();

-- ── Inscripción y paso a nutrición (lo llama automation-runner) ─────────────
create or replace function public.process_silence_followups()
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  v_enrolled integer;
  v_nurtured integer;
  v_cleared integer;
begin
  -- 1. Terminó la cadencia por silencio y siguió callado silence_days más → nutrición.
  with n as (
    update public.prospects p
       set seguimiento = 'nutricion', seguimiento_at = now()
      from public.followup_settings f
     where f.organization_id = p.organization_id
       and p.seguimiento = 'activo'
       and not exists (select 1 from public.automation_enrollments e where e.prospect_id = p.id and e.status = 'activa')
       and exists (select 1 from public.automation_enrollments e
                    where e.prospect_id = p.id and e.source = 'silencio' and e.status = 'completada'
                      and e.enrolled_at >= p.seguimiento_at)
       and coalesce((select max(m.created_at) from public.messages m where m.prospect_id = p.id), p.seguimiento_at)
           <= now() - make_interval(days => f.silence_days)
    returning 1
  )
  select count(*) into v_nurtured from n;

  -- 2. La cadencia se canceló (venta, perdido, chat cerrado, a mano o se borró la cadencia) → sale del seguimiento.
  with c as (
    update public.prospects p
       set seguimiento = null, seguimiento_at = now()
     where p.seguimiento = 'activo'
       and not exists (select 1 from public.automation_enrollments e where e.prospect_id = p.id and e.status = 'activa')
       and not exists (select 1 from public.automation_enrollments e
                        where e.prospect_id = p.id and e.source = 'silencio' and e.status = 'completada'
                          and e.enrolled_at >= p.seguimiento_at)
    returning 1
  )
  select count(*) into v_cleared from c;

  -- 3. Leads que acaban de cumplir silence_days sin contestar → se inscriben en la cadencia.
  with cand as (
    select p.id as prospect_id, f.automation_id
    from public.prospects p
    join public.followup_settings f on f.organization_id = p.organization_id and f.silence_enabled
    join public.automations a on a.id = f.automation_id and a.status = 'activa' and a.organization_id = p.organization_id
    join public.vendors v on v.id = p.vendor_id and v.channel_type = 'evolution'
    join public.organizations o on o.id = p.organization_id
    cross join lateral (
      select m.role, m.created_at from public.messages m
       where m.prospect_id = p.id order by m.created_at desc limit 1
    ) last
    where o.is_active
      and (o.plan_expires_at is null or o.plan_expires_at >= (now() at time zone 'America/Lima')::date)
      and p.seguimiento is null
      and p.estado_conversacion = 'activo'
      and coalesce(p.etapa, '') not in ('por_depositar', 'venta', 'perdido', 'lead_perdido')
      and p.label is distinct from 'DESCARTADO'
      and last.role = 'assistant'
      and last.created_at <= now() - make_interval(days => f.silence_days)
      and last.created_at >= now() - make_interval(days => f.silence_days + 3)
      and not exists (select 1 from public.automation_enrollments e where e.prospect_id = p.id and e.status = 'activa')
      and not exists (select 1 from public.automation_enrollments e
                       where e.prospect_id = p.id and e.source = 'silencio' and e.enrolled_at > last.created_at)
    limit 200
  ),
  ins as (
    insert into public.automation_enrollments (prospect_id, automation_id, source)
    select prospect_id, automation_id, 'silencio' from cand
    returning prospect_id
  ),
  upd as (
    update public.prospects p
       set seguimiento = 'activo', seguimiento_at = now()
      from ins
     where p.id = ins.prospect_id
    returning 1
  )
  select count(*) into v_enrolled from upd;

  return jsonb_build_object('enrolled', v_enrolled, 'nurtured', v_nurtured, 'cleared', v_cleared);
end;
$$;
revoke all on function public.process_silence_followups() from public, anon, authenticated;
grant execute on function public.process_silence_followups() to service_role;

-- ── Aviso al asesor cuando un lead en seguimiento o nutrición vuelve a escribir ──
create or replace function public.leads_reactivated()
returns table (
  prospect_id uuid, organization_id uuid, vendor_id uuid, vendor_name text,
  lead_name text, lead_phone text, desde text, agent_name text, agent_phone text, alert_phones text[]
)
language sql stable security definer set search_path = ''
as $$
  select p.id, p.organization_id, p.vendor_id, v.name,
         coalesce(nullif(p.nombre, ''), p.phone), p.phone, p.aviso_reactivado,
         a.name, a.phone, coalesce(s.alert_phones, '{}')
  from public.prospects p
  join public.vendors v on v.id = p.vendor_id
  join public.organizations o on o.id = p.organization_id
  left join public.agents a on a.id = coalesce(p.handled_by_agent_id, v.assigned_agent_id)
  left join public.availability_settings s on s.organization_id = p.organization_id
  where p.aviso_reactivado is not null
    and o.is_active
    and (o.plan_expires_at is null or o.plan_expires_at >= (now() at time zone 'America/Lima')::date)
  limit 100;
$$;
revoke all on function public.leads_reactivated() from public, anon, authenticated;
grant execute on function public.leads_reactivated() to service_role;
