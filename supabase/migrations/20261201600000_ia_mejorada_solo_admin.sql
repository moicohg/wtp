-- Interruptor "IA mejorada" por canal (vendors.agente_v2) en Canales.
--
-- Quien tiene config.manage_channels o config.ai_settings puede editar el canal, pero pasar un canal a
-- la IA mejorada (Fase 1: memoria, antibucle, ficha) o devolverlo a la anterior lo decide solo el
-- administrador de la empresa. Edge Functions y migraciones (sin sesión de usuario) quedan fuera.

create or replace function public.guard_agente_v2()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.agente_v2 is distinct from old.agente_v2 and auth.uid() is not null and not public.is_org_admin() then
    raise exception 'SOLO_ADMIN: solo el administrador de la empresa puede cambiar la IA mejorada del canal';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_agente_v2() from public, anon, authenticated;

drop trigger if exists guard_agente_v2 on public.vendors;
create trigger guard_agente_v2
  before update of agente_v2 on public.vendors
  for each row execute function public.guard_agente_v2();
