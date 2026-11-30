-- Tablero por avance de la venta, con etapas que se mueven solas y columnas propias por empresa.
--
-- Antes prospects.etapa mezclaba temperatura (frio/tibio/caliente) con avance (por_depositar, venta,
-- lead_perdido). La temperatura ya vive en prospects.label (la calificación de la IA), así que la
-- etapa pasa a ser solo el avance:
--   Nuevo → Calificado → Cita agendada → Por depositar → Venta · En seguimiento · Nutrición · Lead perdido
-- "Nuevo" se guarda como etapa null (así entran los leads desde los webhooks, sin tocarlos).
-- Los leads en frio/tibio/caliente pasan a Nuevo; su temperatura se sigue viendo en la etiqueta.
--
-- Movimiento automático (solo sobre etapas "automáticas": Nuevo, Calificado, Cita agendada,
-- En seguimiento, Nutrición). Nunca saca a un lead de Por depositar, Venta, Lead perdido ni de una
-- columna creada por la empresa: eso lo decide una persona.
--   * la IA lo califica (label CALIFICADO)        → Calificado (si no tenía ya cita)
--   * se agenda una cita                          → Cita agendada
--   * entra al seguimiento automático por silencio → En seguimiento (se recuerda la etapa anterior)
--   * termina la cadencia sin responder           → Nutrición
--   * responde estando en seguimiento o nutrición → vuelve a la etapa que tenía antes
--
-- pipeline_stages: las columnas de cada empresa. Las del sistema (is_system) no se borran ni cambian
-- de clave, pero se pueden renombrar, recolorear y reordenar. El admin de la empresa puede agregar
-- columnas propias; al borrar una, sus leads vuelven a Nuevo.

