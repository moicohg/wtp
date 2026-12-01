-- Canales con propósito distinto dentro de una misma empresa (p. ej. Solution Inmobiliaria: un canal
-- vende lotes y otro capta asesores de venta para el equipo comercial).
--
-- Hasta ahora ficha, columnas del tablero y scoring eran por empresa. Desde aquí:
--   1. Ficha por canal: custom_fields.vendor_ids (vacío = todos los canales). La IA y la ficha usan solo
--      los campos del canal del lead. Las plantillas se cargan en uno o varios canales (vendors.rubro).
--   2. Plantilla "reclutamiento" (captación de asesores) + embudo propio: Entrevista agendada,
--      Entrevistado, En capacitación, Incorporado. En ese canal se ocultan las columnas de venta.
--   3. Scoring por canal: vendors.scoring_perfil = ventas | reclutamiento | ninguno, con señales propias
--      para reclutamiento (experiencia, disponibilidad horaria, CV, pregunta por el pago).
--   4. Columnas por canal: pipeline_stages.vendor_ids (solo esos canales) y hidden_vendor_ids (todos menos
--      esos). Los movimientos automáticos solo llevan al lead a columnas visibles en su canal, y las citas
--      van a la columna marcada auto_cita que vea el canal (cita_agendada o Entrevista agendada).

-- ── 1. Ficha por canal ───────────────────────────────────────────────────────
alter table public.custom_fields add column if not exists vendor_ids uuid[] not null default '{}';

alter table public.vendors
  add column if not exists rubro text,
  add column if not exists scoring_perfil text not null default 'ventas';
alter table public.vendors drop constraint if exists vendors_rubro_check;
alter table public.vendors
  add constraint vendors_rubro_check check (rubro is null or rubro in ('lotes', 'inmobiliaria', 'autos', 'educacion', 'salud', 'servicios', 'reclutamiento'));
alter table public.vendors drop constraint if exists vendors_scoring_perfil_check;
alter table public.vendors
  add constraint vendors_scoring_perfil_check check (scoring_perfil in ('ventas', 'reclutamiento', 'ninguno'));
grant select (rubro, scoring_perfil) on public.vendors to authenticated;
update public.vendors v set rubro = o.rubro from public.organizations o where o.id = v.organization_id and o.rubro is not null and v.rubro is null;

alter table public.organizations drop constraint if exists organizations_rubro_check;
alter table public.organizations
  add constraint organizations_rubro_check check (rubro is null or rubro in ('lotes', 'inmobiliaria', 'autos', 'educacion', 'salud', 'servicios', 'reclutamiento'));

