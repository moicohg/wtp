-- Recordatorios y reconfirmación de citas por WhatsApp.
--
-- Una cita agendada no basta: el lead se olvida o no avisa que no va. Con esto, si la empresa lo
-- activa (followup_settings.citas_enabled), automation-runner (cada 5 min) envía desde el canal QR
-- del lead:
--   1. confirmación  al confirmarse la cita (manual o aprobada desde "Por confirmar"): fecha, hora y lugar
--   2. recordatorio  cita_recordatorio_horas antes, pidiendo que responda SÍ
--   3. reconfirmación cita_reconfirmacion_horas antes si no confirmó: se marca "riesgo de ausencia"
--      (appointments.no_show_risk) y se crea la tarea "Reconfirmar asistencia"
--   4. no asistió   cuando el asesor marca la cita como "No asistió": mensaje para reagendar
-- Un "sí / confirmo / ok…" del lead después de un aviso marca lead_confirmed_at y quita el riesgo; un
-- "no puedo / cancelar / reprogramar…" crea la tarea de reconfirmar. Pasada la cita sin marcarla, se
-- crea la tarea "¿Asistió?". Solo canales QR: por Meta no se puede escribir fuera de la ventana de 24 h.
-- Las confirmaciones solo salen para citas confirmadas después de activar la opción (no se escribe a
-- citas viejas); recordatorios y reconfirmaciones sí aplican a todas las citas futuras.

-- ── Configuración ────────────────────────────────────────────────────────────
alter table public.followup_settings
  add column if not exists citas_enabled boolean not null default false,
  add column if not exists citas_enabled_at timestamptz,
  add column if not exists cita_lugar_default text,
  add column if not exists cita_recordatorio_horas integer not null default 24,
  add column if not exists cita_reconfirmacion_horas integer not null default 3,
  add column if not exists cita_msg_confirmacion text not null default
    E'✅ ¡Listo, {{nombre}}! Tu {{titulo}} quedó agendada para {{cuando}} a las {{hora}}.\n📍 {{lugar}}\nTe enviaremos un recordatorio antes. Si necesitas cambiar la hora, escríbenos por aquí.',
  add column if not exists cita_msg_recordatorio text not null default
    E'Hola {{nombre}} 👋 Te recordamos tu {{titulo}} de {{cuando}} a las {{hora}}.\n📍 {{lugar}}\n¿Nos confirmas tu asistencia? Responde *SÍ* para confirmar o escríbenos si necesitas cambiar la hora.',
  add column if not exists cita_msg_reconfirmacion text not null default
    E'{{nombre}}, tu {{titulo}} es {{cuando}} a las {{hora}} 🕐\n📍 {{lugar}}\n¿Sigue en pie? Responde *SÍ* para confirmar, o avísanos si prefieres otro horario.',
  add column if not exists cita_msg_no_asistio text not null default
    E'Hola {{nombre}}, te esperábamos en tu {{titulo}} y no pudimos vernos 😊 ¿Te gustaría reagendar? Dime qué día y hora te quedan mejor.';

alter table public.followup_settings drop constraint if exists followup_settings_cita_horas_check;
alter table public.followup_settings
  add constraint followup_settings_cita_horas_check check (
    cita_recordatorio_horas between 2 and 72
    and cita_reconfirmacion_horas between 1 and 24
    and cita_reconfirmacion_horas < cita_recordatorio_horas
  );

-- Desde cuándo está activa: las confirmaciones solo salen para citas confirmadas después.
create or replace function public.followup_settings_stamp()
returns trigger language plpgsql set search_path = ''
as $$
begin
  if new.citas_enabled and (tg_op = 'INSERT' or not old.citas_enabled) then
    new.citas_enabled_at := now();
  end if;
  return new;
end;
$$;
drop trigger if exists followup_settings_stamp on public.followup_settings;
create trigger followup_settings_stamp before insert or update on public.followup_settings
  for each row execute function public.followup_settings_stamp();

-- ── Seguimiento de cada cita ─────────────────────────────────────────────────
alter table public.appointments
  add column if not exists location text,
  add column if not exists confirmed_at timestamptz,
  add column if not exists confirm_sent_at timestamptz,
  add column if not exists reminder_sent_at timestamptz,
  add column if not exists reconfirm_sent_at timestamptz,
  add column if not exists noshow_sent_at timestamptz,
  add column if not exists attendance_task_at timestamptz,
  add column if not exists lead_confirmed_at timestamptz,
  add column if not exists no_show_risk boolean not null default false;

