-- Métricas de rendimiento de la IA para la vista Métricas (tarjeta "Rendimiento de la IA").
-- Todo sale de datos reales del período (fechas en hora de Lima) y de la empresa de quien consulta:
--   leads atendidos por la IA, respuestas, tiempo medio de respuesta, citas y ventas de esos leads,
--   asistencia a citas, derivaciones a un asesor, bucles y bloqueos (ai_runs) y tokens por modelo
--   (el costo lo estima el panel con la tarifa pública de cada modelo).
-- Requiere metrics.view. ai_runs solo existe para canales con la IA mejorada y el laboratorio.

create or replace function public.ai_metrics(p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  v_org uuid := public.current_org_id();
  t0 timestamptz := (p_from::timestamp at time zone 'America/Lima');
  t1 timestamptz := ((p_to + 1)::timestamp at time zone 'America/Lima');
  out jsonb;
begin
  if v_org is null or not public.has_permission('metrics.view') then
    raise exception 'SIN_PERMISO: necesitas ver métricas';
  end if;

  with ai_msgs as (
    select m.id, m.prospect_id, m.created_at
      from public.messages m
     where m.organization_id = v_org and m.by_ai and m.created_at >= t0 and m.created_at < t1
  ),
  leads as (select distinct prospect_id from ai_msgs),
  resp as (
    select extract(epoch from a.created_at - u.created_at) as secs
      from (select * from ai_msgs order by created_at desc limit 3000) a
      cross join lateral (
        select m.created_at from public.messages m
         where m.prospect_id = a.prospect_id and m.role = 'user' and m.created_at < a.created_at
         order by m.created_at desc limit 1
      ) u
  ),
  citas as (
    select a.* from public.appointments a
     where a.organization_id = v_org and a.created_at >= t0 and a.created_at < t1 and a.status <> 'cancelada'
  ),
  asist as (
    select count(*) filter (where status = 'completada') as si, count(*) filter (where status = 'no_asistio') as no
      from public.appointments
     where organization_id = v_org and scheduled_at >= t0 and scheduled_at < t1
  ),
  ventas as (
    select distinct l.prospect_id from public.prospect_stage_log l
     where l.organization_id = v_org and l.etapa = 'venta' and l.created_at >= t0 and l.created_at < t1
  ),
  runs as (
    select * from public.ai_runs r where r.organization_id = v_org and r.created_at >= t0 and r.created_at < t1 and r.source <> 'lab'
  )
  select jsonb_build_object(
    'leads_ia', (select count(*) from leads),
    'respuestas_ia', (select count(*) from ai_msgs),
    'resp_mediana_s', (select percentile_cont(0.5) within group (order by secs) from resp where secs between 0 and 86400),
    'citas', (select count(*) from citas),
    'citas_leads_ia', (select count(*) from citas c where c.prospect_id in (select prospect_id from leads)),
    'asistio', (select si from asist),
    'no_asistio', (select no from asist),
    'ventas', (select count(*) from ventas),
    'ventas_leads_ia', (select count(*) from ventas v where v.prospect_id in (select prospect_id from leads)),
    'derivados', (select count(*) from public.tasks t where t.organization_id = v_org and t.kind = 'derivado' and t.created_at >= t0 and t.created_at < t1),
    'ia_trabada', (select count(*) from public.tasks t where t.organization_id = v_org and t.kind = 'revisar_ia' and t.created_at >= t0 and t.created_at < t1),
    'bucles', (select count(*) from runs where loop_detected),
    'bloqueadas', (select count(*) from runs where blocked),
    'errores', (select count(*) from runs where error is not null),
    'runs', (select count(*) from runs),
    'tokens', coalesce((select jsonb_agg(jsonb_build_object('model', model, 'in', tin, 'out', tout)) from (
        select model, sum(coalesce(tokens_in, 0)) tin, sum(coalesce(tokens_out, 0)) tout from runs group by model) x), '[]'::jsonb)
  ) into out;
  return out;
end;
$$;
revoke all on function public.ai_metrics(date, date) from public, anon;
grant execute on function public.ai_metrics(date, date) to authenticated;