-- ── 2. Plantillas (se suma reclutamiento) ────────────────────────────────────
create or replace function public.rubro_template(p_rubro text)
returns table (key text, name text, field_type text, category text, ai_hint text, options jsonb, "position" integer)
language sql immutable set search_path = ''
as $$
  select t.key, t.name, t.field_type, t.category, t.ai_hint, t.options, t.pos
  from (values
    -- Terrenos y lotes
    ('lotes', 'motivo', 'Motivo de compra', 'select', 'Interés', 'para qué quiere el lote', '["Inversión","Vivienda","Casa de campo","Negocio"]'::jsonb, 10),
    ('lotes', 'proyecto', 'Proyecto', 'text', 'Interés', 'proyecto o lotización que le interesa', null, 20),
    ('lotes', 'etapa_proyecto', 'Etapa del proyecto', 'text', 'Interés', 'etapa del proyecto (ej. Etapa 1, Etapa 2)', null, 30),
    ('lotes', 'metraje', 'Metraje (m²)', 'number', 'Interés', 'm² que pide o que se le cotizó', null, 40),
    ('lotes', 'manzana_lote', 'Manzana y lote', 'text', 'Interés', 'manzana y número de lote si eligió uno', null, 50),
    ('lotes', 'modalidad_pago', 'Modalidad de pago', 'select', 'Cotización', 'contado o financiado', '["Contado","Financiado"]'::jsonb, 60),
    ('lotes', 'precio_cotizado', 'Precio cotizado', 'number', 'Cotización', 'precio total que TÚ le diste en un mensaje, exactamente igual', null, 70),
    ('lotes', 'moneda', 'Moneda', 'select', 'Cotización', 'moneda de la cotización', '["PEN","USD"]'::jsonb, 80),
    ('lotes', 'inicial_cotizada', 'Inicial cotizada', 'number', 'Cotización', 'inicial que le diste en un mensaje', null, 90),
    ('lotes', 'cuota_cotizada', 'Cuota cotizada', 'number', 'Cotización', 'cuota mensual que le diste en un mensaje', null, 100),
    ('lotes', 'plazo_meses', 'Plazo (meses)', 'number', 'Cotización', 'plazo de financiamiento en meses', null, 110),
    ('lotes', 'movilidad', 'Movilidad', 'select', 'Visita', 'cómo llegará a la visita', '["Propia","Grupal"]'::jsonb, 120),
    ('lotes', 'punto_recojo', 'Punto de recojo', 'text', 'Visita', 'punto de recojo si usa la movilidad grupal', null, 130),
    ('lotes', 'asistentes', 'Asistentes', 'number', 'Visita', 'cuántas personas irán', null, 140),
    -- Inmobiliaria (casas y departamentos)
    ('inmobiliaria', 'operacion', 'Operación', 'select', 'Interés', 'compra o alquiler', '["Compra","Alquiler"]'::jsonb, 10),
    ('inmobiliaria', 'tipo_inmueble', 'Tipo de inmueble', 'select', 'Interés', 'qué tipo de inmueble busca', '["Departamento","Casa","Oficina","Local","Terreno"]'::jsonb, 20),
    ('inmobiliaria', 'distrito', 'Distrito / zona', 'text', 'Interés', 'zona o distrito que busca', null, 30),
    ('inmobiliaria', 'dormitorios', 'Dormitorios', 'number', 'Interés', 'número de dormitorios', null, 40),
    ('inmobiliaria', 'area_m2', 'Área (m²)', 'number', 'Interés', 'área que busca en m²', null, 50),
    ('inmobiliaria', 'credito_hipotecario', 'Crédito hipotecario', 'select', 'Cotización', 'si comprará con crédito', '["Sí","No","En evaluación"]'::jsonb, 60),
    ('inmobiliaria', 'precio_cotizado', 'Precio cotizado', 'number', 'Cotización', 'precio que TÚ le diste en un mensaje, exactamente igual', null, 70),
    ('inmobiliaria', 'moneda', 'Moneda', 'select', 'Cotización', 'moneda del precio', '["PEN","USD"]'::jsonb, 80),
    -- Autos
    ('autos', 'marca_modelo', 'Marca y modelo', 'text', 'Interés', 'auto que le interesa', null, 10),
    ('autos', 'anio', 'Año', 'number', 'Interés', 'año del modelo', null, 20),
    ('autos', 'version', 'Versión', 'text', 'Interés', 'versión o equipamiento', null, 30),
    ('autos', 'financiamiento', 'Forma de pago', 'select', 'Cotización', 'contado o financiado', '["Contado","Financiado"]'::jsonb, 40),
    ('autos', 'auto_parte_pago', 'Auto en parte de pago', 'select', 'Cotización', 'si entrega un auto como parte de pago', '["Sí","No"]'::jsonb, 50),
    ('autos', 'precio_cotizado', 'Precio cotizado', 'number', 'Cotización', 'precio que TÚ le diste en un mensaje, exactamente igual', null, 60),
    ('autos', 'prueba_manejo', 'Prueba de manejo', 'select', 'Visita', 'estado de la prueba de manejo', '["Solicitada","Agendada","Realizada","No"]'::jsonb, 70),
    -- Educación y cursos
    ('educacion', 'programa', 'Programa', 'text', 'Interés', 'curso o programa que le interesa', null, 10),
    ('educacion', 'modalidad', 'Modalidad', 'select', 'Interés', 'presencial, virtual o híbrida', '["Presencial","Virtual","Híbrida"]'::jsonb, 20),
    ('educacion', 'horario', 'Horario', 'text', 'Interés', 'horario que prefiere', null, 30),
    ('educacion', 'fecha_inicio', 'Fecha de inicio', 'text', 'Interés', 'fecha de inicio que le interesa', null, 40),
    ('educacion', 'beca_descuento', 'Beca o descuento', 'text', 'Cotización', 'beca, descuento o convenio que pidió o se le ofreció', null, 50),
    ('educacion', 'precio_cotizado', 'Precio cotizado', 'number', 'Cotización', 'precio que TÚ le diste en un mensaje, exactamente igual', null, 60),
    -- Salud y estética
    ('salud', 'tratamiento', 'Tratamiento / servicio', 'text', 'Interés', 'tratamiento o servicio que busca', null, 10),
    ('salud', 'sede', 'Sede', 'text', 'Interés', 'sede o local que prefiere', null, 20),
    ('salud', 'tipo_consulta', 'Tipo de consulta', 'select', 'Interés', 'primera vez o control', '["Primera vez","Control"]'::jsonb, 30),
    ('salud', 'seguro', 'Seguro', 'text', 'Interés', 'seguro o convenio que usará', null, 40),
    ('salud', 'precio_cotizado', 'Precio cotizado', 'number', 'Cotización', 'precio que TÚ le diste en un mensaje, exactamente igual', null, 50),
    -- Servicios en general
    ('servicios', 'servicio', 'Servicio', 'text', 'Interés', 'servicio que necesita', null, 10),
    ('servicios', 'alcance', 'Alcance', 'textarea', 'Interés', 'qué necesita exactamente, en una o dos frases', null, 20),
    ('servicios', 'fecha_requerida', 'Fecha requerida', 'text', 'Interés', 'para cuándo lo necesita', null, 30),
    ('servicios', 'ubicacion_servicio', 'Ubicación', 'text', 'Interés', 'dónde se presta el servicio', null, 40),
    ('servicios', 'monto_cotizado', 'Monto cotizado', 'number', 'Cotización', 'monto que TÚ le diste en un mensaje, exactamente igual', null, 50),
    -- Reclutamiento de asesores de venta (sin edad, sexo ni datos que se presten a discriminación)
    ('reclutamiento', 'experiencia_ventas', 'Experiencia en ventas', 'select', 'Perfil', 'cuánta experiencia tiene vendiendo', '["Sin experiencia","Menos de 1 año","1 a 3 años","Más de 3 años"]'::jsonb, 10),
    ('reclutamiento', 'rubro_experiencia', 'Rubro donde vendió', 'text', 'Perfil', 'rubro en el que vendió (inmobiliario, seguros, autos…)', null, 20),
    ('reclutamiento', 'ciudad', 'Distrito / ciudad', 'text', 'Perfil', 'dónde vive o desde dónde trabajaría', null, 30),
    ('reclutamiento', 'disponibilidad', 'Disponibilidad', 'select', 'Perfil', 'tiempo que puede dedicar', '["Tiempo completo","Medio tiempo","Fines de semana"]'::jsonb, 40),
    ('reclutamiento', 'movilidad_propia', 'Movilidad propia', 'select', 'Perfil', 'si tiene movilidad propia', '["Sí","No"]'::jsonb, 50),
    ('reclutamiento', 'esquema_pago', 'Esquema que busca', 'select', 'Expectativas', 'esquema de pago que busca o acepta', '["Solo comisión","Sueldo + comisión"]'::jsonb, 60),
    ('reclutamiento', 'cv_enviado', 'CV enviado', 'checkbox', 'Postulación', 'true solo si envió su CV o currículum', null, 70),
    ('reclutamiento', 'entrevista', 'Entrevista', 'select', 'Postulación', 'estado de la entrevista', '["Por agendar","Agendada","Realizada","No asistió"]'::jsonb, 80),
    ('reclutamiento', 'como_se_entero', 'Cómo se enteró', 'text', 'Postulación', 'por dónde vio la convocatoria', null, 90)
  ) as t(rubro, key, name, field_type, category, ai_hint, options, pos)
  where t.rubro = p_rubro;