alter table public.appointments drop constraint if exists appointments_status_check;
alter table public.appointments
  add constraint appointments_status_check check (status in ('por_confirmar', 'confirmada', 'completada', 'cancelada', 'no_asistio'));

-- Si se cambia la fecha, los avisos vuelven a salir para la nueva hora.
create or replace function public.appointments_track()
returns trigger language plpgsql set search_path = ''
as $$
begin
  if new.status = 'confirmada' and (tg_op = 'INSERT' or old.status is distinct from 'confirmada') then
    new.confirmed_at := now();
  end if;
  if tg_op = 'UPDATE' and new.scheduled_at is distinct from old.scheduled_at then
    new.confirm_sent_at := null;
    new.reminder_sent_at := null;
    new.reconfirm_sent_at := null;
    new.lead_confirmed_at := null;
    new.no_show_risk := false;
    new.attendance_task_at := null;
    new.confirmed_at := case when new.status = 'confirmada' then now() else new.confirmed_at end;
  end if;
  return new;
end;
$$;
drop trigger if exists appointments_track on public.appointments;
create trigger appointments_track before insert or update on public.appointments
  for each row execute function public.appointments_track();

-- ── Tareas nuevas ────────────────────────────────────────────────────────────
alter table public.tasks drop constraint if exists tasks_kind_check;
alter table public.tasks
  add constraint tasks_kind_check check (kind in ('manual', 'calificado', 'silencio', 'reactivado', 'cita', 'reconfirmar', 'asistencia', 'no_asistio'));

-- Cambio de estado de la cita: realizada / no asistió / cancelada.
create or replace function public.arm_appointment_cancel()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  v_future boolean;
begin
  if new.status is not distinct from old.status then
    return null;
  end if;
  v_future := exists (select 1 from public.appointments a
                       where a.prospect_id = new.prospect_id and a.id <> new.id
                         and a.status in ('por_confirmar', 'confirmada') and a.scheduled_at > now());

  if new.status in ('cancelada', 'no_asistio', 'completada') then
    update public.tasks set status = case when new.status = 'completada' then 'hecha' else 'descartada' end
     where prospect_id = new.prospect_id and status = 'pendiente' and source = 'sistema'
       and kind in ('reconfirmar', 'asistencia')
       and not v_future;
    if new.status <> 'completada' and not v_future then
      update public.tasks set status = 'descartada'
       where prospect_id = new.prospect_id and status = 'pendiente' and source = 'sistema' and kind = 'cita';
    end if;
  end if;

  if new.status = 'no_asistio' then
    perform public.create_system_task(new.prospect_id, 'no_asistio', 'Reagendar: no asistió a la cita',
      'Tenía ' || lower(new.title) || ' el ' || to_char(new.scheduled_at at time zone 'America/Lima', 'DD/MM HH24:MI') || '. Llámalo para reagendar.', now());
    if not v_future then
      update public.prospects set etapa = 'calificado' where id = new.prospect_id and etapa = 'cita_agendada';
    end if;
  elsif new.status = 'cancelada' and not v_future then
    update public.prospects set etapa = 'calificado' where id = new.prospect_id and etapa = 'cita_agendada' and label = 'CALIFICADO';
    update public.prospects set etapa = null where id = new.prospect_id and etapa = 'cita_agendada';
  end if;
  return null;
end;
$$;
revoke all on function public.arm_appointment_cancel() from public, anon, authenticated;

-- ── Respuesta del lead: confirma o pide cambio ───────────────────────────────
-- Reemplaza la versión de 20261130200000 agregando la detección sobre la próxima cita con aviso enviado.
create or replace function public.followup_on_lead_reply()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  v_appt uuid;
  v_text text;
