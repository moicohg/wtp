import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

// Lee de Evolution el número de WhatsApp vinculado a la instancia (ownerJid = "5191…@s.whatsapp.net")
// y lo guarda en vendors.connected_phone. Nunca lanza: si Evolution no lo informa, no se cambia nada.
export async function syncConnectedPhone(
  admin: SupabaseClient,
  evolutionUrl: string,
  evolutionKey: string,
  instance: string,
): Promise<string | null> {
  try {
    const resp = await fetch(`${evolutionUrl}/instance/fetchInstances?instanceName=${encodeURIComponent(instance)}`, {
      headers: { apikey: evolutionKey },
    });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => null);
    const item = Array.isArray(data) ? data[0] : data;
    const raw = item?.ownerJid ?? item?.instance?.owner ?? item?.owner ?? item?.number ?? '';
    const digits = String(raw).replace(/@.*$/, '').replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) return null;
    await admin.from('vendors').update({ connected_phone: digits }).eq('evolution_instance_id', instance);
    return digits;
  } catch (e) {
    console.error('[connected-phone] no se pudo leer el número:', e);
    return null;
  }
}
