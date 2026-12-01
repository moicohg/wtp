import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { admin, getCaller, handleError, HttpError, json, preflight } from '../_shared/auth.ts';
import { askAI } from '../_shared/appointments.ts';
import { aiAllowed, getOrgUsage } from '../_shared/limits.ts';

// Resumen del lead para el asesor (prospects.resumen_ia), escrito con la IA del canal del lead.
// Dos formas de llamarla (migración 20261130100000_tareas_y_resumen_ia.sql):
//   * pg_cron cada 2 min con x-cron-secret: procesa los leads con resumen_ia_motivo (quedó calificado
//     o agendó una cita). Si la empresa activó followup_settings.resumen_whatsapp, se lo envía al
//     asesor responsable por WhatsApp.
//   * El panel, con la sesión del usuario y { prospect_id }: botón "Actualizar" de la ficha. Solo
//     funciona si el usuario puede ver ese lead (se comprueba con su propio RLS). No envía WhatsApp.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const EVOLUTION_API_URL = Deno.env.get('EVOLUTION_API_URL');
const EVOLUTION_API_KEY = Deno.env.get('EVOLUTION_API_KEY');

const SYSTEM = `Eres el asistente de un asesor comercial (por lo general inmobiliario). Lee la conversación de WhatsApp con un cliente y escribe un resumen para que el asesor lo atienda sin leer todo el chat.
Formato: máximo 6 viñetas cortas que empiecen con "• ", en español, sin títulos ni texto extra:
• Intención: qué busca y para qué (vivir, invertir, alquilar…)
• Presupuesto y forma de pago
• Zona y tipo de inmueble
• Urgencia o plazo
• Dudas u objeciones
• Próximo paso recomendado para el asesor
No inventes datos: si algo no aparece en la conversación, escribe "no indicado".`;

const MOTIVO_LABEL: Record<string, string> = { calificado: 'quedó calificado', cita: 'agendó una cita' };

interface Lead {
  id: string;
  organization_id: string;
  vendor_id: string;
  nombre: string | null;
  phone: string;
  handled_by_agent_id: string | null;
}

// Campos del rubro de la empresa (ficha del prospecto, migración 20261201500000).
async function fichaFields(orgId: string, vendorId: string): Promise<{ id: string; name: string }[]> {
  const { data } = await admin.from('custom_fields').select('id, name, vendor_ids').eq('organization_id', orgId).order('position');
  return (data ?? []).filter((f) => !f.vendor_ids?.length || f.vendor_ids.includes(vendorId));
}
function fichaLines(fields: { id: string; name: string }[], values: Record<string, unknown>): string[] {
  return fields
    .filter((f) => values[f.id] !== undefined && values[f.id] !== null && values[f.id] !== '')
    .map((f) => `${f.name}: ${Array.isArray(values[f.id]) ? (values[f.id] as unknown[]).join(', ') : String(values[f.id])}`);
}

async function summarize(prospectId: string): Promise<{ lead: Lead; summary: string; ficha: string[]; next: string | null } | null> {
  const { data: lead } = await admin
    .from('prospects')
    .select('id, organization_id, vendor_id, nombre, phone, handled_by_agent_id, tipo_operacion, zona, presupuesto, presupuesto_moneda, tipo_inmueble, horizonte_meses, score, label, notas, memoria, custom_field_values')
    .eq('id', prospectId)
    .maybeSingle();
  if (!lead) return null;

  const { data: vendor } = await admin
    .from('vendors')
    .select('ai_provider, ai_model, ai_api_key')
    .eq('id', lead.vendor_id)
    .maybeSingle();
  if (!vendor?.ai_api_key) throw new HttpError(409, 'El canal de este lead no tiene IA configurada');
  if (!aiAllowed(await getOrgUsage(admin, lead.organization_id))) throw new HttpError(409, 'Se agotó el cupo de IA del plan');

  const fields = await fichaFields(lead.organization_id, lead.vendor_id);

  const { data: rows } = await admin
    .from('messages')
    .select('role, content, created_at')
    .eq('prospect_id', prospectId)
    .order('created_at', { ascending: false })
    .limit(40);
  const chat = (rows ?? [])
    .reverse()
    .filter((m) => m.content)
    .map((m) => `${m.role === 'user' ? 'Cliente' : 'Nosotros'}: ${String(m.content).slice(0, 600)}`)
    .join('\n');
  if (!chat) return null;

  const known = [
    lead.tipo_operacion && `operación: ${lead.tipo_operacion}`,
    lead.zona && `zona: ${lead.zona}`,
    lead.presupuesto && `presupuesto: ${lead.presupuesto} ${lead.presupuesto_moneda ?? ''}`.trim(),
    lead.tipo_inmueble && `inmueble: ${lead.tipo_inmueble}`,
    lead.horizonte_meses && `plazo: ${lead.horizonte_meses} meses`,
    lead.notas && `notas del asesor: ${lead.notas}`,
    ...fichaLines(fields, lead.custom_field_values ?? {}),
  ].filter(Boolean).join('; ');

  const text = (await askAI(vendor, SYSTEM, `${known ? `Datos ya capturados: ${known}\n\n` : ''}Conversación:\n${chat}`, 450)).trim();
  if (!text) throw new HttpError(502, 'La IA no devolvió un resumen. Revisa la clave y el modelo del canal');

  await admin
    .from('prospects')
    .update({ resumen_ia: text.slice(0, 2000), resumen_ia_at: new Date().toISOString() })
    .eq('id', prospectId);
  return { lead: lead as Lead, summary: text, ficha: fichaLines(fields, lead.custom_field_values ?? {}), next: (lead.memoria as { proxima_accion?: string } | null)?.proxima_accion ?? null };
}