begin
  if new.role <> 'user' then
    return new;
  end if;
  begin
    update public.automation_enrollments
       set status = 'cancelada', ended_at = now(), exit_reason = 'respondio'
     where prospect_id = new.prospect_id and status = 'activa';

    update public.prospects
       set aviso_reactivado = seguimiento, seguimiento = null, seguimiento_at = now()
     where id = new.prospect_id and seguimiento is not null;

    select a.id into v_appt
      from public.appointments a
     where a.prospect_id = new.prospect_id and a.status = 'confirmada'
       and a.lead_confirmed_at is null
       and a.scheduled_at > now() - interval '1 hour'
       and coalesce(a.reconfirm_sent_at, a.reminder_sent_at, a.confirm_sent_at) is not null
     order by a.scheduled_at
     limit 1;

    if v_appt is not null then
      v_text := lower(trim(coalesce(new.content, '')));
      if v_text ~ '(no (puedo|podr|voy|ir[eé])|cancel|reprogram|reagend|otro d[ií]a|otra hora|cambiar (la|de) (hora|fecha|cita)|no llego)' then
        update public.appointments set no_show_risk = true where id = v_appt;
        perform public.create_system_task(new.prospect_id, 'reconfirmar', 'Reprogramar cita: el lead pidió cambio',
          'Respondió: "' || left(new.content, 140) || '"', now());
      elsif v_text ~ '^(s[ií]+\M|claro|confirm|ok|okey|okay|listo|de acuerdo|perfecto|vale|dale|ah[ií] (estar|nos vemos)|all[aá] (estar|nos vemos)|nos vemos|por supuesto|seguro|👍|✅)' then
        update public.appointments set lead_confirmed_at = now(), no_show_risk = false where id = v_appt;
        update public.tasks set status = 'hecha'
         where prospect_id = new.prospect_id and status = 'pendiente' and source = 'sistema' and kind = 'reconfirmar';
      end if;
    end if;
  exception when others then
    raise warning '[followup_on_lead_reply] %', sqlerrm;
  end;
  return new;
end;
$$;
revoke all on function public.followup_on_lead_reply() from public, anon, authenticated;

-- ── Cola de avisos (la reclama automation-runner) ───────────────────────────
-- Marca como enviados los avisos que tocan, aplica sus efectos (riesgo, tareas) y los devuelve para
-- enviarlos. Si un envío falla, el runner llama a release_appointment_message() para reintentar.
create or replace function public.claim_appointment_messages()
returns table (
  appointment_id uuid, kind text, prospect_id uuid, vendor_id uuid, phone text, nombre text,
  title text, scheduled_at timestamptz, lugar text, template text
)
language plpgsql security definer set search_path = ''
as $$
#variable_conflict use_column
declare
  r record;
