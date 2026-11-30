-- Piloto de la Fase 1 por canal, atención humana y estados comerciales clave.
--
-- 1. vendors.agente_v2: la IA de la Fase 1 (memoria, antibucle, JSON; _shared/agent.ts) se activa canal
--    por canal. Con false el canal sigue con la lógica anterior (_shared/legacy-ai.ts). Piloto: Zeben.
-- 2. Atención humana: cuando una persona escribe en un chat (desde el panel o, en canales de Meta, desde
--    la app de WhatsApp Business del celular) la IA se pausa en ese chat followup_settings.ia_pausa_horas
--    (4 por defecto) y vuelve sola después. Rige para todos los canales. Se ve y se cancela en el chat.
--    Con la Fase 1, si el cliente pide un asesor, quiere separar o negociar, la IA responde una vez, se
--    pausa, crea la tarea "derivado" y lead-alerts avisa al asesor por WhatsApp.
-- 3. Estados nuevos del tablero: Cotizado (automático: la IA le dio un cálculo para lo que eligió),
--    Negociación (automático al pedir separar o negociar) y Lote separado (manual). Los movimientos
--    automáticos solo avanzan: nunca devuelven a un lead a una etapa anterior.

-- ── Piloto por canal ─────────────────────────────────────────────────────────
alter table public.vendors add column if not exists agente_v2 boolean not null default false;
grant select (agente_v2) on public.vendors to authenticated;

-- ── Pausa de la IA por atención humana ───────────────────────────────────────
alter table public.prospects
  add column if not exists ia_pausada_hasta timestamptz,
  add column if not exists ia_pausa_motivo text,
  add column if not exists aviso_derivado text;
-- La persona puede reanudar la IA desde el chat (borra la pausa).
grant update (ia_pausada_hasta, ia_pausa_motivo) on public.prospects to authenticated;

alter table public.followup_settings
  add column if not exists ia_pausa_horas integer not null default 4;
alter table public.followup_settings drop constraint if exists followup_settings_ia_pausa_check;
alter table public.followup_settings
  add constraint followup_settings_ia_pausa_check check (ia_pausa_horas between 1 and 72);

create or replace function public.pause_ai_on_human_message()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  v_hours integer;
begin
  if new.role <> 'assistant' or coalesce(new.by_ai, false) or coalesce(new.by_automation, false) then
    return new;
  end if;
  begin
    select coalesce(f.ia_pausa_horas, 4) into v_hours
      from public.prospects p left join public.followup_settings f on f.organization_id = p.organization_id
     where p.id = new.prospect_id;
    update public.prospects
       set ia_pausada_hasta = now() + make_interval(hours => coalesce(v_hours, 4)), ia_pausa_motivo = 'asesor'
     where id = new.prospect_id;
  exception when others then
    raise warning '[pause_ai_on_human_message] %', sqlerrm;
  end;
  return new;
end;
$$;
revoke all on function public.pause_ai_on_human_message() from public, anon, authenticated;

drop trigger if exists pause_ai_on_human_message on public.messages;
create trigger pause_ai_on_human_message
  after insert on public.messages
  for each row execute function public.pause_ai_on_human_message();

alter table public.tasks drop constraint if exists tasks_kind_check;
alter table public.tasks
  add constraint tasks_kind_check check (kind in ('manual', 'calificado', 'silencio', 'reactivado', 'cita', 'reconfirmar', 'asistencia', 'no_asistio', 'interes', 'revisar_ia', 'derivado'));

-- Aviso por WhatsApp al asesor cuando la IA deriva un chat (lo envía lead-alerts y lo limpia).
create or replace function public.leads_derived()
returns table (
  prospect_id uuid, organization_id uuid, vendor_id uuid, vendor_name text,
  lead_name text, lead_phone text, motivo text, agent_phone text, alert_phones text[]
)
language sql stable security definer set search_path = ''
as $$
  select p.id, p.organization_id, p.vendor_id, v.name,
         coalesce(nullif(p.nombre, ''), p.phone), p.phone, p.aviso_derivado,
         a.phone, coalesce(s.alert_phones, '{}')
  from public.prospects p
  join public.vendors v on v.id = p.vendor_id
  join public.organizations o on o.id = p.organization_id
  left join public.agents a on a.id = coalesce(p.handled_by_agent_id, v.assigned_agent_id)
  left join public.availability_settings s on s.organization_id = p.organization_id
  where p.aviso_derivado is not null and o.is_active
  limit 100;
$$;
revoke all on function public.leads_derived() from public, anon, authenticated;
grant execute on function public.leads_derived() to service_role;

