import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { detectAppointment } from '../_shared/appointments.ts';
import { settleBurst, withoutPending } from '../_shared/burst.ts';
import { alreadyStored, flagStuck, handoffTask, loadFichaFields, loadRecentHistory, logRun, pauseHours, prospectUpdates, refreshSummary, runAgentTurn, type AgentResult } from '../_shared/agent.ts';
import { legacyCallAI, legacyUpdates, type ClaudeReply } from '../_shared/legacy-ai.ts';
import { agendaEnabled, aiAllowed, getOrgUsage } from '../_shared/limits.ts';
import { AIError, classifyAIError, recordAIError, recordAIOk } from '../_shared/ai-health.ts';
import { adReferralFromMeta, markAdOrigin } from '../_shared/origin.ts';

// ── Tipos ────────────────────────────────────────────────────────────────────

interface Vendor {
  id: string;
  organization_id: string;
  name: string;
  phone_number: string | null;
  meta_phone_number_id: string;
  meta_access_token: string;
  ai_provider: 'anthropic' | 'openai' | 'google';
  ai_model: string;
  ai_api_key: string;
  system_prompt: string | null;
  ia_enabled: boolean;
  agente_v2?: boolean;
}

interface Prospect {
  id: string;
  vendor_id: string;
  origen?: string | null;
  phone: string;
  nombre: string;
  tipo_operacion: string | null;
  zona: string | null;
  presupuesto: number | null;
  presupuesto_moneda: string;
  tipo_inmueble: string | null;
  horizonte_meses: number | null;
  tiene_fondos: boolean | null;
  es_decisor: boolean;
  menciona_requisitos: boolean;
  score: number;
  label: string;
  conversation_step: string;
  retries_current_step: number;
  evasive_count: number;
  ia_enabled: boolean;
  etapa?: string | null;
  memoria?: Record<string, unknown> | null;
  memoria_resumen?: string | null;
  memoria_resumen_hasta?: string | null;
  ia_pausada_hasta?: string | null;
  custom_field_values?: Record<string, unknown> | null;
  custom_field_meta?: Record<string, { origen?: string; at?: string }> | null;
}

interface Message {
  role: 'user' | 'assistant';
  content: string;
}


// ── Constantes ───────────────────────────────────────────────────────────────

const GRAPH_VERSION = 'v25.0';

const DEFAULT_SYSTEM_PROMPT = `Eres Alia, asistente virtual de una agencia inmobiliaria. Tu único objetivo en esta conversación es calificar al prospecto en máximo 3 intercambios: saber si tiene presupuesto real, en qué zona busca y si puede comprar pronto. Eres cálida, profesional y directa. No eres un portal de búsqueda: no listes propiedades, no cotices sin asesor.

RESTRICCIONES:
- Nunca listes o describas propiedades específicas en esta fase.
- Nunca pidas CURP, RFC, datos bancarios ni documentos.
- Si el usuario pide hablar con una persona, activa transferencia a asesor.
- Si detectas señales de curioso (evasión de presupuesto, "solo viendo"), cierra amablemente sin presionar.
- Completa el flujo en máximo 3 turnos; no hagas preguntas adicionales fuera del guion.
- Responde siempre en español mexicano informal-profesional.

FLUJO DE CALIFICACIÓN (3 pasos):
- paso_0: Saluda, pregunta tipo de operación (compra/renta) y presupuesto en un solo mensaje.
  - Si renta → conversation_step: "derivar_renta"
  - Si presupuesto < $800,000 MXN → conversation_step: "descarte_presupuesto"
  - Si ok → conversation_step: "paso_1"
- paso_1: Pregunta zona de interés y tipo de inmueble (casa/depto/terreno).
  - conversation_step: "paso_2"
- paso_2: Pregunta horizonte de compra (meses), si tiene fondos o crédito, y si es quien toma la decisión.
  - Calcula score y determina label.
  - conversation_step: "calificado" | "tibio" | "frio"

SISTEMA DE SCORING (suma de puntos, resultado 0-100):
- Presupuesto: <$800k→descarte; $800k-$1.5M→+15; $1.5M-$4M→+25; >$4M→+35
- Horizonte: ≤2 meses→+30; 3-6 meses→+20; 7-12 meses→+10; >12 meses→+0
- Fondos: tiene_fondos=true→+25; false con horizonte≤6m→+10; false con horizonte>6m→-10
- Decisor: es_decisor=true→+10; false→-5
- Señales negativas: frases de "solo viendo"→-20; evasión repetida (evasive_count≥2)→-25
- Señales positivas: zona definida→+5; tipo_inmueble definido→+5; menciona requisitos específicos→+5
- CALIFICADO: score≥70 (prioridad ALTA); TIBIO: 40-69 (prioridad MEDIA); FRÍO: <40 (prioridad BAJA)

RESPUESTA: Siempre responde en JSON con esta estructura exacta (sin texto adicional fuera del JSON):
{
  "reply": "<texto amigable para enviar al prospecto por WhatsApp>",
  "extracted": {
    "tipo_operacion": "compra" | "renta" | null,
    "zona": "<texto o null>",
    "presupuesto": <número en MXN o null>,
    "tipo_inmueble": "casa" | "departamento" | "terreno" | null,
    "horizonte_meses": <número o null>,
    "tiene_fondos": true | false | null,
    "es_decisor": true | false | null,
    "menciona_requisitos": true | false,
    "nombre": "<nombre del prospecto si lo mencionó o null>"
  },
  "score": <número 0-100 o null si aún no tienes suficiente info>,
  "label": "CALIFICADO" | "TIBIO" | "FRIO" | "DESCARTADO" | null,
  "conversation_step": "<paso siguiente>",
  "evasive_count": <número>
}`;

