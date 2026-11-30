import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// Redirección de las fichas con seguimiento (migración 20261130500000_fichas_con_seguimiento.sql).
// Pública (verify_jwt=false): la abre el lead desde WhatsApp. Vercel reenvía https://<panel>/l/<code>
// a /functions/v1/track-link?c=<code>. Registra la visita con register_link_click() y redirige (302)
// a la ficha real. Bots, vistas previas de link y HEAD no cuentan como visita.

const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const BOT_UA =
  /bot|crawl|spider|slurp|preview|whatsapp|facebookexternalhit|facebot|meta-external|telegram|slack|discord|twitter|linkedin|skype|pinterest|embedly|curl|wget|python|axios|node-fetch|undici|go-http|okhttp|java\/|headless|lighthouse/i;

const notFound = () =>
  new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Enlace no válido</title><body style="font-family:system-ui;padding:40px;text-align:center;color:#334155"><h2>Este enlace ya no está disponible</h2><p>Escríbenos por WhatsApp y te enviamos la información.</p></body>',
    { status: 404, headers: { 'content-type': 'text/html; charset=utf-8' } }
  );

Deno.serve(async (req: Request) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method Not Allowed', { status: 405 });

  const url = new URL(req.url);
  const code = (url.searchParams.get('c') ?? url.pathname.split('/').pop() ?? '').trim().toLowerCase();
  if (!/^[a-z0-9]{6,16}$/.test(code)) return notFound();

  const ua = req.headers.get('user-agent') ?? '';
  const count = req.method === 'GET' && ua !== '' && !BOT_UA.test(ua);

  const { data: target, error } = await supabase.rpc('register_link_click', { p_code: code, p_user_agent: ua, p_count: count });
  if (error) console.error('[track-link] no se pudo registrar', code, error.message);
  if (!target || typeof target !== 'string' || !/^https?:\/\//i.test(target)) return notFound();

  return new Response(null, {
    status: 302,
    headers: { location: target, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
});