-- ── Estados nuevos ───────────────────────────────────────────────────────────
create or replace function public.seed_pipeline_stages(p_org uuid)
returns void language sql security definer set search_path = ''
as $$
  insert into public.pipeline_stages (organization_id, key, label, icon, color, position, is_system)
  values
    (p_org, 'nuevo',         'Nuevo',          '🆕', '#6b7280', 10, true),
    (p_org, 'calificado',    'Calificado',     '🔥', '#d1352a', 20, true),
    (p_org, 'cotizado',      'Cotizado',       '🧾', '#0891b2', 25, true),
    (p_org, 'cita_agendada', 'Cita agendada',  '📅', '#7c3aed', 30, true),
    (p_org, 'negociacion',   'Negociación',    '🤝', '#ea580c', 35, true),
    (p_org, 'lote_separado', 'Lote separado',  '📌', '#16a34a', 38, true),
    (p_org, 'por_depositar', 'Por depositar',  '📦', '#e0a83f', 40, true),
    (p_org, 'venta',         'Venta',          '🛒', '#3763d6', 50, true),
    (p_org, 'seguimiento',   'En seguimiento', '🔁', '#0e7490', 60, true),
    (p_org, 'nutricion',     'Nutrición',      '❄️', '#64748b', 70, true),
    (p_org, 'lead_perdido',  'Lead perdido',   '🏷️', '#6b7280', 80, true)
  on conflict (organization_id, key) do nothing;
$$;
select public.seed_pipeline_stages(id) from public.organizations;

-- Etapas que el sistema puede cambiar sola (Cotizado incluido; Negociación y Lote separado no).
create or replace function public.etapa_automatica(p_etapa text)
returns boolean language sql immutable set search_path = ''
as $$
  select coalesce(p_etapa, '') in ('', 'nuevo', 'frio', 'tibio', 'caliente', 'calificado', 'cotizado', 'cita_agendada', 'seguimiento', 'nutricion');
$$;

-- Orden de avance: un movimiento automático nunca baja de nivel.
create or replace function public.etapa_rango(p_etapa text)
returns integer language sql immutable set search_path = ''
as $$
  select case coalesce(p_etapa, '')
    when 'calificado' then 1 when 'cotizado' then 2 when 'cita_agendada' then 3
    when 'negociacion' then 4 when 'lote_separado' then 5 when 'por_depositar' then 6 when 'venta' then 7
    else 0 end;
$$;

-- Reemplaza la versión de 20261130300000: calificado y cotizado solo avanzan.
create or replace function public.arm_prospect_before()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.label = 'CALIFICADO' and (tg_op = 'INSERT' or old.label is distinct from 'CALIFICADO') then
    new.resumen_ia_motivo := 'calificado';
    if public.etapa_automatica(new.etapa) and public.etapa_rango(new.etapa) < 1 and coalesce(new.etapa, '') not in ('seguimiento', 'nutricion') then
      new.etapa := 'calificado';
    end if;
  end if;

  -- La IA le dio una cotización para lo que eligió (memoria.enviado.cotizacion).
  if tg_op = 'UPDATE'
     and coalesce(new.memoria #>> '{enviado,cotizacion}', '') = 'true'
     and coalesce(old.memoria #>> '{enviado,cotizacion}', '') <> 'true'
     and public.etapa_automatica(new.etapa) and public.etapa_rango(new.etapa) < 2
     and coalesce(new.etapa, '') not in ('seguimiento', 'nutricion') then
    new.etapa := 'cotizado';
  end if;

  if tg_op = 'UPDATE' and new.seguimiento is distinct from old.seguimiento then
    if new.seguimiento = 'activo' and public.etapa_automatica(new.etapa) then
      new.etapa_previa := case when new.etapa in ('seguimiento', 'nutricion') then null else new.etapa end;
      new.etapa := 'seguimiento';
    elsif new.seguimiento = 'nutricion' and public.etapa_automatica(new.etapa) then
      new.etapa := 'nutricion';
    elsif new.seguimiento is null and new.etapa in ('seguimiento', 'nutricion') then
      new.etapa := coalesce(new.etapa_previa, case when new.label = 'CALIFICADO' then 'calificado' end);
      new.etapa_previa := null;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.arm_prospect_before() from public, anon, authenticated;

drop trigger if exists arm_prospect_before on public.prospects;
create trigger arm_prospect_before
  before insert or update of label, seguimiento, memoria on public.prospects
  for each row execute function public.arm_prospect_before();

-- Un lead con lote separado ya es cliente: no entra al seguimiento por silencio.
create or replace function public.etapa_excluida_silencio(p_etapa text)
returns boolean language sql immutable set search_path = ''
as $$
  select coalesce(p_etapa, '') in ('por_depositar', 'venta', 'perdido', 'lead_perdido', 'lote_separado');
$$;

-- Misma función de 20261130000000 con la exclusión de etapas centralizada.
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
      and not public.etapa_excluida_silencio(p.etapa)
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

-- ── Piloto: Zeben ────────────────────────────────────────────────────────────
update public.vendors set agente_v2 = true where id = '7bb2f640-8d81-409a-b590-f4e1ff8d0581';
