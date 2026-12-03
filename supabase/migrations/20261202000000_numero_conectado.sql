-- Número de WhatsApp realmente vinculado a un canal QR (Evolution).
-- vendors.phone_number NO sirve para esto: es el teléfono del asesor que recibe los avisos de lead
-- calificado. connected_phone lo llenan las Edge Functions con el dueño de la sesión que informa
-- Evolution (ownerJid) cada vez que el canal pasa a "open", y el panel lo muestra en Canales.
alter table public.vendors add column if not exists connected_phone text;

grant select (connected_phone) on public.vendors to authenticated;
