-- Toda cadencia se detiene cuando el lead responde, no solo las del seguimiento por silencio.
--
-- El panel promete "Automatizaciones multi-día que se pausan solas cuando el cliente responde", pero
-- hasta ahora las inscripciones manuales (botón ⚡) seguían mandando sus pasos aunque el lead ya
-- estuviera conversando. Desde ahora cualquier mensaje del lead cancela sus inscripciones activas con
-- exit_reason = 'respondio' y la conversación queda en manos del bot o del asesor.
-- El resto del trigger (salida del seguimiento por silencio y aviso al asesor) no cambia.

create or replace function public.followup_on_lead_reply()
returns trigger language plpgsql security definer set search_path = ''
as $$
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
  exception when others then
    raise warning '[followup_on_lead_reply] %', sqlerrm;
  end;
  return new;
end;
$$;
revoke all on function public.followup_on_lead_reply() from public, anon, authenticated;