$$;

-- ── 4. Columnas por canal ────────────────────────────────────────────────────
alter table public.pipeline_stages
  add column if not exists vendor_ids uuid[] not null default '{}',
  add column if not exists hidden_vendor_ids uuid[] not null default '{}',
  add column if not exists auto_cita boolean not null default false;
update public.pipeline_stages set auto_cita = true where key = 'cita_agendada';

create or replace function public.seed_pipeline_stages(p_org uuid)
returns void language sql security definer set search_path = ''
as $$
  insert into public.pipeline_stages (organization_id, key, label, icon, color, position, is_system, auto_cita)
  values
    (p_org, 'nuevo',         'Nuevo',          '🆕', '#6b7280', 10, true, false),
    (p_org, 'calificado',    'Calificado',     '🔥', '#d1352a', 20, true, false),
    (p_org, 'cotizado',      'Cotizado',       '🧾', '#0891b2', 25, true, false),
    (p_org, 'cita_agendada', 'Cita agendada',  '📅', '#7c3aed', 30, true, true),
    (p_org, 'negociacion',   'Negociación',    '🤝', '#ea580c', 35, true, false),
    (p_org, 'lote_separado', 'Lote separado',  '📌', '#16a34a', 38, true, false),
    (p_org, 'por_depositar', 'Por depositar',  '📦', '#e0a83f', 40, true, false),
    (p_org, 'venta',         'Venta',          '🛒', '#3763d6', 50, true, false),
    (p_org, 'seguimiento',   'En seguimiento', '🔁', '#0e7490', 60, true, false),
    (p_org, 'nutricion',     'Nutrición',      '❄️', '#64748b', 70, true, false),
    (p_org, 'lead_perdido',  'Lead perdido',   '🏷️', '#6b7280', 80, true, false)
  on conflict (organization_id, key) do nothing;
