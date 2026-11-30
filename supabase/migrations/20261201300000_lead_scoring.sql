-- Lead scoring configurable por señales de compra.
--
-- Cada lead acumula señales (prospects.score_senales), cada una cuenta UNA vez:
--   precio, cotizacion, financiamiento, documentacion, disponibilidad, visita, fecha, separacion,
--   humano   → se detectan en los mensajes del cliente (trigger en messages)
--   cita     → se registró una cita (trigger en appointments)
--   ficha    → abrió una ficha con seguimiento (trigger en prospects.fichas_vistas)
-- Las señales se registran siempre. Si la empresa activa followup_settings.scoring_enabled:
--   score = suma de los pesos de sus señales (máx. 100)
--   etiqueta: ≥ umbral caliente → CALIFICADO; ≥ tibio → TIBIO; si no, FRIO; ≥ prioritario además
--   suma la etiqueta "Prioritario" y prioridad ALTA.
-- Reglas: nunca baja la etiqueta ni el score (un "ok" corto no enfría a nadie), no toca leads
-- DESCARTADO ni los que tienen la rúbrica de calificación cargada por una persona.
-- recompute_lead_scores() aplica la configuración a todos los leads de la empresa (botón del panel).

alter table public.prospects add column if not exists score_senales text[] not null default '{}';

alter table public.followup_settings
  add column if not exists scoring_enabled boolean not null default false,
  add column if not exists scoring_pesos jsonb not null default
    '{"precio":10,"cotizacion":15,"financiamiento":10,"documentacion":10,"disponibilidad":10,"visita":20,"fecha":15,"separacion":30,"humano":10,"cita":20,"ficha":10}'::jsonb,
  add column if not exists scoring_umbrales jsonb not null default '{"tibio":25,"caliente":50,"prioritario":80}'::jsonb;

-- Señales que aparecen en un mensaje del cliente.
create or replace function public.score_signals_in(p_text text)
returns text[] language sql immutable set search_path = ''
as $$
  select array_remove(array[
    case when t ~ '(precio|cu[aá]nto (cuesta|sale|vale|est[aá])|costo|valor del)' then 'precio' end,
    case when t ~ '(cotiza|proforma|presupuesto)' then 'cotizacion' end,
    case when t ~ '(financ|cuota|inicial|cr[eé]dito|a plazos|mensualidad|sin intereses)' then 'financiamiento' end,
    case when t ~ '(t[ií]tulo|papeles|documento|escritura|partida|sunarp|registros p[uú]blicos|minuta|saneado)' then 'documentacion' end,
    case when t ~ '(disponib|quedan lotes|hay lotes|qu[eé] lotes|cu[aá]les (lotes )?quedan|manzana|n[uú]mero de lote)' then 'disponibilidad' end,
    case when t ~ '(visita|cita|conocer el (terreno|proyecto|lote)|ir a ver|quiero ir|puedo ir|agendar|recojo)' then 'visita' end,
    case when t ~ '(lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|este fin de semana|\m\d{1,2} ?(am|pm|a\.m|p\.m)|\m\d{1,2}:\d{2})' then 'fecha' end,
    case when t ~ '(separ|reservar (el|un) lote|apartar)' then 'separacion' end,
    case when t ~ '(hablar con (un |una )?(asesor|persona|vendedor)|ll[aá]mame|me (pueden|puedes) llamar|quiero que me llamen)' then 'humano' end
  ], null)
  from (select lower(coalesce(p_text, '')) as t) x;
$$;

-- Suma señales nuevas al lead y, si el scoring está activo, recalcula score y etiqueta.
create or replace function public.add_score_signals(p_prospect uuid, p_signals text[])
returns void language plpgsql security definer set search_path = ''
as $$
declare
  p public.prospects;
  f public.followup_settings;
  v_new text[];
  v_score integer;
  v_label text;
  v_rank_new integer;
  v_rank_cur integer;
begin
  select * into p from public.prospects where id = p_prospect;
  if not found then return; end if;
  select array(select distinct unnest(coalesce(p.score_senales, '{}') || coalesce(p_signals, '{}')) order by 1) into v_new;
  select * into f from public.followup_settings where organization_id = p.organization_id;

  if not coalesce(f.scoring_enabled, false)
     or p.label = 'DESCARTADO'
     or coalesce(p.calif_necesidad, p.calif_inversion, p.calif_urgencia, p.calif_autoridad) is not null then
    if v_new is distinct from p.score_senales then
      update public.prospects set score_senales = v_new where id = p.id;
    end if;
    return;
  end if;

  select least(100, coalesce(sum(coalesce((f.scoring_pesos ->> s)::integer, 0)), 0)) into v_score from unnest(v_new) s;
  v_score := greatest(coalesce(p.score, 0), v_score);
  v_label := case
    when v_score >= coalesce((f.scoring_umbrales ->> 'caliente')::integer, 50) then 'CALIFICADO'
    when v_score >= coalesce((f.scoring_umbrales ->> 'tibio')::integer, 25) then 'TIBIO'
    else 'FRIO' end;
  v_rank_new := case v_label when 'CALIFICADO' then 2 when 'TIBIO' then 1 else 0 end;
  v_rank_cur := case p.label when 'CALIFICADO' then 2 when 'TIBIO' then 1 else 0 end;
  if v_rank_cur > v_rank_new then v_label := p.label; end if;

  update public.prospects
     set score_senales = v_new,
         score = v_score,
         label = v_label,
         prioridad = case when v_score >= coalesce((f.scoring_umbrales ->> 'prioritario')::integer, 80) then 'ALTA'
                          when v_label = 'CALIFICADO' then 'ALTA' when v_label = 'TIBIO' then 'MEDIA' else 'BAJA' end,
         etiquetas = case when v_score >= coalesce((f.scoring_umbrales ->> 'prioritario')::integer, 80)
                               and not ('Prioritario' = any(coalesce(etiquetas, '{}')))
                          then array_append(coalesce(etiquetas, '{}'), 'Prioritario') else etiquetas end
   where id = p.id
     and (score_senales is distinct from v_new or score is distinct from v_score or label is distinct from v_label
          or (v_score >= coalesce((f.scoring_umbrales ->> 'prioritario')::integer, 80) and not ('Prioritario' = any(coalesce(etiquetas, '{}')))));