// ── Supabase ─────────────────────────────────────────────────────────────────

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
);

// ── Meta Graph API ───────────────────────────────────────────────────────────

async function sendMetaMessage(
  phoneNumberId: string,
  accessToken: string,
  to: string,
  text: string
): Promise<void> {
  const resp = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: text },
      }),
    }
  );
  if (!resp.ok) {
    const err = await resp.text();
    console.error('Meta send error:', err);
  }
}

// ── Helpers (misma lógica que whatsapp-handler) ───────────────────────────────

async function getOrCreateProspect(phone: string, vendorId: string, iaEnabled = true): Promise<Prospect> {
  const { data: existing } = await supabase
    .from('prospects')
    .select('*')
    .eq('vendor_id', vendorId)
    .eq('phone', phone)
    .single();

  if (existing) return existing as Prospect;

  const { data: created, error } = await supabase
    .from('prospects')
    .insert({ phone, vendor_id: vendorId, conversation_step: 'paso_0', ...(iaEnabled ? {} : { ia_enabled: false }) })
    .select('*')
    .single();

  if (error || !created) throw new Error(`Error creando prospect: ${error?.message}`);
  return created as Prospect;
}




async function hasValidSignature(rawBody: string, header: string | null): Promise<boolean> {
  const secret = Deno.env.get('META_APP_SECRET');
  if (!secret || !header?.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody)));
  const expected = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
  const received = header.slice('sha256='.length);
  if (received.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ received.charCodeAt(i);
  return diff === 0;
}

// Espejo de los mensajes escritos desde la app de WhatsApp Business (coexistencia). Se guardan como
// respuesta humana (role assistant, sin by_ai/by_automation) para que el chat y la alerta de lead
// sin respuesta los vean. Si el dueño le escribe primero a alguien, ese lead nace con la IA apagada:
// es una conversación suya y el bot no debe responder encima.
async function handleMessageEchoes(value: Record<string, unknown>): Promise<void> {
  const phoneNumberId = (value.metadata as Record<string, unknown> | undefined)?.phone_number_id as string | undefined;
  const echoes = (value.message_echoes as Array<Record<string, unknown>>) ?? [];
  if (!phoneNumberId || !echoes.length) return;

  const { data: vendor } = await supabase
    .from('vendors')
    .select('id')
    .eq('meta_phone_number_id', phoneNumberId)
    .eq('channel_type', 'meta')
    .single();
  if (!vendor) {
    console.error('[echo] vendor no encontrado para phone_number_id:', phoneNumberId);
    return;
  }

  for (const echo of echoes) {
    try {
      const to = String(echo.to ?? '').replace(/\D/g, '');
      const text = String(((echo.text as Record<string, unknown> | undefined)?.body as string) ?? '').trim();
      if (!to || echo.type !== 'text' || !text) {
        console.log('[echo] ignorado (no es texto o sin destinatario):', echo.type);
        continue;
      }
      const prospect = await getOrCreateProspect(to, vendor.id, false);

      // Meta puede reentregar el aviso: no duplicar el mismo texto en el último minuto.
      const since = new Date(Date.now() - 60_000).toISOString();
      const { data: dup } = await supabase
        .from('messages')
        .select('id')
        .eq('prospect_id', prospect.id)
        .eq('role', 'assistant')
        .eq('content', text)
        .gte('created_at', since)
        .limit(1);
      if (dup?.length) continue;

      await supabase.from('messages').insert({ prospect_id: prospect.id, role: 'assistant', content: text });
    } catch (e) {
      console.error('[echo] error guardando mensaje:', e);
    }
  }
}

