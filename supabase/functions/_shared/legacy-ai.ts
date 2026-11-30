import { classifyAIError } from './ai-health.ts';

// Lógica de IA ANTERIOR a la Fase 1 (copiada sin cambios de whatsapp-handler, commit 54462c3).
// La usan los canales con vendors.agente_v2 = false mientras la Fase 1 se prueba solo en algunos canales
// (migración 20261201100000). Cuando todos los canales pasen a la Fase 1, este archivo se puede borrar.
// Ojo: carga el historial con los 20 mensajes MÁS VIEJOS; ese es el error que corrige la Fase 1.

export interface LegacyVendor {
  ai_provider: string;
  ai_model: string;
  ai_api_key: string;
  system_prompt: string | null;
}

export interface LegacyProspect {
  conversation_step: string;
  evasive_count: number;
  score: number;
}

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

export interface ClaudeReply {
  reply: string;
  extracted: {
    tipo_operacion?: string | null;
    zona?: string | null;
    presupuesto?: number | null;
    tipo_inmueble?: string | null;
    horizonte_meses?: number | null;
    tiene_fondos?: boolean | null;
    es_decisor?: boolean | null;
    menciona_requisitos?: boolean | null;
    nombre?: string | null;
  };
  score: number | null;
  label: 'CALIFICADO' | 'TIBIO' | 'FRIO' | 'DESCARTADO' | null;
  conversation_step: string;
  evasive_count: number;
}

export async function legacyCallAI(vendor: LegacyVendor, history: Message[], messageText: string, prospect: LegacyProspect, defaultPrompt: string): Promise<ClaudeReply> {
  const systemPrompt = vendor.system_prompt ?? defaultPrompt;

  const contextNote = `\n[CONTEXTO ACTUAL DEL PROSPECTO: paso=${prospect.conversation_step}, evasive_count=${prospect.evasive_count}, score_actual=${prospect.score}]`;

  if (vendor.ai_provider === 'anthropic') {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': vendor.ai_api_key,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: vendor.ai_model,
        max_tokens: 400,
        system: systemPrompt + contextNote,
        messages: [
          ...history.map(m => ({ role: m.role, content: m.content })),
          { role: 'user', content: messageText },
        ],
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      console.error('[ia:anthropic] HTTP', response.status, JSON.stringify(data?.error ?? data).slice(0, 300));
      throw classifyAIError(response.status, data?.error ?? data);
    }
    return parseAIResponse(data.content?.[0]?.text ?? '');
  }

  if (vendor.ai_provider === 'openai') {
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vendor.ai_api_key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: vendor.ai_model,
        max_tokens: 400,
        messages: [
          { role: 'system', content: systemPrompt + contextNote },
          ...history.map(m => ({ role: m.role, content: m.content })),
          { role: 'user', content: messageText },
        ],
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      console.error('[ia:openai] HTTP', response.status, JSON.stringify(data?.error ?? data).slice(0, 300));
      throw classifyAIError(response.status, data?.error ?? data);
    }
    return parseAIResponse(data.choices?.[0]?.message?.content ?? '');
  }

  if (vendor.ai_provider === 'google') {
    const model = vendor.ai_model || 'gemini-2.0-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${vendor.ai_api_key}`;
    const contents = [
      ...history.map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
      { role: 'user', parts: [{ text: messageText }] },
    ];
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt + contextNote }] },
        contents,
        generationConfig: { maxOutputTokens: 400 },
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      console.error('[ia:google] HTTP', response.status, JSON.stringify(data?.error ?? data).slice(0, 300));
      throw classifyAIError(response.status, data?.error ?? data);
    }
    return parseAIResponse(data.candidates?.[0]?.content?.parts?.[0]?.text ?? '');
  }

  throw new Error(`Proveedor de IA no soportado: ${vendor.ai_provider}`);
}

function parseAIResponse(text: string): ClaudeReply {
  try {
    // Extraer JSON aunque venga envuelto en markdown (```json ... ```)
    const match = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/) ?? text.match(/(\{[\s\S]*\})/);
    const jsonStr = match ? match[1] : text;
    return JSON.parse(jsonStr) as ClaudeReply;
  } catch {
    return {
      reply: text || 'Disculpa, hubo un problema procesando tu mensaje. ¿Puedes intentarlo de nuevo?',
      extracted: {},
      score: null,
      label: null,
      conversation_step: 'paso_0',
      evasive_count: 0,
    };
  }
}

function derivePriority(label: string | null): string {
  if (label === 'CALIFICADO') return 'ALTA';
  if (label === 'TIBIO') return 'MEDIA';
  if (label === 'FRIO') return 'BAJA';
  return 'NINGUNA';
}

// Columnas a actualizar con la respuesta (misma lógica que antes).
export function legacyUpdates(prospect: LegacyProspect, aiReply: ClaudeReply): Record<string, unknown> {
  const updates: Record<string, unknown> = {
    conversation_step: aiReply.conversation_step ?? prospect.conversation_step,
    evasive_count: aiReply.evasive_count ?? prospect.evasive_count,
  };
  if (aiReply.score !== null && aiReply.score !== undefined) {
    updates.score = aiReply.score;
  }
  if (aiReply.label) {
    updates.label = aiReply.label;
    updates.prioridad = derivePriority(aiReply.label);
  }
  const ext = aiReply.extracted ?? {};
  if (ext.tipo_operacion !== undefined && ext.tipo_operacion !== null) updates.tipo_operacion = ext.tipo_operacion;
  if (ext.zona !== undefined && ext.zona !== null) updates.zona = ext.zona;
  if (ext.presupuesto !== undefined && ext.presupuesto !== null) updates.presupuesto = ext.presupuesto;
  if (ext.tipo_inmueble !== undefined && ext.tipo_inmueble !== null) updates.tipo_inmueble = ext.tipo_inmueble;
  if (ext.horizonte_meses !== undefined && ext.horizonte_meses !== null) updates.horizonte_meses = ext.horizonte_meses;
  if (ext.tiene_fondos !== undefined && ext.tiene_fondos !== null) updates.tiene_fondos = ext.tiene_fondos;
  if (ext.es_decisor !== undefined && ext.es_decisor !== null) updates.es_decisor = ext.es_decisor;
  if (ext.menciona_requisitos !== undefined) updates.menciona_requisitos = ext.menciona_requisitos;
  if (ext.nombre !== undefined && ext.nombre !== null && ext.nombre !== '') updates.nombre = ext.nombre;

  return updates;
}
