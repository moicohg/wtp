-- Fichas con seguimiento: links cortos por lead que avisan cuando el lead abre la ficha de una propiedad.
--
-- El asesor inserta desde el chat (📎 › Ficha con seguimiento) un link https://<panel>/l/<code> que
-- redirige a la ficha real (URL del producto o una pegada a mano). Vercel reenvía /l/<code> a la
-- Edge Function track-link, que registra la visita con register_link_click() y redirige.
-- Cada visita real (se ignoran bots y vistas previas, y recargas de menos de 30 s):
--   * suma prospects.fichas_vistas y, en las 3 primeras visitas de cada link, +5 al score
--     (si el lead tiene rúbrica de calificación, el score lo recalcula la rúbrica: queda fichas_vistas,
--     que la Agenda usa para subir la prioridad)
--   * etiqueta el interés en el lead ("Interés: <propiedad>")
--   * al llegar a fichas_interes_clicks visitas (3 por defecto): tarea "Llamar hoy" y aviso por
--     WhatsApp al asesor (lead-alerts)
--   * si la empresa lo activa (fichas_msg_enabled), 20 min después de la primera visita y si el lead
--     no escribió, automation-runner le escribe sobre esa propiedad (solo canales QR).

alter table public.products
  add column if not exists url text;
alter table public.products drop constraint if exists products_url_check;
alter table public.products
  add constraint products_url_check check (url is null or url ~* '^https?://[^\s]+$');

alter table public.prospects
  add column if not exists fichas_vistas integer not null default 0;

alter table public.followup_settings
  add column if not exists fichas_interes_clicks integer not null default 3,
  add column if not exists fichas_msg_enabled boolean not null default false,
  add column if not exists fichas_msg text not null default
    E'Hola {{nombre}} 👋 Vi que revisaste {{propiedad}}. ¿Qué te pareció? Si te interesa, coordinamos una visita 🏡';
alter table public.followup_settings drop constraint if exists followup_settings_fichas_check;
alter table public.followup_settings
  add constraint followup_settings_fichas_check check (fichas_interes_clicks between 2 and 10);

alter table public.tasks drop constraint if exists tasks_kind_check;
alter table public.tasks
  add constraint tasks_kind_check check (kind in ('manual', 'calificado', 'silencio', 'reactivado', 'cita', 'reconfirmar', 'asistencia', 'no_asistio', 'interes'));

-- ── Links ────────────────────────────────────────────────────────────────────
create table public.tracked_links (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  prospect_id uuid not null references public.prospects (id) on delete cascade,
  product_id uuid references public.products (id) on delete set null,
  code text not null unique default substr(md5(gen_random_uuid()::text), 1, 10),
  label text not null,
  target_url text not null,
  clicks integer not null default 0,
  first_click_at timestamptz,
  last_click_at timestamptz,
  interest_alert_pending boolean not null default false,
  followup_msg_sent_at timestamptz,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  constraint tracked_links_url_check check (target_url ~* '^https?://[^\s]+$'),
  constraint tracked_links_label_check check (char_length(label) between 1 and 120)
);
create index idx_tracked_links_prospect on public.tracked_links (prospect_id);
create index idx_tracked_links_organization on public.tracked_links (organization_id);

create trigger tracked_links_set_org before insert on public.tracked_links
  for each row execute function public.set_org_from_prospect();

alter table public.tracked_links enable row level security;
revoke truncate, references, trigger on public.tracked_links from authenticated;
create policy tracked_links_select on public.tracked_links for select to authenticated
  using (public.can_access_prospect_id(prospect_id));
create policy tracked_links_insert on public.tracked_links for insert to authenticated
  with check (public.can_access_prospect_id(prospect_id));
create policy tracked_links_delete on public.tracked_links for delete to authenticated
  using (public.can_access_prospect_id(prospect_id));
-- Los contadores los escribe solo el sistema.
revoke update on public.tracked_links from authenticated;

alter publication supabase_realtime add table public.tracked_links;

create table public.link_clicks (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  link_id uuid not null references public.tracked_links (id) on delete cascade,
  user_agent text,
  created_at timestamptz not null default now()
);
create index idx_link_clicks_link on public.link_clicks (link_id, created_at desc);
alter table public.link_clicks enable row level security;
revoke all on public.link_clicks from authenticated;
grant select on public.link_clicks to authenticated;
create policy link_clicks_select on public.link_clicks for select to authenticated
  using (organization_id = (select public.current_org_id()));

-- ── Visita (la llama track-link con service_role) ───────────────────────────
-- Devuelve la URL de destino (null si el código no existe). p_count = false para bots y vistas previas.
create or replace function public.register_link_click(p_code text, p_user_agent text, p_count boolean)
returns text language plpgsql security definer set search_path = ''
as $$
declare
  l public.tracked_links;
  n integer;
  v_thr integer;
  v_tag text;