begin
  -- Pasada la cita sin marcar realizada o no asistió: tarea para el asesor (no envía mensaje).
  for r in
    update public.appointments a set attendance_task_at = now()
      from public.organizations o
     where o.id = a.organization_id and o.is_active
       and a.status = 'confirmada' and a.attendance_task_at is null
       and now() >= a.scheduled_at + make_interval(mins => a.duration_minutes) + interval '1 hour'
       and a.scheduled_at > now() - interval '3 days'
    returning a.prospect_id, a.scheduled_at
  loop
    perform public.create_system_task(r.prospect_id, 'asistencia', '¿Asistió a la cita?',
      'Marca la cita del ' || to_char(r.scheduled_at at time zone 'America/Lima', 'DD/MM HH24:MI') || ' como realizada o "no asistió".', now());
  end loop;

  return query
  with base as (
    select a.*, f.cita_recordatorio_horas as rh, f.cita_reconfirmacion_horas as ch, f.citas_enabled_at,
           coalesce(nullif(trim(a.location), ''), nullif(trim(f.cita_lugar_default), '')) as lugar_txt,
           f.cita_msg_confirmacion, f.cita_msg_recordatorio, f.cita_msg_reconfirmacion, f.cita_msg_no_asistio,
           p.vendor_id as v_id, p.phone as p_phone, p.nombre as p_nombre
      from public.appointments a
      join public.followup_settings f on f.organization_id = a.organization_id and f.citas_enabled
      join public.prospects p on p.id = a.prospect_id
      join public.vendors v on v.id = p.vendor_id and v.channel_type = 'evolution'
      join public.organizations o on o.id = a.organization_id
     where o.is_active
       and (o.plan_expires_at is null or o.plan_expires_at >= (now() at time zone 'America/Lima')::date)
       and p.estado_conversacion <> 'cerrado'
       and a.status in ('confirmada', 'no_asistio')
       and a.scheduled_at > now() - interval '3 days'
  ),
  due as (
    select b.id, 'confirmacion'::text as k, b.cita_msg_confirmacion as tpl
      from base b
     where b.status = 'confirmada' and b.confirm_sent_at is null and b.scheduled_at > now()
       and b.confirmed_at >= b.citas_enabled_at
       and b.confirmed_at > now() - interval '12 hours'
    union all
    select b.id, 'recordatorio', b.cita_msg_recordatorio
      from base b
     where b.status = 'confirmada' and b.reminder_sent_at is null and b.lead_confirmed_at is null
       and now() >= b.scheduled_at - make_interval(hours => b.rh)
       and now() < b.scheduled_at - make_interval(hours => b.ch)
       and coalesce(b.confirm_sent_at, b.confirmed_at, b.created_at) < b.scheduled_at - make_interval(hours => b.rh)
    union all
    select b.id, 'reconfirmacion', b.cita_msg_reconfirmacion
      from base b
     where b.status = 'confirmada' and b.reconfirm_sent_at is null and b.lead_confirmed_at is null
       and now() >= b.scheduled_at - make_interval(hours => b.ch)
       and now() < b.scheduled_at
       and coalesce(b.confirm_sent_at, b.confirmed_at, b.created_at) < b.scheduled_at - make_interval(hours => b.ch)
    union all
    select b.id, 'no_asistio', b.cita_msg_no_asistio
      from base b
     where b.status = 'no_asistio' and b.noshow_sent_at is null
       and b.updated_at > now() - interval '24 hours'
  ),
  claimed as (
    update public.appointments a
       set confirm_sent_at   = case when d.k = 'confirmacion'   then now() else a.confirm_sent_at end,
           reminder_sent_at  = case when d.k = 'recordatorio'   then now() else a.reminder_sent_at end,
           reconfirm_sent_at = case when d.k = 'reconfirmacion' then now() else a.reconfirm_sent_at end,
           noshow_sent_at    = case when d.k = 'no_asistio'     then now() else a.noshow_sent_at end,
           no_show_risk      = case when d.k = 'reconfirmacion' then true  else a.no_show_risk end
      from (select distinct on (id) * from due order by id, case k when 'confirmacion' then 0 when 'reconfirmacion' then 1 else 2 end) d
     where a.id = d.id
    returning a.id, d.k, d.tpl
  )
  select c.id, c.k, b.prospect_id, b.v_id, b.p_phone, b.p_nombre, b.title, b.scheduled_at, b.lugar_txt, c.tpl
    from claimed c join base b on b.id = c.id
   limit 100;
end;
$$;
revoke all on function public.claim_appointment_messages() from public, anon, authenticated;
grant execute on function public.claim_appointment_messages() to service_role;

-- El envío falló: se libera para reintentar en la próxima corrida (las ventanas de tiempo evitan
-- que salga tarde). La tarea de reconfirmar solo se crea cuando el aviso sí salió.
create or replace function public.release_appointment_message(p_id uuid, p_kind text)
returns void language sql security definer set search_path = ''
as $$
  update public.appointments
     set confirm_sent_at   = case when p_kind = 'confirmacion'   then null else confirm_sent_at end,
         reminder_sent_at  = case when p_kind = 'recordatorio'   then null else reminder_sent_at end,
         reconfirm_sent_at = case when p_kind = 'reconfirmacion' then null else reconfirm_sent_at end,
         noshow_sent_at    = case when p_kind = 'no_asistio'     then null else noshow_sent_at end
   where id = p_id;
$$;
revoke all on function public.release_appointment_message(uuid, text) from public, anon, authenticated;
grant execute on function public.release_appointment_message(uuid, text) to service_role;

-- Reconfirmación enviada: tarea para el asesor.
create or replace function public.appointment_reconfirm_task(p_id uuid)
returns void language sql security definer set search_path = ''
as $$
  select public.create_system_task(a.prospect_id, 'reconfirmar', 'Reconfirmar asistencia: riesgo de ausencia',
           'No confirmó la cita de ' || to_char(a.scheduled_at at time zone 'America/Lima', 'DD/MM HH24:MI') || '. Ya se le escribió; si no responde, llámalo.', now())
    from public.appointments a where a.id = p_id;
$$;
revoke all on function public.appointment_reconfirm_task(uuid) from public, anon, authenticated;
grant execute on function public.appointment_reconfirm_task(uuid) to service_role;