// Envía desde un canal QR conectado de la empresa (primero el del lead). Meta no sirve fuera de 24 h.
async function sendToAgent(lead: Lead, phone: string, text: string): Promise<boolean> {
  if (!EVOLUTION_API_URL || !EVOLUTION_API_KEY) return false;
  const { data } = await admin
    .from('vendors')
    .select('id, evolution_instance_id')
    .eq('organization_id', lead.organization_id)
    .eq('channel_type', 'evolution')
    .eq('evolution_connected', true);
  const senders = (data ?? [])
    .filter((v) => v.evolution_instance_id)
    .sort((a, b) => Number(b.id === lead.vendor_id) - Number(a.id === lead.vendor_id));
  for (const s of senders) {
    try {
      const r = await fetch(`${EVOLUTION_API_URL}/message/sendText/${encodeURIComponent(s.evolution_instance_id!)}`, {
        method: 'POST',
        headers: { apikey: EVOLUTION_API_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ number: phone, text }),
      });
      if (r.ok) return true;
    } catch (e) {
      console.warn('[lead-summary] no se pudo enviar por', s.evolution_instance_id, e);
    }
  }
  return false;
}

async function notifyAgent(lead: Lead, motivo: string, summary: string, ficha: string[] = [], next: string | null = null) {
  const { data: settings } = await admin
    .from('followup_settings')
    .select('resumen_whatsapp')
    .eq('organization_id', lead.organization_id)
    .maybeSingle();
  if (!settings?.resumen_whatsapp) return;

  const { data: vendor } = await admin.from('vendors').select('name, assigned_agent_id').eq('id', lead.vendor_id).maybeSingle();
  const agentId = lead.handled_by_agent_id ?? vendor?.assigned_agent_id;
  if (!agentId) return;
  const { data: agent } = await admin.from('agents').select('phone').eq('id', agentId).maybeSingle();
  const phone = (agent?.phone ?? '').replace(/\D/g, '');
  if (!phone) return;

  const name = lead.nombre || lead.phone;
  const fichaTxt = ficha.length ? `\n\n🗂 *Ficha*\n${ficha.map((l) => `• ${l}`).join('\n')}` : '';
  const nextTxt = next ? `\n\n➡️ *Siguiente acción:* ${next}` : '';
  const text = `📋 *Resumen del lead*\n${name} (${lead.phone}) ${MOTIVO_LABEL[motivo] ?? ''} en el canal ${vendor?.name ?? ''}.\n\n${summary}${fichaTxt}${nextTxt}`;
  await sendToAgent(lead, phone, text);
}

async function runCron(): Promise<Response> {
  const { data, error } = await admin.rpc('leads_needing_summary');
  if (error) {
    console.error('[lead-summary] no se pudo consultar:', error.message);
    return new Response('error', { status: 500 });
  }
  const result = { done: 0, skipped: 0, failed: 0 };
  for (const row of (data ?? []) as { prospect_id: string; motivo: string }[]) {
    // Se limpia el pedido antes de llamar a la IA: un fallo no debe reintentarse cada 2 minutos.
    await admin.from('prospects').update({ resumen_ia_motivo: null }).eq('id', row.prospect_id);
    try {
      const out = await summarize(row.prospect_id);
      if (!out) {
        result.skipped++;
        continue;
      }
      await notifyAgent(out.lead, row.motivo, out.summary, out.ficha, out.next);
      result.done++;
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) result.skipped++;
      else {
        console.error('[lead-summary] falló el lead', row.prospect_id, e);
        result.failed++;
      }
    }
  }
  return new Response(JSON.stringify(result), { headers: { 'content-type': 'application/json' } });
}

Deno.serve(async (req: Request) => {
  const secret = Deno.env.get('CRON_SECRET');
  if (secret && req.headers.get('x-cron-secret') === secret) return runCron();

  const pre = preflight(req);
  if (pre) return pre;
  try {
    await getCaller(req); // sesión válida, empresa activa y plan vigente
    const body = await req.json().catch(() => ({}));
    const prospectId = typeof body.prospect_id === 'string' ? body.prospect_id : '';
    if (!prospectId) throw new HttpError(400, 'Falta prospect_id');

    // El RLS del propio usuario decide si puede ver ese lead.
    const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: req.headers.get('authorization') ?? '' } },
    });
    const { data: visible } = await userClient.from('prospects').select('id').eq('id', prospectId).maybeSingle();
    if (!visible) throw new HttpError(404, 'Lead no encontrado');

    const out = await summarize(prospectId);
    if (!out) throw new HttpError(409, 'Este lead todavía no tiene conversación para resumir');
    return json({ resumen_ia: out.summary, resumen_ia_at: new Date().toISOString() });
  } catch (err) {
    return handleError(err);
  }
});