end;
$$;
revoke all on function public.add_score_signals(uuid, text[]) from public, anon, authenticated;

-- Mensaje del cliente → señales. Nunca debe impedir que se guarde el mensaje.
create or replace function public.score_on_message()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  v_sig text[];
begin
  if new.role = 'user' then
    begin
      v_sig := public.score_signals_in(new.content);
      if cardinality(v_sig) > 0 then
        perform public.add_score_signals(new.prospect_id, v_sig);
      end if;
    exception when others then
      raise warning '[score_on_message] %', sqlerrm;
    end;
  end if;
  return new;
end;
$$;
revoke all on function public.score_on_message() from public, anon, authenticated;
drop trigger if exists score_on_message on public.messages;
create trigger score_on_message after insert on public.messages
  for each row execute function public.score_on_message();

create or replace function public.score_on_appointment()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  begin
    if new.status <> 'cancelada' then
      perform public.add_score_signals(new.prospect_id, array['cita']);
    end if;
  exception when others then
    raise warning '[score_on_appointment] %', sqlerrm;
  end;
  return null;
end;
$$;
revoke all on function public.score_on_appointment() from public, anon, authenticated;
drop trigger if exists score_on_appointment on public.appointments;
create trigger score_on_appointment after insert on public.appointments
  for each row execute function public.score_on_appointment();

create or replace function public.score_on_ficha()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  begin
    if coalesce(old.fichas_vistas, 0) = 0 and new.fichas_vistas > 0 then
      perform public.add_score_signals(new.id, array['ficha']);
    end if;
  exception when others then
    raise warning '[score_on_ficha] %', sqlerrm;
  end;
  return null;
end;
$$;
revoke all on function public.score_on_ficha() from public, anon, authenticated;
drop trigger if exists score_on_ficha on public.prospects;
create trigger score_on_ficha after update of fichas_vistas on public.prospects
  for each row execute function public.score_on_ficha();

-- Señales de los mensajes que ya existen (sin cambiar score ni etiqueta: el scoring está apagado).
-- No cuenta como actividad del lead: no cambia updated_at.
alter table public.prospects disable trigger trg_prospects_updated_at;
update public.prospects p
   set score_senales = s.sig
  from (
    select m.prospect_id, array(select distinct unnest(array_agg_sig) order by 1) as sig
      from (
        select prospect_id, array_agg(x) as array_agg_sig
          from public.messages, unnest(public.score_signals_in(content)) x
         where role = 'user'
         group by prospect_id
      ) m
  ) s
 where p.id = s.prospect_id;
update public.prospects p
   set score_senales = array(select distinct unnest(score_senales || array['cita']) order by 1)
 where exists (select 1 from public.appointments a where a.prospect_id = p.id and a.status <> 'cancelada');
update public.prospects
   set score_senales = array(select distinct unnest(score_senales || array['ficha']) order by 1)
 where fichas_vistas > 0;
alter table public.prospects enable trigger trg_prospects_updated_at;

-- El recálculo masivo (app.bulk_scoring = on) mueve etapas y etiquetas pero no crea tareas
-- "Contactar hoy" ni pide resúmenes de IA para cada lead. Mismas funciones de antes con esa condición.
create or replace function public.arm_prospect_before()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.label = 'CALIFICADO' and (tg_op = 'INSERT' or old.label is distinct from 'CALIFICADO') then
    -- En el recálculo masivo del scoring no se piden resúmenes (costarían IA por cada lead).
    if coalesce(current_setting('app.bulk_scoring', true), '') <> 'on' then
      new.resumen_ia_motivo := 'calificado';
    end if;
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

    if new.label = 'CALIFICADO' and (tg_op = 'INSERT' or old.label is distinct from 'CALIFICADO')
       and coalesce(current_setting('app.bulk_scoring', true), '') <> 'on' then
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

-- Botón "Aplicar a todos los leads": recalcula con la configuración actual de la empresa del admin.
create or replace function public.recompute_lead_scores()
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  v_org uuid := public.current_org_id();
  r record;
begin
  if v_org is null or not public.is_org_admin() then
    raise exception 'SOLO_ADMIN: solo el administrador de la empresa puede recalcular el scoring';
  end if;
  perform set_config('app.bulk_scoring', 'on', true);
  for r in select id from public.prospects where organization_id = v_org and cardinality(score_senales) > 0 loop
    perform public.add_score_signals(r.id, '{}');
  end loop;
  return (select jsonb_object_agg(label, n) from (
    select label, count(*) n from public.prospects where organization_id = v_org group by label) x);
end;
$$;
revoke all on function public.recompute_lead_scores() from public, anon;
grant execute on function public.recompute_lead_scores() to authenticated;
