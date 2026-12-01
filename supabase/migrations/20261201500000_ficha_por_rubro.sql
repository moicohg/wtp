-- Ficha del prospecto por rubro: núcleo universal + campos del negocio que llena la IA.
--
-- El CRM es para cualquier negocio, así que la ficha no tiene campos de lotes fijos en el código:
--   * Núcleo (igual para todos): datos del lead + prospects.memoria (intención, estado, cita, material
--     enviado, siguiente acción). Ya existe desde 20261201000000.
--   * Campos del rubro: son los campos personalizados de cada empresa (custom_fields), ahora con
--     clave para la IA (key), categoría, orden, "la IA lo llena" (ai_fill) e instrucción (ai_hint).
--     La IA de la Fase 1 recibe los campos ai_fill de la empresa y devuelve sus valores en "campos".
--   * Origen de cada valor en prospects.custom_field_meta: {"<field_id>": {"origen": "ia"|"asesor", "at": …}}.
--     Lo que confirma un asesor la IA no lo sobrescribe.
--   * Plantillas por rubro (rubro_template): lotes, inmobiliaria, autos, educacion, salud, servicios.
--     apply_rubro_template() las carga en la empresa del admin sin duplicar campos (por key).
-- Zeben Inmobiliaria arranca con la plantilla de terrenos y lotes.

alter table public.custom_fields
  add column if not exists key text,
  add column if not exists category text,
  add column if not exists position integer not null default 100,
  add column if not exists ai_fill boolean not null default false,
  add column if not exists ai_hint text,
  add column if not exists template text;
alter table public.custom_fields drop constraint if exists custom_fields_key_check;
alter table public.custom_fields
  add constraint custom_fields_key_check check (key is null or key ~ '^[a-z][a-z0-9_]{1,39}$');
create unique index if not exists uq_custom_fields_org_key on public.custom_fields (organization_id, key) where key is not null;

alter table public.organizations add column if not exists rubro text;
alter table public.organizations drop constraint if exists organizations_rubro_check;
alter table public.organizations
  add constraint organizations_rubro_check check (rubro is null or rubro in ('lotes', 'inmobiliaria', 'autos', 'educacion', 'salud', 'servicios'));

alter table public.prospects add column if not exists custom_field_meta jsonb not null default '{}'::jsonb;
grant update (custom_field_meta) on public.prospects to authenticated;

-- ── Plantillas ───────────────────────────────────────────────────────────────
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
    ('servicios', 'monto_cotizado', 'Monto cotizado', 'number', 'Cotización', 'monto que TÚ le diste en un mensaje, exactamente igual', null, 50)
  ) as t(rubro, key, name, field_type, category, ai_hint, options, pos)
  where t.rubro = p_rubro;
$$;

create or replace function public.apply_rubro_template_for(p_org uuid, p_rubro text)
returns integer language plpgsql security definer set search_path = ''
as $$
declare
  n integer;
begin
  update public.organizations set rubro = p_rubro where id = p_org;
  insert into public.custom_fields (organization_id, key, name, field_type, category, ai_hint, options, position, ai_fill, template)
  select p_org, t.key, t.name, t.field_type, t.category, t.ai_hint, t.options, t."position", true, p_rubro
    from public.rubro_template(p_rubro) t
   where not exists (select 1 from public.custom_fields c where c.organization_id = p_org and c.key = t.key);
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke all on function public.apply_rubro_template_for(uuid, text) from public, anon, authenticated;

-- Botón del panel (Centro IA › Ficha): carga la plantilla en la empresa del admin.
create or replace function public.apply_rubro_template(p_rubro text)
returns integer language plpgsql security definer set search_path = ''
as $$
begin
  if public.current_org_id() is null or not public.is_org_admin() then
    raise exception 'SOLO_ADMIN: solo el administrador de la empresa puede cargar una plantilla';
  end if;
  if p_rubro not in ('lotes', 'inmobiliaria', 'autos', 'educacion', 'salud', 'servicios') then
    raise exception 'RUBRO_INVALIDO: %', p_rubro;
  end if;
  return public.apply_rubro_template_for(public.current_org_id(), p_rubro);
end;
$$;
revoke all on function public.apply_rubro_template(text) from public, anon;
grant execute on function public.apply_rubro_template(text) to authenticated;

-- Zeben Inmobiliaria: terrenos y lotes.
select public.apply_rubro_template_for(id, 'lotes') from public.organizations where name = 'Zeben Inmobiliaria';