begin
  select * into l from public.tracked_links where code = p_code;
  if not found then
    return null;
  end if;
  if not p_count or (l.last_click_at is not null and now() - l.last_click_at < interval '30 seconds') then
    return l.target_url;
  end if;

  update public.tracked_links
     set clicks = clicks + 1, first_click_at = coalesce(first_click_at, now()), last_click_at = now()
   where id = l.id
  returning clicks into n;
  insert into public.link_clicks (organization_id, link_id, user_agent) values (l.organization_id, l.id, left(p_user_agent, 300));

  begin
    v_tag := 'Interés: ' || left(l.label, 40);
    update public.prospects
       set fichas_vistas = fichas_vistas + 1,
           score = case when n <= 3 then least(100, coalesce(score, 0) + 5) else score end,
           etiquetas = case when v_tag = any(coalesce(etiquetas, '{}')) then etiquetas else array_append(coalesce(etiquetas, '{}'), v_tag) end
     where id = l.prospect_id;

    v_thr := coalesce((select fichas_interes_clicks from public.followup_settings where organization_id = l.organization_id), 3);
    if n = v_thr then
      update public.tracked_links set interest_alert_pending = true where id = l.id;
      perform public.create_system_task(l.prospect_id, 'interes', 'Llamar hoy: vio la ficha ' || n || ' veces',
        'Abrió "' || l.label || '" ' || n || ' veces. Está interesado: llámalo hoy.', now());
    end if;
  exception when others then
    raise warning '[register_link_click] %', sqlerrm;
  end;
  return l.target_url;
end;
$$;
revoke all on function public.register_link_click(text, text, boolean) from public, anon, authenticated;
grant execute on function public.register_link_click(text, text, boolean) to service_role;

-- ── Aviso al asesor (lead-alerts) ────────────────────────────────────────────
create or replace function public.link_interest_alerts()
returns table (
  link_id uuid, prospect_id uuid, organization_id uuid, vendor_id uuid, vendor_name text,
  lead_name text, lead_phone text, label text, clicks integer, agent_phone text, alert_phones text[]
)
language sql stable security definer set search_path = ''
as $$
  select l.id, p.id, p.organization_id, p.vendor_id, v.name,
         coalesce(nullif(p.nombre, ''), p.phone), p.phone, l.label, l.clicks,
         a.phone, coalesce(s.alert_phones, '{}')
  from public.tracked_links l
  join public.prospects p on p.id = l.prospect_id
  join public.vendors v on v.id = p.vendor_id
  join public.organizations o on o.id = p.organization_id
  left join public.agents a on a.id = coalesce(p.handled_by_agent_id, v.assigned_agent_id)
  left join public.availability_settings s on s.organization_id = p.organization_id
  where l.interest_alert_pending and o.is_active
  limit 100;
$$;
revoke all on function public.link_interest_alerts() from public, anon, authenticated;
grant execute on function public.link_interest_alerts() to service_role;

-- ── Mensaje al lead sobre la propiedad (automation-runner) ──────────────────
create or replace function public.claim_link_followups()
returns table (link_id uuid, prospect_id uuid, vendor_id uuid, phone text, nombre text, label text, template text)
language sql security definer set search_path = ''
as $$
  with due as (
    select distinct on (p.id) l.id, f.fichas_msg
      from public.tracked_links l
      join public.followup_settings f on f.organization_id = l.organization_id and f.fichas_msg_enabled
      join public.prospects p on p.id = l.prospect_id
      join public.vendors v on v.id = p.vendor_id and v.channel_type = 'evolution'
      join public.organizations o on o.id = l.organization_id
     where o.is_active
       and (o.plan_expires_at is null or o.plan_expires_at >= (now() at time zone 'America/Lima')::date)
       and p.estado_conversacion = 'activo'
       and l.followup_msg_sent_at is null
       and l.first_click_at <= now() - interval '20 minutes'
       and l.first_click_at > now() - interval '24 hours'
       -- si el lead ya escribió después de abrir la ficha, la conversación sigue sola
       and not exists (select 1 from public.messages m where m.prospect_id = p.id and m.role = 'user' and m.created_at > l.first_click_at)
       -- una sola vez por lead al día, aunque abra varias fichas
       and not exists (select 1 from public.tracked_links o2 where o2.prospect_id = p.id and o2.followup_msg_sent_at > now() - interval '24 hours')
     order by p.id, l.first_click_at
     limit 50
  ),
  claimed as (
    update public.tracked_links l set followup_msg_sent_at = now()
      from due where l.id = due.id
    returning l.id, l.prospect_id, l.label, due.fichas_msg
  )
  select c.id, c.prospect_id, p.vendor_id, p.phone, p.nombre, c.label, c.fichas_msg
    from claimed c join public.prospects p on p.id = c.prospect_id;
$$;
revoke all on function public.claim_link_followups() from public, anon, authenticated;
grant execute on function public.claim_link_followups() to service_role;
