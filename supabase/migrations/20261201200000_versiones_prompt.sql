-- Versiones del prompt comercial de cada canal: historial, autor, nota y restauración.
--
-- Cada cambio de vendors.system_prompt (desde cualquier camino) guarda una versión nueva con el
-- trigger vendor_prompt_version. update-vendor-ai completa quién la hizo (created_by y nombre) y la
-- nota, porque escribe con service_role y auth.uid() ahí es null. La versión activa es la última.
-- Restaurar = guardar como prompt actual el texto de una versión anterior (queda como versión nueva).
-- El texto completo de cada versión solo lo ve quien puede configurar la IA.

create table public.prompt_versions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  vendor_id uuid not null references public.vendors (id) on delete cascade,
  version integer not null,
  content text,
  note text,
  created_by uuid default auth.uid(),
  created_by_name text,
  created_at timestamptz not null default now(),
  constraint prompt_versions_unique unique (vendor_id, version)
);
create index idx_prompt_versions_vendor on public.prompt_versions (vendor_id, version desc);

alter table public.prompt_versions enable row level security;
revoke all on public.prompt_versions from authenticated;
grant select on public.prompt_versions to authenticated;
create policy prompt_versions_select on public.prompt_versions for select to authenticated
  using (organization_id = (select public.current_org_id()) and (select public.has_permission('config.ai_settings')));

create or replace function public.vendor_prompt_version()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'INSERT' or new.system_prompt is distinct from old.system_prompt then
    insert into public.prompt_versions (organization_id, vendor_id, version, content, created_by)
    values (
      new.organization_id, new.id,
      coalesce((select max(version) from public.prompt_versions where vendor_id = new.id), 0) + 1,
      new.system_prompt, auth.uid()
    );
  end if;
  return null;
end;
$$;
revoke all on function public.vendor_prompt_version() from public, anon, authenticated;

drop trigger if exists vendor_prompt_version on public.vendors;
create trigger vendor_prompt_version
  after insert or update of system_prompt on public.vendors
  for each row execute function public.vendor_prompt_version();

-- Versión 1 = el prompt que cada canal tiene hoy.
insert into public.prompt_versions (organization_id, vendor_id, version, content, note, created_by, created_at)
select v.organization_id, v.id, 1, v.system_prompt, 'Versión inicial (al activar el historial)', null, now()
  from public.vendors v
 where not exists (select 1 from public.prompt_versions pv where pv.vendor_id = v.id);
