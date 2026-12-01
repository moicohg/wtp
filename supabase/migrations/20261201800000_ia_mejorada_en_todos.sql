-- IA mejorada en todos los canales (pedido del usuario, 2026-12-01).
-- Se activa en los canales existentes y los canales nuevos nacen con ella encendida. Se puede apagar
-- por canal en Canales › "✨ IA mejorada" (solo el administrador); la lógica anterior sigue disponible
-- en _shared/legacy-ai.ts para esos casos.
alter table public.vendors alter column agente_v2 set default true;
update public.vendors set agente_v2 = true where not agente_v2;