$$;

-- ¿La columna se ve en el canal? Sin fila (empresa sin columnas) = sí.
create or replace function public.etapa_visible(p_key text, p_vendor uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select coalesce((
    select (cardinality(s.vendor_ids) = 0 or p_vendor = any(s.vendor_ids)) and not (p_vendor = any(s.hidden_vendor_ids))
      from public.pipeline_stages s join public.vendors v on v.id = p_vendor
     where s.organization_id = v.organization_id and s.key = coalesce(nullif(p_key, ''), 'nuevo')
  ), true);
$$;

-- Movimientos automáticos: solo a columnas visibles en el canal del lead.
create or replace function public.arm_prospect_before()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.label = 'CALIFICADO' and (tg_op = 'INSERT' or old.label is distinct from 'CALIFICADO') then
    -- En el recálculo masivo del scoring no se piden resúmenes (costarían IA por cada lead).
    if coalesce(current_setting('app.bulk_scoring', true), '') <> 'on' then
      new.resumen_ia_motivo := 'calificado';
    end if;
    if public.etapa_automatica(new.etapa) and public.etapa_rango(new.etapa) < 1 and coalesce(new.etapa, '') not in ('seguimiento', 'nutricion')
       and public.etapa_visible('calificado', new.vendor_id) then
      new.etapa := 'calificado';
    end if;
  end if;

  -- La IA le dio una cotización para lo que eligió (memoria.enviado.cotizacion).
  if tg_op = 'UPDATE'
     and coalesce(new.memoria #>> '{enviado,cotizacion}', '') = 'true'
     and coalesce(old.memoria #>> '{enviado,cotizacion}', '') <> 'true'
     and public.etapa_automatica(new.etapa) and public.etapa_rango(new.etapa) < 2
     and coalesce(new.etapa, '') not in ('seguimiento', 'nutricion')
     and public.etapa_visible('cotizado', new.vendor_id) then
    new.etapa := 'cotizado';
  end if;

  if tg_op = 'UPDATE' and new.seguimiento is distinct from old.seguimiento then
    if new.seguimiento = 'activo' and public.etapa_automatica(new.etapa) and public.etapa_visible('seguimiento', new.vendor_id) then
      new.etapa_previa := case when new.etapa in ('seguimiento', 'nutricion') then null else new.etapa end;
      new.etapa := 'seguimiento';
    elsif new.seguimiento = 'nutricion' and public.etapa_automatica(new.etapa) and public.etapa_visible('nutricion', new.vendor_id) then
      new.etapa := 'nutricion';
    elsif new.seguimiento is null and new.etapa in ('seguimiento', 'nutricion') then
      new.etapa := coalesce(new.etapa_previa, case when new.label = 'CALIFICADO' and public.etapa_visible('calificado', new.vendor_id) then 'calificado' end);
      new.etapa_previa := null;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.arm_prospect_before() from public, anon, authenticated;

create or replace function public.arm_appointment_after()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  v_target text;
begin
  begin
    if new.status <> 'cancelada' then
      perform public.create_system_task(new.prospect_id, 'cita', 'Preparar ficha de la propiedad',
        'Visita: ' || to_char(new.scheduled_at at time zone 'America/Lima', 'DD/MM HH24:MI') || '. Prepara la ficha y confirma la dirección.',
        greatest(now(), new.scheduled_at - interval '1 day'));
      -- Columna que recibe las citas en el canal del lead (cita_agendada, o p. ej. "Entrevista agendada").
      select s.key into v_target
        from public.pipeline_stages s join public.prospects p on p.organization_id = s.organization_id
       where p.id = new.prospect_id and s.auto_cita and public.etapa_visible(s.key, p.vendor_id)
       order by s.position limit 1;
      update public.prospects
         set resumen_ia_motivo = 'cita',
             etapa = case when v_target is not null and public.etapa_automatica(etapa) then v_target else etapa end,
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

-- Embudo de reclutamiento para un canal: columnas propias y se ocultan las de venta en ese canal.
create or replace function public.apply_reclutamiento_pipeline(p_org uuid, p_vendor uuid)
returns void language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.pipeline_stages (organization_id, key, label, icon, color, position, is_system, vendor_ids, auto_cita)
  values
    (p_org, 'entrevista_agendada', 'Entrevista agendada', '📅', '#7c3aed', 31, false, array[p_vendor], true),
    (p_org, 'entrevistado',        'Entrevistado',        '🗣️', '#0891b2', 32, false, array[p_vendor], false),
    (p_org, 'en_capacitacion',     'En capacitación',     '🎓', '#ea580c', 33, false, array[p_vendor], false),
    (p_org, 'incorporado',         'Incorporado',         '🤝', '#16a34a', 34, false, array[p_vendor], false)
  on conflict (organization_id, key) do update
    set vendor_ids = array(select distinct unnest(public.pipeline_stages.vendor_ids || array[p_vendor]));
  update public.pipeline_stages
     set hidden_vendor_ids = array(select distinct unnest(hidden_vendor_ids || array[p_vendor]))
   where organization_id = p_org
     and key in ('calificado', 'cotizado', 'cita_agendada', 'negociacion', 'lote_separado', 'por_depositar', 'venta');
  update public.vendors set scoring_perfil = 'reclutamiento' where id = p_vendor;
end;
$$;
revoke all on function public.apply_reclutamiento_pipeline(uuid, uuid) from public, anon, authenticated;

drop function if exists public.apply_rubro_template(text);
drop function if exists public.apply_rubro_template_for(uuid, text);

-- Carga la plantilla en los canales elegidos (vacío = todos). Un campo que ya existe no se duplica:
-- si estaba limitado a otros canales, se le suman estos.
create or replace function public.apply_rubro_template_for(p_org uuid, p_rubro text, p_vendor_ids uuid[] default '{}')
returns integer language plpgsql security definer set search_path = ''
as $$
declare
  n integer;
  v uuid;
begin
  if cardinality(p_vendor_ids) = 0 then
    update public.organizations set rubro = p_rubro where id = p_org;
    update public.vendors set rubro = p_rubro where organization_id = p_org;
  else
    update public.vendors set rubro = p_rubro where organization_id = p_org and id = any(p_vendor_ids);
  end if;
  insert into public.custom_fields (organization_id, key, name, field_type, category, ai_hint, options, position, ai_fill, template, vendor_ids)
  select p_org, t.key, t.name, t.field_type, t.category, t.ai_hint, t.options, t."position", true, p_rubro, p_vendor_ids
    from public.rubro_template(p_rubro) t
   where not exists (select 1 from public.custom_fields c where c.organization_id = p_org and c.key = t.key);
  get diagnostics n = row_count;
  update public.custom_fields c
     set vendor_ids = array(select distinct unnest(c.vendor_ids || p_vendor_ids))
   where c.organization_id = p_org and cardinality(c.vendor_ids) > 0 and cardinality(p_vendor_ids) > 0
     and c.key in (select t.key from public.rubro_template(p_rubro) t);
  if p_rubro = 'reclutamiento' then
    foreach v in array p_vendor_ids loop
      perform public.apply_reclutamiento_pipeline(p_org, v);
    end loop;
  end if;
  return n;
end;
$$;
revoke all on function public.apply_rubro_template_for(uuid, text, uuid[]) from public, anon, authenticated;

create or replace function public.apply_rubro_template(p_rubro text, p_vendor_ids uuid[] default '{}')
returns integer language plpgsql security definer set search_path = ''
as $$
begin
  if public.current_org_id() is null or not public.is_org_admin() then
    raise exception 'SOLO_ADMIN: solo el administrador de la empresa puede cargar una plantilla';
  end if;
  if p_rubro not in ('lotes', 'inmobiliaria', 'autos', 'educacion', 'salud', 'servicios', 'reclutamiento') then
    raise exception 'RUBRO_INVALIDO: %', p_rubro;
  end if;
  if p_rubro = 'reclutamiento' and cardinality(p_vendor_ids) = 0 then
    raise exception 'ELIGE_CANAL: la plantilla de reclutamiento se carga en un canal específico';
  end if;
  if exists (select 1 from unnest(p_vendor_ids) x where not exists (
      select 1 from public.vendors v where v.id = x and v.organization_id = public.current_org_id())) then
    raise exception 'CANAL_INVALIDO: el canal no es de tu empresa';
  end if;
  return public.apply_rubro_template_for(public.current_org_id(), p_rubro, p_vendor_ids);
end;
$$;
revoke all on function public.apply_rubro_template(text, uuid[]) from public, anon;
grant execute on function public.apply_rubro_template(text, uuid[]) to authenticated;

-- ── 3. Scoring por canal ─────────────────────────────────────────────────────
create or replace function public.score_signals_in(p_text text, p_perfil text)
returns text[] language sql immutable set search_path = ''
as $$
  select case when p_perfil = 'reclutamiento' then array_remove(array[
      case when t ~ '(experiencia|he trabajado|trabaj[eé] (en|como)|vend[ií] |\mvendo\M|años (en|vendiendo)|asesor(a)? (de|inmobiliari|comercial))' then 'experiencia' end,
      case when t ~ '(tiempo completo|medio tiempo|part time|full time|fines de semana|puedo empezar|cu[aá]ndo empiezo|disponibilidad (inmediata|horaria))' then 'disponibilidad_horaria' end,
      case when t ~ '(\mcv\M|curr[ií]cul|hoja de vida)' then 'cv' end,
      case when t ~ '(comisi[oó]n|sueldo|cu[aá]nto (se )?gana|cu[aá]nto pagan|remunera|pago fijo)' then 'pago' end,
      case when t ~ '(lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|\m\d{1,2} ?(am|pm|a\.m|p\.m)|\m\d{1,2}:\d{2})' then 'fecha' end,
      case when t ~ '(hablar con (un |una )?(asesor|persona|encargad|reclutador)|ll[aá]mame|me (pueden|puedes) llamar)' then 'humano' end
    ], null)
    else public.score_signals_in(p_text) end
  from (select lower(coalesce(p_text, '')) as t) x;
$$;

create or replace function public.score_on_message()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  v_sig text[];
  v_perfil text;
begin
  if new.role = 'user' then
    begin
      select v.scoring_perfil into v_perfil from public.prospects p join public.vendors v on v.id = p.vendor_id where p.id = new.prospect_id;
      if coalesce(v_perfil, 'ventas') <> 'ninguno' then
        v_sig := public.score_signals_in(new.content, coalesce(v_perfil, 'ventas'));
        if cardinality(v_sig) > 0 then
          perform public.add_score_signals(new.prospect_id, v_sig);
        end if;
      end if;
    exception when others then
      raise warning '[score_on_message] %', sqlerrm;
    end;
  end if;
  return new;
end;
$$;
revoke all on function public.score_on_message() from public, anon, authenticated;

-- Pesos de las señales de reclutamiento (los que la empresa ya configuró se respetan).
alter table public.followup_settings alter column scoring_pesos set default
  '{"precio":10,"cotizacion":15,"financiamiento":10,"documentacion":10,"disponibilidad":10,"visita":20,"fecha":15,"separacion":30,"humano":10,"cita":20,"ficha":10,"experiencia":20,"disponibilidad_horaria":15,"cv":25,"pago":10}'::jsonb;
update public.followup_settings
   set scoring_pesos = '{"experiencia":20,"disponibilidad_horaria":15,"cv":25,"pago":10}'::jsonb || scoring_pesos;