// ── Handler principal ────────────────────────────────────────────────────────

Deno.serve(async (req: Request) => {
  // GET: verificación del webhook por parte de Meta
  if (req.method === 'GET') {
    const url = new URL(req.url);
    const mode      = url.searchParams.get('hub.mode');
    const token     = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');
    const verifyToken = Deno.env.get('META_VERIFY_TOKEN');

    console.log('[GET] webhook verification:', { mode, tokenMatch: token === verifyToken, hasChallenge: !!challenge });

    if (mode === 'subscribe' && token === verifyToken && challenge) {
      return new Response(challenge, { status: 200 });
    }
    return new Response('Forbidden', { status: 403 });
  }

  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const rawBody = await req.text();

  // Meta firma cada POST con HMAC-SHA256 del cuerpo y el App Secret. Con
  // META_SIGNATURE_MODE=enforce se rechaza lo que no coincide; sin ese secreto solo se
  // registra el aviso (para comprobar con tráfico real que META_APP_SECRET es el correcto).
  if (!(await hasValidSignature(rawBody, req.headers.get('x-hub-signature-256')))) {
    if (Deno.env.get('META_SIGNATURE_MODE') === 'enforce') {
      console.error('[POST] firma inválida — rechazado');
      return new Response('Unauthorized', { status: 401 });
    }
    console.warn('[POST] firma inválida o ausente (modo registro: se procesa igual)');
  }

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody);
  } catch {
    console.error('[POST] body parse error');
    return new Response('Bad Request', { status: 400 });
  }

  console.log('[POST] object:', body.object, '| entries:', (body.entry as unknown[])?.length ?? 0);

  // Meta solo envía eventos de whatsapp_business_account
  if (body.object !== 'whatsapp_business_account') {
    console.log('[POST] ignorado — object no es whatsapp_business_account:', body.object);
    return new Response('ok');
  }

  const entries = (body.entry as Array<Record<string, unknown>>) ?? [];

  for (const entry of entries) {
    const changes = (entry.changes as Array<Record<string, unknown>>) ?? [];

    for (const change of changes) {
      // Coexistencia: lo que el dueño escribe desde la app de WhatsApp Business en su celular.
      if (change.field === 'smb_message_echoes') {
        await handleMessageEchoes(change.value as Record<string, unknown>);
        continue;
      }
      if (change.field === 'account_update') {
        console.log('[account_update]', JSON.stringify(change.value ?? {}).slice(0, 300));
        continue;
      }
      if (change.field !== 'messages') continue;

      const value    = change.value as Record<string, unknown>;
      const messages = (value.messages as Array<Record<string, unknown>>) ?? [];
      const metadata = value.metadata as Record<string, unknown>;
      const phoneNumberId = metadata?.phone_number_id as string | undefined;

      console.log('[change] field:', change.field, '| phoneNumberId:', phoneNumberId, '| messages:', messages.length);

      if (!phoneNumberId || !messages.length) continue;

      // El último mensaje de texto de cada remitente en este aviso es el que espera y responde.
      const lastBySender = new Map<string, Record<string, unknown>>();
      for (const m of messages) {
        if (m.type === 'text' && String(((m.text as Record<string, unknown>)?.body as string) ?? '').trim()) {
          lastBySender.set(m.from as string, m);
        }
      }
      for (const message of messages) {
        // Solo procesamos texto por ahora
        if (message.type !== 'text') continue;

        const from = message.from as string;
        const text = ((message.text as Record<string, unknown>)?.body as string) ?? '';
        if (!text.trim()) continue;

        try {
          // 1. Buscar vendor por meta_phone_number_id
          const { data: vendorData } = await supabase
            .from('vendors')
            .select('*')
            .eq('meta_phone_number_id', phoneNumberId)
            .eq('channel_type', 'meta')
            .single();

          console.log('[msg] from:', from, '| text:', text.slice(0, 50), '| phoneNumberId:', phoneNumberId);

          if (!vendorData) {
            console.error('[vendor] no encontrado para phone_number_id:', phoneNumberId);
            continue;
          }
          console.log('[vendor] encontrado:', vendorData.id, '| ai_provider:', vendorData.ai_provider, '| has_key:', !!(vendorData as Record<string,unknown>).ai_api_key);
          const vendor = vendorData as Vendor;

          // 2. Buscar o crear prospect
          const prospect = await getOrCreateProspect(from, vendor.id);
          // Meta reintenta el webhook si no recibe 200 a tiempo: el mismo wamid se procesa una sola vez.
          const externalId = typeof message.id === 'string' ? message.id : null;
          if (await alreadyStored(supabase, prospect.id, externalId)) continue;
          await markAdOrigin(supabase, prospect, adReferralFromMeta(message));

          // 3. Historial. Fase 1 (vendors.agente_v2): los últimos mensajes en orden. Lógica anterior: los
          //    20 más viejos (se mantiene igual en los canales que aún no pasan a la Fase 1).
          const v2 = vendor.agente_v2 === true;
          let history: Message[];
          if (v2) {
            history = (await loadRecentHistory(supabase, prospect.id)) as Message[];
          } else {
            const { data: historyRows } = await supabase
              .from('messages')
              .select('role, content')
              .eq('prospect_id', prospect.id)
              .order('created_at', { ascending: true })
              .limit(20);
            history = (historyRows ?? []) as Message[];
          }

          // 4. Guardar mensaje del usuario ANTES de llamar a la IA
          // (así queda en DB aunque la IA falle)
          const { data: saved, error: saveError } = await supabase
            .from('messages')
            .insert({ prospect_id: prospect.id, role: 'user', content: text, external_id: externalId })
            .select('id')
            .single();
          if (saveError?.code === '23505') continue; // el mismo aviso llegó dos veces a la vez

          // Varios mensajes en un mismo aviso de Meta: solo el último espera y responde.
          if (message !== lastBySender.get(from)) continue;

          // Si el vendor no tiene api_key configurada, solo guardamos el mensaje
          // y no intentamos llamar a la IA (evita error y pérdida del mensaje)
          if (!vendor.ai_api_key || !vendor.ia_enabled || !prospect.ia_enabled) {
            console.warn('[vendor] sin ai_api_key, canal con IA apagada o ia_enabled=false — mensaje guardado pero sin respuesta IA. vendor_id:', vendor.id);
            continue;
          }

          // Tope mensual de respuestas de IA del plan: sin cupo el bot no responde, el equipo sí puede.
          const usage = await getOrgUsage(supabase, vendor.organization_id);
          if (!aiAllowed(usage)) {
            console.warn('[limites] cupo mensual de IA agotado — mensaje guardado sin respuesta. org:', vendor.organization_id);
            continue;
          }

          // Un asesor tomó la conversación (trigger pause_ai_on_human_message): la IA espera a que venza la pausa.
          if (prospect.ia_pausada_hasta && new Date(prospect.ia_pausada_hasta).getTime() > Date.now()) {
            console.log('[ia] pausada por atención humana hasta', prospect.ia_pausada_hasta, '— lead', prospect.id);
            continue;
          }

          // 5. Si el cliente sigue escribiendo, responde solo el handler del último mensaje y con todo junto.
          const earlier = saved ? await settleBurst(supabase, prospect.id, saved.id) : [];
          if (earlier === null) continue;
          const fullText = [...earlier, text].join('\n');
          const priorHistory = saved ? withoutPending(history) : history;

          // 5b. Respuesta de la IA. Canales con la Fase 1: agente con memoria y antibucle. Resto: lógica anterior.
          let replyText: string;
          let replyLabel: string | null;
          let replyScore: number | null;
          let replyExt: { zona?: string | null; presupuesto?: number | null };
          if (v2) {
            let result: AgentResult;
            const ficha = await loadFichaFields(supabase, vendor.organization_id, vendor.id); // campos del rubro de la empresa
            try {
              result = await runAgentTurn({ vendor, prospect, recent: priorHistory, userText: fullText, defaultPrompt: DEFAULT_SYSTEM_PROMPT, ficha });
              await recordAIOk(supabase, vendor);
            } catch (e) {
              // Sin IA no se responde: el mensaje del cliente ya quedó guardado para que lo atienda una persona.
              const aiErr = e instanceof AIError ? e : new AIError('other', String(e instanceof Error ? e.message : e).slice(0, 300));
              console.error('[ia] fallo de la IA, canal', vendor.name, aiErr.kind, aiErr.detail);
              await recordAIError(supabase, vendor, aiErr);
              await logRun(supabase, { organization_id: vendor.organization_id, prospect_id: prospect.id, vendor_id: vendor.id, source: 'meta', provider: vendor.ai_provider, model: vendor.ai_model, error: `${aiErr.kind}: ${aiErr.detail}` });
              continue;
            }
            await logRun(supabase, { organization_id: vendor.organization_id, prospect_id: prospect.id, vendor_id: vendor.id, source: 'meta', provider: vendor.ai_provider, model: vendor.ai_model, result });

            // Antibucle: la IA iba a repetirse aun después de corregirla. No se envía y lo atiende una persona.
            if (result.blocked || !result.reply) {
              await supabase.from('prospects').update({ memoria: result.memoria }).eq('id', prospect.id);
              await flagStuck(supabase, prospect.id, fullText);
              continue;
            }

            // 6. Guardar respuesta del asistente
            await supabase.from('messages').insert([
              { prospect_id: prospect.id, role: 'assistant', content: result.reply, by_ai: true },
            ]);

            // 7. Actualizar el lead: datos extraídos, memoria y, si corresponde, derivación a un asesor.
            const updates = prospectUpdates(prospect, result, ficha);
            if (result.handoff) updates.ia_pausada_hasta = new Date(Date.now() + (await pauseHours(supabase, vendor.organization_id)) * 3600_000).toISOString();
            await supabase.from('prospects').update(updates).eq('id', prospect.id);
            if (result.handoff) await handoffTask(supabase, prospect.id, result.handoff.motivo, fullText);

            // Enviar respuesta vía Meta Cloud API
            await sendMetaMessage(phoneNumberId, vendor.meta_access_token, from, result.reply);

            // Resumen acumulado de la parte vieja del chat (no bloquea: la respuesta ya salió).
            await refreshSummary(supabase, vendor, prospect);

            replyText = result.reply;
            replyLabel = result.label;
            replyScore = result.score;
            replyExt = result.extracted as typeof replyExt;
          } else {
            let aiReply: ClaudeReply;
            try {
              aiReply = await legacyCallAI(vendor, priorHistory, fullText, prospect, DEFAULT_SYSTEM_PROMPT);
              await recordAIOk(supabase, vendor);
            } catch (e) {
              const aiErr = e instanceof AIError ? e : new AIError('other', String(e instanceof Error ? e.message : e).slice(0, 300));
              console.error('[ia] fallo de la IA, canal', vendor.name, aiErr.kind, aiErr.detail);
              await recordAIError(supabase, vendor, aiErr);
              continue;
            }
            await supabase.from('messages').insert([
              { prospect_id: prospect.id, role: 'assistant', content: aiReply.reply, by_ai: true },
            ]);
            await supabase.from('prospects').update(legacyUpdates(prospect, aiReply)).eq('id', prospect.id);
            await sendMetaMessage(phoneNumberId, vendor.meta_access_token, from, aiReply.reply);

            replyText = aiReply.reply;
            replyLabel = aiReply.label;
            replyScore = aiReply.score;
            replyExt = aiReply.extracted ?? {};
          }

          // ¿Quedó una cita? No bloquea la respuesta ya enviada.
          try {
            if (agendaEnabled(usage)) await detectAppointment(supabase, vendor, prospect, priorHistory, fullText, replyText);
          } catch (e) {
            console.warn('[agenda] no se pudo detectar cita:', e);
          }

          // 8. Notificar al vendedor si el prospecto queda CALIFICADO (con la Fase 1, solo la primera vez)
          if (replyLabel === 'CALIFICADO' && (!v2 || prospect.label !== 'CALIFICADO') && vendor.phone_number) {
            const score      = replyScore ?? prospect.score;
            const zona       = replyExt.zona ?? prospect.zona ?? 'zona no especificada';
            const presupuesto = replyExt.presupuesto ?? prospect.presupuesto;
            const presStr    = presupuesto
              ? `$${presupuesto.toLocaleString('es-MX')} MXN`
              : 'presupuesto no capturado';
            const notif = `🏠 *Nuevo prospecto CALIFICADO*\n\n📱 Teléfono: ${from}\n⭐ Score: ${score}/100\n📍 Zona: ${zona}\n💰 Presupuesto: ${presStr}\n\nResponde a su WhatsApp para contactarlo.`;
            await sendMetaMessage(phoneNumberId, vendor.meta_access_token, vendor.phone_number, notif);
          }
        } catch (err) {
          console.error('Error procesando mensaje Meta:', err);
        }
      }
    }
  }

  // Meta requiere 200 rápido para no reintentar
  return new Response('ok', { status: 200 });
});
