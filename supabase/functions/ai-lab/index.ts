import { admin, getCaller, handleError, HttpError, json, preflight } from '../_shared/auth.ts';
import { type ChatMsg, type Memoria, loadFichaFields, logRun, runAgentTurn } from '../_shared/agent.ts';

// Laboratorio de la IA (Fase 1): simula un turno del bot de un canal con su prompt y su clave reales,
// sin enviar nada por WhatsApp y sin tocar leads reales. Solo administradores de la empresa.
// Body: { vendor_id, history: [{role, content}], message, memoria?, prospect? }
// Devuelve la respuesta, la memoria resultante (para encadenar el siguiente turno), los datos
// extraídos, si hubo bucle o bloqueo, tokens y la ficha que vio el modelo.

const FALLBACK_PROMPT = 'Eres un asistente comercial inmobiliario por WhatsApp. Responde breve y cordial.';

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  try {
    // Pruebas internas reproducibles: el secreto del cron (solo existe en el servidor) actúa como super-admin.
    const secret = Deno.env.get('CRON_SECRET');
    const internal = Boolean(secret) && req.headers.get('x-cron-secret') === secret;
    const caller = internal ? { isAdmin: true, isSuperAdmin: true, organizationId: '' } : await getCaller(req);
    if (!caller.isAdmin && !caller.isSuperAdmin && !('can' in caller && caller.can('config.ai_settings'))) {
      throw new HttpError(403, 'Necesitas el permiso "Configurar IA" para usar el laboratorio');
    }

    const body = await req.json().catch(() => ({}));
    const vendorId = typeof body.vendor_id === 'string' ? body.vendor_id : '';
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!vendorId || !message) throw new HttpError(400, 'Faltan vendor_id o message');

    let q = admin.from('vendors').select('id, organization_id, name, ai_provider, ai_model, ai_api_key, system_prompt').eq('id', vendorId);
    if (!caller.isSuperAdmin) q = q.eq('organization_id', caller.organizationId);
    const { data: vendor } = await q.maybeSingle();
    if (!vendor) throw new HttpError(404, 'Canal no encontrado');
    if (!vendor.ai_api_key) throw new HttpError(409, 'El canal no tiene clave de IA configurada');

    const history: ChatMsg[] = (Array.isArray(body.history) ? body.history : [])
      .filter((m: ChatMsg) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string')
      .slice(-60);
    // Campos del rubro de la empresa: el laboratorio los maneja por clave (body.campos) y aquí se pasan a id.
    const ficha = await loadFichaFields(admin, vendor.organization_id, vendor.id);
    const camposIn = body.campos && typeof body.campos === 'object' ? (body.campos as Record<string, unknown>) : {};
    const prospect = {
      ...(body.prospect && typeof body.prospect === 'object' ? body.prospect : {}),
      memoria: (body.memoria && typeof body.memoria === 'object' ? body.memoria : {}) as Memoria,
      custom_field_values: Object.fromEntries(ficha.filter((f) => f.key in camposIn).map((f) => [f.id, camposIn[f.key]])),
    };

    // Prompt alternativo para comparar versiones: solo en esta prueba, no se guarda en el canal.
    const override = typeof body.prompt_override === 'string' ? body.prompt_override.trim().slice(0, 60000) : '';
    if (override) vendor.system_prompt = override;

    const result = await runAgentTurn({ vendor, prospect, recent: history, userText: message, defaultPrompt: FALLBACK_PROMPT, ficha });
    await logRun(admin, {
      organization_id: vendor.organization_id,
      vendor_id: vendor.id,
      source: 'lab',
      provider: vendor.ai_provider,
      model: vendor.ai_model,
      result,
    });

    // La parte comercial del prompt ya la conoce el admin: se devuelve solo la capa técnica y la ficha.
    const techStart = result.systemPrompt.indexOf('=== CAPA TÉCNICA');
    return json({
      reply: result.reply,
      memoria: result.memoria,
      extracted: result.extracted,
      attempts: result.attempts,
      loop_detected: result.loopDetected,
      blocked: result.blocked,
      handoff: result.handoff,
      raw_keys: result.rawKeys,
      campos: { ...camposIn, ...result.campos },
      ficha: ficha.map((f) => ({ key: f.key, name: f.name, category: f.category })),
      usage: result.usage,
      latency_ms: result.latencyMs,
      context: techStart >= 0 ? result.systemPrompt.slice(techStart) : result.systemPrompt.slice(-6000),
    });
  } catch (err) {
    return handleError(err);
  }
});