-- ── Columnas por empresa ─────────────────────────────────────────────────────
create table public.pipeline_stages (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null default public.current_org_id()
    references public.organizations (id) on delete cascade,
  key text not null default ('c_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 10)),
  label text not null,
  icon text not null default '🏷️',
  color text not null default '#6b7280',
  position integer not null default 100,
  is_system boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint pipeline_stages_label_check check (char_length(label) between 1 and 40),
  constraint pipeline_stages_color_check check (color ~ '^#[0-9a-fA-F]{6}$'),
  constraint pipeline_stages_icon_check check (char_length(icon) between 1 and 8),
  constraint pipeline_stages_key_unique unique (organization_id, key)
);
create index idx_pipeline_stages_organization on public.pipeline_stages (organization_id);

create trigger set_pipeline_stages_updated_at before update on public.pipeline_stages
  for each row execute function public.set_updated_at();

-- Las columnas del sistema conservan su clave; una columna propia no puede volverse del sistema.
create or replace function public.guard_pipeline_stage()
returns trigger language plpgsql set search_path = ''
as $$
begin
  if new.key is distinct from old.key or new.is_system is distinct from old.is_system
     or new.organization_id is distinct from old.organization_id then
    raise exception 'ETAPA_FIJA: no se puede cambiar la clave ni el tipo de una etapa';
  end if;
  return new;
end;
$$;
create trigger guard_pipeline_stage before update on public.pipeline_stages
  for each row execute function public.guard_pipeline_stage();

-- Al borrar una columna propia, sus leads vuelven a Nuevo.
create or replace function public.pipeline_stage_deleted()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  update public.prospects set etapa = null
   where organization_id = old.organization_id and etapa = old.key;
  return old;
end;
$$;
revoke all on function public.pipeline_stage_deleted() from public, anon, authenticated;
create trigger pipeline_stage_deleted after delete on public.pipeline_stages
  for each row execute function public.pipeline_stage_deleted();

alter table public.pipeline_stages enable row level security;
revoke truncate, references, trigger on public.pipeline_stages from authenticated;

create policy pipeline_stages_select on public.pipeline_stages for select to authenticated
  using (organization_id = (select public.current_org_id()));
create policy pipeline_stages_insert on public.pipeline_stages for insert to authenticated
  with check (organization_id = (select public.current_org_id()) and (select public.is_org_admin()) and not is_system);
create policy pipeline_stages_update on public.pipeline_stages for update to authenticated
  using (organization_id = (select public.current_org_id()) and (select public.is_org_admin()));
create policy pipeline_stages_delete on public.pipeline_stages for delete to authenticated
  using (organization_id = (select public.current_org_id()) and (select public.is_org_admin()) and not is_system);

-- Columnas del sistema para una empresa (idempotente).
create or replace function public.seed_pipeline_stages(p_org uuid)
returns void language sql security definer set search_path = ''
as $$
  insert into public.pipeline_stages (organization_id, key, label, icon, color, position, is_system)
  values
    (p_org, 'nuevo',         'Nuevo',          '🆕', '#6b7280', 10, true),
    (p_org, 'calificado',    'Calificado',     '🔥', '#d1352a', 20, true),
    (p_org, 'cita_agendada', 'Cita agendada',  '📅', '#7c3aed', 30, true),
    (p_org, 'por_depositar', 'Por depositar',  '📦', '#e0a83f', 40, true),
    (p_org, 'venta',         'Venta',          '🛒', '#3763d6', 50, true),
    (p_org, 'seguimiento',   'En seguimiento', '🔁', '#0e7490', 60, true),
    (p_org, 'nutricion',     'Nutrición',      '❄️', '#64748b', 70, true),
    (p_org, 'lead_perdido',  'Lead perdido',   '🏷️', '#6b7280', 80, true)
  on conflict (organization_id, key) do nothing;
$$;
revoke all on function public.seed_pipeline_stages(uuid) from public, anon, authenticated;

create or replace function public.seed_pipeline_stages_on_org()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  perform public.seed_pipeline_stages(new.id);
  return null;
end;
$$;
revoke all on function public.seed_pipeline_stages_on_org() from public, anon, authenticated;
create trigger seed_pipeline_stages after insert on public.organizations
  for each row execute function public.seed_pipeline_stages_on_org();

select public.seed_pipeline_stages(id) from public.organizations;

-- ── Datos existentes ─────────────────────────────────────────────────────────
-- Los ajustes de datos de esta migración no cuentan como actividad del lead: no cambian updated_at
-- (las listas se ordenan por esa fecha). Se reactiva al final.
alter table public.prospects disable trigger trg_prospects_updated_at;

-- La temperatura ya está en label: frio/tibio/caliente pasan a Nuevo. 'perdido' (dato viejo) = Lead perdido.
update public.prospects set etapa = null where etapa in ('frio', 'tibio', 'caliente', 'nuevo', '');
update public.prospects set etapa = 'lead_perdido' where etapa = 'perdido';

-- Etapa a la que vuelve el lead cuando responde estando en seguimiento o nutrición. La escribe el sistema.
alter table public.prospects add column if not exists etapa_previa text;

-- ── Movimiento automático ────────────────────────────────────────────────────
-- Etapas que el sistema puede cambiar sola (null = Nuevo).
create or replace function public.etapa_automatica(p_etapa text)
returns boolean language sql immutable set search_path = ''
as $$
  select coalesce(p_etapa, '') in ('', 'nuevo', 'frio', 'tibio', 'caliente', 'calificado', 'cita_agendada', 'seguimiento', 'nutricion');
$$;

-- Reemplaza la versión de 20261130100000: además de pedir el resumen, mueve la etapa.
create or replace function public.arm_prospect_before()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  -- Calificado por la IA.
  if new.label = 'CALIFICADO' and (tg_op = 'INSERT' or old.label is distinct from 'CALIFICADO') then
    new.resumen_ia_motivo := 'calificado';
    if public.etapa_automatica(new.etapa) and coalesce(new.etapa, '') <> 'cita_agendada' then
      new.etapa := 'calificado';
    end if;
  end if;

  if tg_op = 'UPDATE' and new.seguimiento is distinct from old.seguimiento then
    if new.seguimiento = 'activo' and public.etapa_automatica(new.etapa) then
      new.etapa_previa := case when new.etapa in ('seguimiento', 'nutricion') then null else new.etapa end;
      new.etapa := 'seguimiento';
    elsif new.seguimiento = 'nutricion' and public.etapa_automatica(new.etapa) then
      new.etapa := 'nutricion';
    elsif new.seguimiento is null and new.etapa in ('seguimiento', 'nutricion') then
      -- Respondió (o salió del seguimiento): vuelve a donde estaba; si la IA ya lo calificó, a Calificado.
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
  before insert or update of label, seguimiento on public.prospects
  for each row execute function public.arm_prospect_before();

-- Reemplaza la versión de 20261130100000: la cita nueva también mueve a "Cita agendada".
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
             etapa = case when public.etapa_automatica(etapa) then 'cita_agendada' else etapa end
       where id = new.prospect_id;
    end if;
  exception when others then
    raise warning '[arm_appointment_after] %', sqlerrm;
  end;
  return null;
end;
$$;
revoke all on function public.arm_appointment_after() from public, anon, authenticated;

-- Los leads que hoy ya están calificados o con cita futura arrancan en su columna.
update public.prospects p set etapa = 'cita_agendada'
 where p.etapa is null
   and exists (select 1 from public.appointments a
                where a.prospect_id = p.id and a.status in ('por_confirmar', 'confirmada') and a.scheduled_at > now());
update public.prospects set etapa = 'calificado' where etapa is null and label = 'CALIFICADO';

alter table public.prospects enable trigger trg_prospects_updated_at;
