# CRM WhatsApp (wtp)

CRM multi-empresa (SaaS) para vender por WhatsApp. Un bot de IA atiende y califica a los leads, y un panel web permite a los vendedores atender las conversaciones, priorizar su día y agendar citas. Cada empresa cliente trabaja con su propio plan: topes de canales, vendedores, uso de IA y archivos, y fecha de vencimiento.

- **Frontend**: dashboard estático (HTML + CSS + JS sin framework) desplegado en Vercel.
- **Backend**: Supabase (proyecto `crmwtp`) con Postgres + RLS, Auth, Storage, Realtime, Vault, pg_cron y Edge Functions en Deno.
- **Canales de WhatsApp**: dos formas de conectar un número.
  - **Simple (QR)**: Evolution API self-hosted. El vendedor escanea un QR desde el panel.
  - **Profesional (Meta oficial)**: WhatsApp Business Cloud API, con token manual o "Continuar con Facebook" (Embedded Signup).
- **IA**: cada canal elige su proveedor (Anthropic, OpenAI o Google) con su propia API key y su propio prompt. La IA responde con memoria por lead, califica, llena la ficha del negocio, detecta citas, deriva a un asesor cuando corresponde y, en canales QR, entiende notas de voz e imágenes. Se prueba y audita desde el **Centro IA**.
- **Seguimiento**: cadencias, seguimiento automático por silencio, tareas para el asesor, recordatorios de citas, fichas con links rastreados y lead scoring por señales de compra.

Repositorio: https://github.com/moicohg/wtp

---

## Arquitectura

```
 Cliente WhatsApp
       │
       ▼
 Evolution API ──webhook──▶ whatsapp-handler ─┐
 Meta Cloud API ──webhook──▶ meta-webhook ────┤  (Edge Functions, service_role)
                                              │   1. busca/crea el prospecto
                                              │   2. guarda el mensaje (y el adjunto en chat-media)
                                              │   3. revisa topes del plan (IA, almacenamiento, vencimiento)
                                              │   4. entiende audio/imagen, llama a la IA del canal
                                              │      (_shared/agent.ts: memoria, ficha, antibucle)
                                              │   5. guarda respuesta + score/label/ficha y propone citas
                                              │   6. responde por WhatsApp
                                              ▼
                                     Postgres (Supabase)
                                     organizations · profiles · vendors · agents
                                     prospects · messages · appointments · tasks
                                     automations · pipeline_stages · ai_runs …
                                              ▲                         ▲
                                              │  Realtime + PostgREST   │ pg_cron ──▶ lead-alerts (cada minuto)
                                              │  (RLS por empresa)      │             lead-summary (cada 2 min)
                                              │                         │             automation-runner (cada 5 min)
                                              │                         │             purge-media · metrics-alerts (diarios)
                        dashboard/ (Vercel) ──┤
                        login con Supabase Auth
                                              │
                                              └──▶ evolution-connect · send-message · admin-users
                                                   update-vendor-ai · meta-exchange · ai-lab
                                                   lead-summary · product-autocomplete
                                                   catalog-analyze-prompt
                                                   (exigen sesión + permiso)

 Lead en WhatsApp ──abre /l/<code>──▶ Vercel ──▶ track-link (pública) ──302──▶ ficha del producto
```

---

## Estructura del repositorio

```
wtp/
├── dashboard/                  Panel web (se sirve tal cual, sin build)
│   ├── index.html              Todas las vistas, modales y la pantalla de login
│   ├── app.js                  Lógica completa del panel (~9.800 líneas)
│   ├── style.css               Estilos (el acabado con degradados de Canales, Dashboard, Leads y Agenda va al final, acotado por `#view-…` para no afectar otras vistas)
│   └── privacidad.html · terminos.html · eliminar-datos.html   Páginas públicas que exige Meta
├── supabase/
│   ├── config.toml             project_id + verify_jwt de los webhooks y de purge-media
│   ├── functions/
│   │   ├── _shared/
│   │   │   ├── auth.ts          getCaller(), requirePermission(), cliente admin, chequeo de plan vencido
│   │   │   ├── permissions.ts   Lista de permisos (espejo de app.js)
│   │   │   ├── phone.ts         Login por teléfono (espejo de app.js)
│   │   │   ├── limits.ts        Consumo del plan (org_usage) y reglas aiAllowed / storageAllowed
│   │   │   ├── appointments.ts  Detección de citas con la IA del canal
│   │   │   ├── burst.ts         Agrupar mensajes en ráfaga antes de que responda la IA
│   │   │   ├── sections.ts      Secciones opcionales que se pueden habilitar por empresa (espejo de app.js)
│   │   │   ├── media-ai.ts      Transcribir notas de voz y describir imágenes
│   │   │   ├── agent.ts         IA Fase 1: memoria, capa técnica JSON, ficha del canal, antibucle, derivación
│   │   │   ├── legacy-ai.ts     Lógica de IA anterior (canales sin "IA mejorada")
│   │   │   ├── ai-health.ts     Clasifica errores del proveedor de IA y avisa una vez por caída
│   │   │   ├── origin.ts        Detecta leads que llegan desde un anuncio (origen facebook_ads)
│   │   │   └── connected-phone.ts  Lee de Evolution el número vinculado a un canal QR (vendors.connected_phone)
│   │   ├── whatsapp-handler/    Webhook Evolution API → IA (texto, adjuntos, estado de la sesión)
│   │   ├── meta-webhook/        Webhook Meta Cloud API → IA
│   │   ├── evolution-connect/   Crear/reconectar/borrar canales QR (instancia + QR)
│   │   ├── send-message/        Envío manual desde el chat del panel
│   │   ├── admin-users/         Empresas, usuarios, límites y consumo del plan
│   │   ├── update-vendor-ai/    Proveedor/clave/modelo/prompt de un canal y prueba de la clave
│   │   ├── meta-exchange/       Conectar un canal de Meta (OAuth o token manual)
│   │   ├── purge-media/         Borrado diario de adjuntos viejos (lo llama pg_cron)
│   │   ├── automation-runner/   Envía los pasos de las cadencias a los leads inscritos (lo llama pg_cron cada 5 min)
│   │   ├── lead-alerts/         Avisos de lead calificado sin respuesta (lo llama pg_cron cada minuto)
│   │   ├── metrics-alerts/      Resumen diario/semanal de métricas por WhatsApp (lo llama pg_cron a las 08:05 Lima)
│   │   ├── lead-summary/        Resumen IA del lead para el asesor (pg_cron cada 2 min y botón en la ficha)
│   │   ├── track-link/          Registra la visita a una ficha con seguimiento y redirige (pública)
│   │   ├── ai-lab/              Laboratorio del Centro IA: simula un turno sin enviar WhatsApp
│   │   ├── product-autocomplete/    Generar catálogo de productos con IA
│   │   └── catalog-analyze-prompt/  Detectar productos en el system prompt
│   └── migrations/             Esquema completo (54 archivos), en orden cronológico
├── .claude/skills/             Skills de proyecto (ver más abajo)
├── .env.example                Secrets de las Edge Functions
└── vercel.json                 outputDirectory = dashboard
```

---

## Módulos del panel

| Sección | Qué hace | Permiso que la muestra |
|---|---|---|
| Dashboard | KPIs (leads, ventas cerradas, por depositar, conversión) y pestañas Hoy, Dueño, Embudo, Asesores, Perdidos, Salud, Productos y Anuncios | `analytics.dashboard` |
| Agenda | Cola de leads priorizada, "siguiente mejor acción", citas del día y citas por confirmar (ver [Agenda inteligente](#agenda-inteligente)) | `agenda.view_priority_queue` |
| Bandeja global | Todos los chats de la empresa con filtros por canal, etapa, etiqueta, vendedor y fecha | `leads.view` |
| Canales | Lista de canales con filtros, carga por asesor, uso del plan y panel de detalle del canal seleccionado | `config.manage_channels` / `leads.view` |
| Canales › (cada canal) | Chat de 3 paneles: contactos, conversación e "Info del cliente". El botón **＋ Nuevo chat** escribe a un cliente con solo su número: crea el lead (o reutiliza el del mismo número) y envía el primer mensaje con `send-message`; la IA queda apagada en ese chat salvo que se marque. Con un canal Meta solo funciona si el cliente escribió en las últimas 24 h | `leads.view` (+ `leads.create_contacts` para Nuevo chat) |
| Productos | Catálogo de productos con precios (PEN/USD) y autocompletado por IA | `config.products` |
| Catálogo IA | Archivos que la IA puede mencionar, asignados a uno o más canales | `config.products` |
| Leads | Prospectos por canal con KPIs y drawer de detalle, en tres vistas que se eligen arriba a la derecha: **Tabla**, **Lista** y **Kanban** (columnas por etapa; arrastrar una tarjeta cambia la etapa del lead). Se recuerda la vista elegida. El botón **Exportar** descarga un CSV (abre en Excel o Google Sheets) de este canal o de todos, y de todas las etapas o solo las elegidas | `leads.view` |
| Automatización | Cadencias multi-día (plantilla, pasos, audiencia). Se pueden inscribir leads desde el chat (⚡) y el motor envía los pasos (ver [Cadencias](#cadencias)) | `messaging.manage_automations` |
| Métricas | Embudo Leads → Venta con registro diario automático, vista diaria/semanal/mensual, metas, inversión, alertas y rendimiento de la IA (ver [Métricas](#métricas)) | `metrics.view` |
| Centro IA | Laboratorio, Auditoría, Prompts (versiones), Scoring y Ficha por rubro/canal (ver [Centro IA](#centro-ia-scoring-y-métricas-de-la-ia)) | `config.ai_settings` |
| Disponibilidad | Estado en tiempo real de cada vendedor, historial y config de reparto de leads y alertas (ver [Reparto de leads y alertas](#reparto-de-leads-y-alertas)) | todos |
| Configuración | Usuarios de la empresa y Roles con permisos | `users.manage_users` / `users.manage_roles` |
| Empresas | Crear empresas, fijar su plan (límites y vencimiento), activarlas y ver su consumo | solo super-admin |

**Pantalla Canales**: tabla con canal, estado, IA y asesor; pestañas Todos / Conectados / Desconectados / IA inactiva; búsqueda y filtro por asesor. Al elegir una fila, el panel de la derecha muestra asesor asignado, prompt de la IA, palabras clave, integraciones y las acciones (configurar, ver conversaciones, eliminar). Abajo, "Carga por asesor" y la tarjeta "Uso del plan" (solo administradores). Pixel de Meta, Formularios e Importar aparecen como "Próximamente".

**Interruptor de IA por canal**: en la lista de Canales, cada canal con clave tiene un interruptor que apaga el bot en **todos** sus chats (`vendors.ia_enabled`, por defecto encendido). Es independiente del interruptor de cada chat (`prospects.ia_enabled`): el bot responde solo si ambos están encendidos. Con el canal apagado los mensajes se guardan y los atiende el equipo; la clave y el prompt se conservan. Lo pueden cambiar quienes tengan `config.manage_channels` o `config.ai_settings`, y el filtro "IA inactiva" incluye los canales apagados.

**Inscribir en una cadencia**: el botón ⚡ del panel "Info del cliente" (requiere `messaging.manage_automations` y la sección Automatización habilitada) lista las cadencias reales de la empresa, inscribe al lead y muestra en cuáles está (con opción de sacarlo). Sin cadencias creadas avisa que se crean en Automatización. El envío lo hace el motor de cadencias.

**Configurar un canal**: proveedor, modelo, API key, palabras clave y prompt. El botón **Probar conexión de IA** hace una llamada mínima al proveedor y avisa si la clave no coincide con el proveedor, es inválida, no tiene saldo o el modelo no existe.

**Chat**: el panel "Info del cliente" permite editar etapa, perfil, etiquetas, estado de conversación, calificación por rúbrica (Necesidad / Inversión / Urgencia / Autoridad, una tarjeta por criterio con barra y color según el puntaje), campos personalizados y apagar la IA solo para ese chat (el interruptor del canal apaga todos). Las notas de voz muestran su transcripción (🎙) y las imágenes su descripción (🖼).

Los módulos de "Info del cliente" se despliegan con una flecha visible, y los selectores de etapa y estado del encabezado del chat (Nuevo, Sin etapa) son más grandes.

El topbar tiene un selector rápido para que el vendedor cambie su propio estado (listo, atendiendo, pausa, fuera de atención). El menú lateral usa iconos de línea sin color.

---

## Conectar un canal de WhatsApp

**Agregar canal** (Canales) ofrece dos tipos, elegidos con dos tarjetas (Simple QR y Profesional); por dentro sigue existiendo el `<select id="vf-connection-type">` oculto, del que dependen el resto del formulario y `createVendor`. El tope de canales de la empresa se aplica a ambos. El teléfono del asesor (aviso de lead calificado) va en un bloque plegado opcional "Avisar a un asesor".

### Simple (QR) — Evolution API
1. El vendedor escribe el nombre del canal y pulsa **Crear canal y generar QR**.
2. `evolution-connect` (`create`) inserta el canal (`evolution_instance_id = wtp-<12 hex>`), crea la instancia en Evolution y registra el webhook hacia `whatsapp-handler` (eventos `MESSAGES_UPSERT` y `CONNECTION_UPDATE`, con la clave anon en las cabeceras para pasar el gateway).
3. Al detectar la sesión abierta se guarda el número vinculado (`vendors.connected_phone`, vía `fetchInstances`) y el panel lo muestra en Canales; los canales ya conectados lo completan solos con la acción `check`. El modal muestra el QR. El panel consulta `evolution-connect` (`status`) cada 3 s: refresca el QR cuando caduca y, al detectar la sesión abierta, cierra el modal y marca el canal como conectado. A los 5 min sin escanear pide empezar de nuevo.
4. Cerrar el modal con un QR pendiente cancela el alta (`delete`: borra la instancia y el canal).

**Reconectar**: si el teléfono se desvincula, el canal queda "Sin conectar". En el detalle del canal (o desde el banner rojo) el botón **Reconectar con QR** pide un QR nuevo para la misma instancia; el canal y sus conversaciones se conservan, y cancelar no lo borra.

**Aviso de caída**: `whatsapp-handler` procesa `connection.update`. `open` marca el canal conectado y limpia la caída; `close` registra `evolution_disconnected_at` y manda un WhatsApp **una sola vez** por caída (`evolution_alerted_at`) al teléfono del asesor del canal, desde otro canal QR conectado de la misma empresa (prueba con cada candidato hasta que uno envíe). `connecting` se ignora. Además el panel muestra un banner rojo con "Reconectar con QR" para los canales que ya estuvieron conectados; consulta `vendors` cada minuto (no se usa Realtime en `vendors` porque expondría las claves).

> Limitación: una empresa con un solo canal QR no recibe el WhatsApp cuando ese canal cae (no hay otro desde el cual enviar); solo ve el banner. Meta no sirve de reemplazo: solo permite texto libre dentro de las 24 h posteriores a un mensaje del cliente.

### Profesional (Meta oficial)
`meta-exchange` crea el canal con un token manual o con el `code` de OAuth de **Continuar con Facebook** (Embedded Signup). Los botones de Facebook requieren `META_APP_ID` y `META_CONFIG_ID` en [dashboard/app.js](dashboard/app.js); vacíos, queda solo la conexión manual, que va plegada en "Conectar manualmente con un token (avanzado)" (sin Facebook disponible se muestra abierta). Al conectar con Facebook se registra el número en Cloud API con `META_REGISTER_PIN`.

**Dos tarjetas de Facebook** en el modal Agregar canal (cada una con su botón):
- **Conectar un número nuevo con Facebook**: Embedded Signup normal. El número no debe estar activo en WhatsApp.
- **Conectar mi número actual de WhatsApp Business** (*coexistencia*): `FB.login` con `featureType: 'whatsapp_business_app_onboarding'`. El número sigue funcionando en la app del teléfono y a la vez en el CRM. Meta solo devuelve el `waba_id` (evento `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING`); `meta-exchange` resuelve el número con `GET /{waba_id}/phone_numbers` y **no** lo registra con el PIN. Requiere la app WhatsApp Business 2.24.17+ y los campos de webhook `smb_message_echoes` y `account_update` suscritos en la consola de Meta (WhatsApp Business Account). Los mensajes que el dueño escribe desde el celular llegan por `smb_message_echoes` y `meta-webhook` los guarda como respuesta humana; si el dueño le escribe primero a alguien, ese lead se crea con la IA apagada.
- Limitaciones de Meta en coexistencia: los grupos no se sincronizan, las listas de difusión pasan a solo lectura, no hay llamadas ni herramientas de negocio por el API, se desvinculan los dispositivos vinculados (hasta 4 se pueden volver a vincular) y el ritmo es de 20 mensajes por segundo.
- **Pendiente (Fase B):** la sincronización de contactos (`smb_app_state_sync`) y de historial (`history`, hasta 180 días) se pide una sola vez con `POST /{phone_number_id}/smb_app_data` dentro de las 24 h posteriores a conectar; hoy no se pide, así que ese historial no se importa.

---

## Agenda inteligente

Pantalla **Agenda**. Todo sale de la base de la empresa (`prospect_inbox`, `prospects` y `appointments`).

- **Indicadores**: leads en cola, citas de hoy, citas por confirmar y monto en juego (suma de presupuestos de la cola, en la moneda que más se repite).
- **Siguiente mejor acción**: el lead de mayor prioridad, con "por qué ahora", anillo de prioridad y cuatro barras. Acciones: abrir conversación, llamar, agendar cita, **Atendido** y **Posponer** (1 h, 3 h o mañana 9:00).
- **Cola priorizada**: tabla con filtros Todos / Calientes / Tibios / Fríos (por `label`).
- **Citas**: "Por confirmar" (propuestas por la IA, con Confirmar / Editar / Descartar), "Citas de hoy" con navegación por día, calendario mensual y **Nueva cita** manual (título, fecha, hora, duración, lead y notas; `appointments.duration_minutes`, 60 por defecto).
- **Desde el chat**: el icono de calendario del panel "Info del cliente" (mismo icono que Agenda; requiere `agenda.manage` y la sección Agenda habilitada) abre el mismo modal con el lead ya elegido y, debajo, sus citas reales (con opción de cancelar).

**Prioridad (0-100)** = 35 % urgencia + 25 % valor + 25 % frescura + 15 % momentum:

| Señal | Cómo se calcula |
|---|---|
| Urgencia | `calif_urgencia` de la rúbrica (sobre 25); si no hay, por el plazo de compra (≤2 meses 100, ≤6 60, ≤12 30) |
| Valor | presupuesto del lead frente al mayor presupuesto de la cola |
| Frescura | desde el último mensaje: ≤5 min 100, ≤1 h 80, ≤24 h 50, ≤3 d 25, más 0 |
| Momentum | el `score` que le puso la IA |

Quedan fuera de la cola los leads `DESCARTADO`, los de etapa `venta`, los pospuestos y los atendidos; un mensaje nuevo del lead lo devuelve a la cola.

**Detección de citas**: las instrucciones del bot son del vendedor y no incluyen citas, así que `_shared/appointments.ts` hace una segunda llamada, con la IA del mismo canal, solo cuando el mensaje del cliente suena a cita (visita, domingo, 5 pm…). Resuelve fechas relativas en hora de Lima y deja **una** cita `por_confirmar` por prospecto (si la IA la reajusta, se actualiza). Un humano decide. Aplica a canales QR y Meta.

---

## Reparto de leads y alertas

**Agrupar mensajes en ráfaga**: un cliente suele escribir varios mensajes seguidos. Cada webhook guarda su mensaje y espera `BURST_WAIT_MS` (6 s por defecto); solo responde el handler del último mensaje, con todo el texto pendiente junto (`_shared/burst.ts`). En Meta, dentro de un mismo aviso solo espera el último mensaje de cada remitente. La respuesta de la IA tarda esos segundos de más.

**Modo de reparto** (Disponibilidad › Config › "Cómo se reparten los leads", `availability_settings.smart_assignment_enabled`). Es una decisión de cada empresa:

| Modo | Qué pasa con un lead nuevo |
|---|---|
| 👤 Cada asesor es responsable de los suyos (por defecto) | Queda con el asesor del canal por el que escribió. **Nunca se deriva**, aunque esté fuera de línea o con cola: cada uno se hace cargo de lo que le llega |
| 👥 Todo el equipo atiende a todos | El trigger `assign_new_prospect` pone en `handled_by_agent_id` al asesor en estado `listo` con menos carga: chats abiertos (`activo`, etapa distinta de venta/perdido, no descartado) dividido entre su prioridad (1-10). Excluye accesos vencidos y usuarios inactivos. Si nadie está listo, se queda con el asesor del canal |

**Solo el administrador de la empresa** (o el super-admin) puede cambiar el modo: el panel deshabilita las opciones para los demás y el trigger `guard_assignment_mode` lo impide también en la base, aunque el rol tenga `config.alerts`. Solo actúa al crear el lead; no reasigna leads existentes ni cuando un asesor cambia de estado. El lead asignado a otro aparece como "prestado" y el asesor del canal lo sigue viendo.

**Alerta de lead sin respuesta** (misma pantalla, requiere el interruptor de alerta). `lead-alerts` corre cada minuto con pg_cron y usa `leads_waiting_for_reply()`: un lead `CALIFICADO` espera desde el primer mensaje del cliente posterior a la última respuesta **humana** (las del bot no cuentan). No se avisa si está pospuesto, "atendido" desde entonces, vendido/perdido o la empresa tiene el plan vencido.

1. A los `alert_minutes`: WhatsApp al teléfono del asesor responsable.
2. Al doble de ese tiempo (o de inmediato si el asesor no tiene teléfono): WhatsApp a los números de la empresa (`alert_phones`).

Cada aviso se marca en `prospects.alerted_agent_for` / `alerted_owner_for` (desde cuándo espera), así que no se repite hasta que una persona responda y el lead vuelva a esperar. Se envía desde el canal QR del lead, o desde otro canal QR conectado de la empresa; sin ninguno no sale (Meta no permite texto libre fuera de las 24 h). Funciona igual en los dos modos de reparto.

---

## Métricas

Sección **Métricas** (módulo contratable `metricas`, permisos `metrics.view` y `metrics.manage`). Es el tablero de "Medición de Resultados" dentro del CRM: Leads → Responde → Agendó → Asistió → Separó → Venta, con % de conversión contra la etapa anterior, costo por unidad e inversión. Se ve en **Diario, Semanal o Mensual** (con flechas para moverse entre periodos) y por asesor.

**El registro diario es automático.** `metrics_daily(p_org, p_from, p_to)` (función SQL `security invoker`) devuelve una fila por día (hora de Lima) y asesor, calculada de lo que el CRM ya guarda; semana y mes son sumas de esos días:

| Etapa | Fuente |
|---|---|
| Leads | `prospects.created_at` |
| Responde | primer mensaje del cliente (`messages.role = 'user'`) |
| Agendó | `appointments` no canceladas, por fecha de creación |
| Asistió | `appointments` en estado `completada`, por fecha de la cita |
| Separó | primera vez que `etapa` pasó a `por_depositar` o `venta` (`prospect_stage_log`) |
| Venta | primera vez que `etapa` pasó a `venta` |

Cada etapa cuenta en el día en que ocurrió, así que en la vista diaria un % puede pasar de 100 (respuestas de leads de ayer); en semana y mes se estabiliza. El asesor es el responsable actual del lead (`handled_by_agent_id` o el asesor del canal). `prospect_stage_log` lo llena un trigger de `prospects.etapa`; los leads que ya estaban en esas etapas se cargaron con su `updated_at`. Lo que el CRM no puede saber se corrige con **ajustes manuales** (`metric_adjustments`, suman o restan en un día y etapa).

- **Origen del lead** (`prospects.origen`: `facebook_ads`, `campo`, `referido`, `otro`; vacío = sin clasificar, más `origen_detalle` con el titular del anuncio, quién refirió o la zona). `facebook_ads` lo marca solo el CRM cuando el primer mensaje llega desde un anuncio de click-a-WhatsApp (`referral` en Meta, `externalAdReply` en Evolution; ver `_shared/origin.ts`) y nunca pisa un origen ya elegido. Campo, referido y otro se marcan con el chip **Origen** del encabezado del chat. Métricas lo trae por día (`metrics_daily` devuelve `origen`), tiene filtro por origen y una tabla "Por origen del lead". Los ajustes manuales quedan como "sin clasificar".
- **Metas** (`metric_targets`, una fila por empresa): % mínimo por etapa. Valores iniciales: respuesta 50 %, agenda 15 % (los de la hoja original), asistencia 50 %, separación 30 %, venta 50 % (supuestos, editables). Estado por etapa: En meta (≥ meta), Cerca (≥ 80 % de la meta), Bajo, o Pocos datos si la etapa base tiene menos de `min_sample` casos.
- **Inversión** (`metric_spend`): monto por mes; en semana o día se reparte por días. El costo por unidad solo se muestra en la vista de equipo.
- **Visibilidad**: las políticas hacen el recorte; un vendedor solo ve el embudo de sus leads y sus ajustes, el administrador ve todo y filtra por asesor.
- **Alertas** (`metrics-alerts`, 08:05 Lima): con `alert_enabled`, resumen del día anterior y, los lunes, de la semana anterior a los números de `availability_settings.alert_phones`; con `notify_agents`, también a cada asesor bajo la meta. Solo avisa si alguien está bajo; manda por canales QR conectados (Meta no permite texto libre fuera de 24 h).

## Cadencias

Una cadencia (Automatización) es una lista de pasos `{day, hour, title, message}`. Se inscribe a un lead desde el botón ⚡ de su chat (`automation_enrollments`) y la Edge Function `automation-runner` envía cada paso por WhatsApp. pg_cron la llama cada 5 minutos y `due_automation_steps()` decide qué toca.

- **Cuándo sale cada paso**: el paso "día N, hora H" sale N días después de la fecha de inscripción (en hora de Lima), a las H:00. El día 1 es mañana, así se puede sacar al lead antes de que salga el primer mensaje.
- **Solo cadencias "activa"**: en borrador o pausada no sale nada (el chat avisa "no envía hasta activarla").
- **Variable**: `{{nombre}}` se reemplaza por el primer nombre del lead; sin nombre se omite.
- **Por dónde sale**: el canal del lead (QR o Meta). Meta solo permite texto libre dentro de las 24 h posteriores a un mensaje del cliente, así que fuera de esa ventana el envío falla.
- **Reintentos**: si un paso falla (canal caído, ventana de Meta) queda pendiente con el error en `last_error` y se reintenta en cada corrida; pasadas 12 h de su hora se omite.
- **Salida del lead** (`status = cancelada`, `exit_reason`): `perdido` (etapa perdido / lead perdido o descartado), `chat_inactivo` (el chat dejó de estar activo) y `conversion` (llegó a "por depositar" o "venta", salvo que la cadencia tenga "Ignorar salida por conversión"). Además, cualquier mensaje del lead cancela todas sus inscripciones activas con `respondio` (trigger `followup_on_lead_reply`, migración `20261130200000`). Al terminar todos los pasos queda `completada`.
- **En el chat**: cada mensaje queda guardado como `assistant` con `messages.by_automation = true`. No cuenta como respuesta humana en la alerta de lead sin respuesta.
- Un solo paso por inscripción y corrida: el contador `current_step` se avanza antes de enviar para que dos corridas no repitan el mensaje.

La **audiencia** de la cadencia (temperatura, etapa, score) todavía no inscribe leads sola: la inscripción es manual desde el chat.

### Seguimiento automático por silencio

Configurable por empresa en Automatización (tabla `followup_settings`; migración `20261130000000_seguimiento_por_silencio.sql`):

- **Entrada**: si el último mensaje del chat es nuestro (bot, persona o cadencia) y el lead lleva `silence_days` días sin contestar, `process_silence_followups()` lo inscribe en la cadencia elegida (`automation_enrollments.source = 'silencio'`) y marca `prospects.seguimiento = 'activo'`. Lo llama `automation-runner` al inicio de cada corrida.
- **Filtros**: solo canales QR (por Meta no se puede escribir fuera de la ventana de 24 h), chat activo, sin etapa por depositar/venta/perdido, no descartado, sin otra cadencia activa, y solo si el silencio empezó hace menos de `silence_days + 3` días (al activarlo no se escribe a todo el historial). Máximo 200 inscripciones por corrida.
- **Si responde**: el trigger `followup_on_lead_reply` (en `messages`, para cualquier canal) cancela la inscripción con `exit_reason = 'respondio'`, limpia `seguimiento` y deja `aviso_reactivado`; `lead-alerts` avisa por WhatsApp a su asesor (o a los números de alerta de la empresa si el asesor no tiene teléfono).
- **Nutrición**: si la cadencia termina y el lead sigue `silence_days` días más sin contestar, pasa a `seguimiento = 'nutricion'`. Si vuelve a escribir, se avisa igual.
- Si la inscripción se cancela por otro motivo (venta, perdido, chat cerrado, a mano, o se borra la cadencia), el lead sale del seguimiento.
- En Leads, la lista y el kanban muestran la etiqueta "🔁 En seguimiento" o "❄️ Nutrición".

### Memoria y antibucle de la IA (Fase 1)

Migración `20261201000000_memoria_ia.sql` y módulo `supabase/functions/_shared/agent.ts`, que usan `whatsapp-handler`, `meta-webhook` y `ai-lab`.

- **Historial**: los últimos 30 mensajes en orden (antes se cargaban los 20 más viejos y la IA perdía lo reciente) + `prospects.memoria_resumen`, un resumen acumulado de los mensajes que quedan fuera de esa ventana (`refreshSummary`, cada 10 mensajes viejos nuevos).
- **Memoria** (`prospects.memoria`, jsonb): intención, modo (`normal` / `agendamiento` / `cita_registrada`), última pregunta, dato pendiente, próxima acción, datos de la cita, interés y qué se envió. La IA la actualiza en cada turno y `mergeMemoria` la fusiona sin borrar datos (un null nunca borra; `enviado` solo pasa a true). Pedir una cita activa el modo agendamiento aunque la IA lo olvide; registrar una cita lo cierra.
- **Contexto**: prompt comercial del canal (sin cambios) + capa técnica fija (respuestas cortas según la última pregunta, no repetir, agendamiento, seguridad, salida JSON con `reply`, `extracted`, `memoria` y `campos`) + ficha del lead + historial. Con JSON, los datos del lead (nombre, zona, presupuesto…) vuelven a guardarse. El bloque de la ficha incluye un molde `"campos": {clave: null, …}` con todas las claves del canal, porque sin él algunos modelos omitían los campos; si un modelo anida `campos` dentro de `memoria`, también se acepta. El laboratorio muestra las claves que trajo el JSON (`raw_keys`) para diagnosticar.
- **Antibucle** (`detectLoop`): si la respuesta repite un mensaje o la pregunta de uno de los últimos 4 mensajes y el cliente no pidió repetir, se regenera una vez con una corrección; si insiste, no se envía y se crea la tarea `revisar_ia`.
- **Idempotencia**: `messages.external_id` (id de Evolution o wamid de Meta) con índice único por lead: un webhook repetido no se procesa dos veces.
- **Auditoría** (`ai_runs`): modelo, latencia, tokens, intentos, bucle, bloqueo y error de cada llamada; la ven los admins; se borra a los 90 días.
- **Laboratorio** (`ai-lab`): simula turnos con el prompt y la clave reales de un canal sin enviar WhatsApp ni tocar leads (admin con sesión, o `x-cron-secret` para pruebas internas).

### Piloto por canal, atención humana y estados clave

Migración `20261201100000_piloto_y_atencion_humana.sql`.

- **Piloto**: la Fase 1 corre en canales con `vendors.agente_v2 = true`: desde la migración `20261201800000` todos los canales, y los nuevos nacen con ella. El resto sigue con la lógica anterior, aislada en `_shared/legacy-ai.ts` (historial de los 20 mensajes más viejos, sin capa técnica). Se activa por canal en **Canales** con el interruptor "✨ IA mejorada" (solo el administrador; trigger `guard_agente_v2`, migración `20261201600000`). La idempotencia de webhooks (`external_id`) rige en todos.
- **Atención humana** (todos los canales): el trigger `pause_ai_on_human_message` pausa la IA en el chat cuando una persona escribe (panel o eco de la app de WhatsApp Business en Meta; en canales QR lo escrito desde el celular no llega al CRM) durante `followup_settings.ia_pausa_horas` (4 por defecto, en Automatización › Atención humana). El chat muestra "⏸ IA en pausa hasta … · Reanudar".
- **Derivación** (Fase 1): si el cliente pide un asesor, quiere separar o negociar, la IA responde una vez, se pausa, crea la tarea `derivado` y `lead-alerts` avisa al asesor (`leads_derived()`); separar/negociar mueve el lead a Negociación.
- **Estados**: Cotizado (automático cuando `memoria.enviado.cotizacion` pasa a true), Negociación (automático al derivar por separación/negociación) y Lote separado (manual). `etapa_rango()` asegura que los movimientos automáticos solo avancen. Lote separado no entra al seguimiento por silencio.
- Las cotizaciones salen del prompt comercial; para detalles la IA ofrece una llamada (no hay motor de cotizaciones).

### Ficha del prospecto por rubro

Migración `20261201500000_ficha_por_rubro.sql`. La ficha sirve para cualquier negocio:

- **Núcleo universal** (código): nombre, presupuesto, temperatura, intención, estado, cita, canal de confirmación, material enviado (`memoria.enviado`, claves libres: ubicacion, video, brochure…) y siguiente acción (`memoria.proxima_accion`).
- **Campos del rubro** = `custom_fields` de la empresa, ahora con `key`, `category`, `position`, `ai_fill` e `ai_hint`. La IA (Fase 1) recibe los campos `ai_fill` y devuelve `campos` por clave; `sanitizeCampos` valida tipo y opciones y `prospectUpdates` los guarda en `custom_field_values` (por id) con su origen en `prospects.custom_field_meta` (`ia` / `asesor`). Lo confirmado por un asesor la IA no lo cambia.
- **Plantillas** (`rubro_template`): `lotes` (14 campos), `inmobiliaria`, `autos`, `educacion`, `salud`, `servicios`. Se cargan desde Centro IA › Ficha (`apply_rubro_template`, admin; no duplica por `key`) y quedan en `organizations.rubro`. Zeben Inmobiliaria arranca con `lotes`.
- Se muestra en el chat (sección "Ficha del prospecto", con origen IA/✓ asesor), en la Agenda (datos clave y siguiente acción), en la exportación CSV (una columna por campo) y en el resumen que recibe el asesor por WhatsApp (`lead-summary`).

### Canales con propósito distinto en una misma empresa

Migración `20261201700000_canales_con_proposito.sql` (ej. Solution Inmobiliaria: "GRUPO GUEVARA LOTES" vende lotes y "Juver Guevara" capta asesores).

- **Ficha por canal**: `custom_fields.vendor_ids` (vacío = todos). La IA, la ficha, la Agenda y el resumen usan solo los campos del canal del lead. Las plantillas se cargan en un canal (Centro IA › Ficha) y quedan en `vendors.rubro`.
- **Plantilla `reclutamiento`**: experiencia, rubro, distrito, disponibilidad, movilidad, esquema de pago, CV, entrevista y cómo se enteró (sin edad ni datos que se presten a discriminación). Crea el embudo Entrevista agendada → Entrevistado → En capacitación → Incorporado solo para ese canal y oculta ahí las columnas de venta.
- **Columnas por canal**: `pipeline_stages.vendor_ids` / `hidden_vendor_ids` (se editan en "⚙ Columnas"); `etapa_visible()` hace que los movimientos automáticos solo lleven a columnas visibles; las citas van a la columna `auto_cita` del canal.
- **Scoring por canal**: `vendors.scoring_perfil` = `ventas` | `reclutamiento` | `ninguno`; reclutamiento usa sus señales (experiencia, disponibilidad horaria, CV, pago).
- Las opciones de las listas **no se muestran a la IA** (las tomaba como ofertas de la empresa): anota con sus palabras y `closestOption` lo asigna a la opción.

### Centro IA, scoring y métricas de la IA

Sección **Centro IA** (permiso `config.ai_settings`), con pestañas:

- **Laboratorio**: chat de prueba contra `ai-lab` con el prompt y la clave reales del canal (o un prompt alternativo pegado ahí, sin guardarlo). Muestra la respuesta, la memoria, los datos captados, bucle/bloqueo/derivación, tokens y el contexto que vio la IA. No envía WhatsApp ni toca leads.
- **Auditoría** (solo admin): `ai_runs` del período por canal y por llamada, con costo estimado según la tarifa pública del modelo (`AI_PRICES` en app.js).
- **Prompts**: `prompt_versions` (migración `20261201200000`). El trigger `vendor_prompt_version` guarda cada cambio de `vendors.system_prompt`; `update-vendor-ai` completa autor y nota. Se puede ver, probar en el laboratorio y restaurar una versión.
- **Scoring**: migración `20261201300000_lead_scoring.sql`. Señales detectadas en los mensajes del cliente (`score_signals_in`), citas y fichas abiertas, guardadas en `prospects.score_senales` (cada una cuenta una vez). Con `followup_settings.scoring_enabled`, `add_score_signals` calcula score y etiqueta con los pesos y umbrales de la empresa; solo sube, no toca DESCARTADO ni leads con rúbrica manual, y ≥ prioritario agrega la etiqueta "Prioritario". `recompute_lead_scores()` recalcula todo sin crear tareas ni resúmenes (`app.bulk_scoring`).

**Métricas › Rendimiento de la IA** (`ai_metrics(p_from, p_to)`, migración `20261201400000`): leads atendidos por la IA, mediana de respuesta, conversión a cita y a venta, asistencia, derivaciones, bucles y costo estimado, con el mismo período de la vista.

### Etapas automáticas y columnas por empresa

Migración `20261130300000_etapas_automaticas.sql`. `prospects.etapa` es solo el avance de la venta (la temperatura vive en `label`). Columnas del sistema: Nuevo (etapa `null`) → Calificado → Cita agendada → Por depositar → Venta · En seguimiento · Nutrición · Lead perdido.

- **Se mueven solas** (triggers `arm_prospect_before` y `arm_appointment_after`): calificado por la IA → `calificado`; cita nueva → `cita_agendada`; entra al seguimiento por silencio → `seguimiento` (guarda la anterior en `etapa_previa`); termina sin responder → `nutricion`; responde → vuelve a `etapa_previa`. Solo se mueven leads en etapas automáticas (`etapa_automatica()`); nunca se saca a nadie de Por depositar, Venta, Lead perdido ni de una columna propia.
- **Columnas por empresa** (`pipeline_stages`): el admin las edita en Leads › "⚙ Columnas". Las del sistema se renombran, recolorean y reordenan; las propias además se borran (sus leads vuelven a Nuevo). Toda empresa nueva recibe las del sistema (trigger en `organizations`).
- Los leads que estaban en frío/tibio/caliente pasaron a Nuevo, sin cambiar su `updated_at`.

### Recordatorios de citas

Migración `20261130400000_recordatorios_citas.sql`. Se activa por empresa en Automatización (`followup_settings.citas_*`, con lugar por defecto, horas y los 4 textos editables). `automation-runner` reclama los avisos con `claim_appointment_messages()` y los envía por el canal QR del lead (si falla, `release_appointment_message()` lo devuelve a la cola):

- **Confirmación** al quedar la cita `confirmada` (solo citas confirmadas después de activar la opción y en las últimas 12 h): fecha, hora y lugar (`appointments.location` o el lugar por defecto).
- **Recordatorio** `cita_recordatorio_horas` antes, pidiendo responder SÍ.
- **Reconfirmación** `cita_reconfirmacion_horas` antes si no confirmó: marca `no_show_risk` y crea la tarea "Reconfirmar asistencia".
- **No asistió**: al marcar la cita así en la Agenda (estado `no_asistio`), mensaje para reagendar, tarea "Reagendar" y el lead vuelve de Cita agendada a Calificado.
- La respuesta del lead la lee el trigger `followup_on_lead_reply`: "sí / confirmo / ok / listo…" marca `lead_confirmed_at` y quita el riesgo; "no puedo / cancelar / reprogramar…" crea la tarea de reprogramar.
- Pasada la cita sin marcarla, tarea "¿Asistió?". Cambiar la fecha de una cita reinicia sus avisos.
- Variables de los textos: `{{nombre}}`, `{{titulo}}`, `{{cuando}}` (hoy / mañana / el martes 2 de diciembre), `{{fecha}}`, `{{hora}}`, `{{lugar}}` (la línea se quita si no hay lugar).

### Fichas con seguimiento

Migración `20261130500000_fichas_con_seguimiento.sql`. Desde el chat, 📎 › "Ficha con seguimiento" crea un `tracked_links` para el lead (producto del catálogo con `products.url`, o nombre y URL a mano) e inserta en el mensaje `https://<panel>/l/<code>`. `vercel.json` reenvía `/l/:code` a la Edge Function pública `track-link`, que llama `register_link_click()` y redirige (302) a la ficha.

- Cada visita real (se ignoran bots, vistas previas de link, HEAD y recargas de menos de 30 s) suma `prospects.fichas_vistas`, +5 al score en las 3 primeras visitas de cada link (si el lead tiene rúbrica, la rúbrica manda) y la etiqueta "Interés: <propiedad>". La Agenda sube la prioridad del lead según `fichas_vistas`.
- Al llegar a `followup_settings.fichas_interes_clicks` visitas (3 por defecto): tarea "Llamar hoy" (`kind = 'interes'`) y aviso por WhatsApp al asesor (`lead-alerts`, `link_interest_alerts()`).
- Opcional (`fichas_msg_enabled`): 20 min después de la primera visita, si el lead no escribió, `automation-runner` le envía `fichas_msg` (`{{nombre}}`, `{{propiedad}}`), una vez al día por lead y solo por canales QR.
- La ficha del chat muestra "Fichas enviadas" con visitas y última vez.

### Tareas y resumen IA

Migración `20261130100000_tareas_y_resumen_ia.sql`. Para que el asesor sepa a quién llamar hoy y por qué:

- **Tareas** (`tasks`, hija de `prospects`): las crea una persona desde la ficha del chat o el sistema por triggers, una pendiente por lead y motivo (`kind`):
  `calificado` (la IA lo calificó → "Contactar hoy"), `silencio` (entró al seguimiento por silencio → "Llamar: no contesta"), `reactivado` (volvió a escribir estando en seguimiento o nutrición) y `cita` (cita nueva → "Preparar ficha de la propiedad", vence el día anterior). Se asignan al asesor responsable. Si el lead llega a venta, se pierde o se descarta, las tareas de sistema pendientes se descartan; si se cancela la cita, también la suya.
- Se ven en la ficha del chat (sección "Tareas", con alta manual) y en la Agenda ("Tareas de hoy", con las vencidas). El asesor ve las de sus leads; el admin, todas.
- **Resumen IA** (`prospects.resumen_ia`): la Edge Function `lead-summary` resume el chat con la IA del canal (intención, presupuesto, zona, urgencia, objeciones y próximo paso). Se genera solo cuando el lead queda calificado o agenda una cita (`resumen_ia_motivo`, pg_cron cada 2 min) y a pedido con "Actualizar" en la ficha. Respeta el cupo de IA del plan.
- Si la empresa activa "Enviar el resumen al asesor por WhatsApp" (`followup_settings.resumen_whatsapp`, en Automatización), el resumen automático también le llega al asesor por un canal QR conectado.

---

## Planes y límites por empresa

El dueño de la plataforma fija el plan de cada empresa en **Empresas** (botón 🔢 abre la ventana de límites; "+30 días" renueva). Todos los topes se hacen cumplir en el servidor, no solo en la interfaz.

| Límite | Columna en `organizations` | Valor por defecto | Qué pasa al llegar |
|---|---|---|---|
| Canales de WhatsApp (QR + Meta) | `max_channels` | 1 en base; el formulario sugiere 5 | El trigger `enforce_channel_limit` lanza `LIMITE_CANALES:<n>` |
| Vendedores (el administrador no cuenta) | `max_agents` | 5 | El trigger `enforce_agent_limit` lanza `LIMITE_VENDEDORES:<n>` |
| Respuestas de IA por mes (calendario, hora de Lima) | `max_ai_messages` | 1000 | El bot guarda el mensaje y **no responde**; el equipo sigue a mano |
| Almacenamiento de archivos (MB en `chat-media`) | `max_storage_mb` | 500 | La política de subida lo rechaza; el handler no guarda adjuntos entrantes (queda la nota "Adjunto no guardado") |
| Secciones del CRM | `enabled_sections` (lista de módulos; null = todos) | todas | El panel oculta las secciones no contratadas y las funciones que las respaldan responden 403 (ver abajo) |
| Vencimiento del plan | `plan_expires_at` (último día de acceso, null = sin vencimiento) | sin vencimiento | Ver abajo |

La empresa dueña de la plataforma ("007") tiene topes altísimos y el super-admin queda exento del vencimiento.

- **Vencimiento**: `current_profile()` (el filtro que usan todas las políticas RLS) deja sin acceso a la empresa cuando `plan_expires_at` es anterior a hoy (hora de Lima). `getCaller` (Edge Functions) y el panel (pantalla "Plan vencido") aplican la misma regla, y el bot se detiene (`org_usage.plan_active`). El administrador ve un aviso cuando faltan 7 días o menos. Renovar es mover la fecha.
- **Secciones por empresa**: al crear o editar una empresa (Empresas) se marcan los módulos opcionales que puede usar: Dashboard, Agenda, Bandeja global, Leads, Productos, Catálogo IA, Automatización y Disponibilidad. Canales y Configuración siempre están. Con una sección apagada: el panel la oculta del menú y no deja abrirla; `product-autocomplete` y `catalog-analyze-prompt` responden 403 (`requireSection`); y sin Agenda no se detectan citas (ahorra llamadas a la IA). Es una restricción comercial, no de seguridad: el aislamiento de datos sigue siendo RLS. Las claves viven en `PLAN_SECTIONS` (`app.js`), `_shared/sections.ts` y el check de la migración: mantenerlas iguales.
- **Consumo**: `org_usage(p_org)` (solo `service_role`) devuelve respuestas de IA del mes, bytes de almacenamiento, topes, `plan_active` y `agenda_enabled`. Las respuestas del bot se marcan con `messages.by_ai` para poder contarlas (las del equipo también son `role = 'assistant'`).
- **Adjuntos viejos**: cada día `purge-media` borra los archivos de más de 90 días; el mensaje se conserva con `media_url` en null y el chat muestra "Adjunto eliminado por antigüedad".
- **Dónde se ve**: columnas "Vendedores", "Vence" y "Uso del mes" en Empresas, y la tarjeta "Uso del plan" en Canales (acción `get_usage`).

---

## Modelo de datos

Tablas principales (todas en `public`):

| Tabla | Descripción |
|---|---|
| `organizations` | Empresa cliente. Plan: `max_channels`, `max_agents`, `max_ai_messages`, `max_storage_mb`, `plan_expires_at`; además `is_active` |
| `profiles` | Una fila por usuario de Auth: empresa, tipo (`admin` / `vendedor`), super-admin, vínculo a `agents` |
| `vendors` | Canal de WhatsApp con su bot: tipo (`evolution` / `meta`), credenciales, proveedor de IA, prompt, asesor asignado, keywords. Canales QR: `evolution_instance_id`, `evolution_connected`, `connected_phone` (número realmente vinculado, lo llena Evolution; `phone_number` es el del asesor que recibe avisos), `evolution_disconnected_at` (visible al panel) y `evolution_alerted_at` (interna) |
| `agents` | Vendedor humano: nombre, teléfono, rol, estado en tiempo real, prioridad, vencimiento de acceso |
| `prospects` | Lead. La IA calcula `score`, `label` (CALIFICADO / TIBIO / FRIO / DESCARTADO) y `conversation_step`. El humano edita etapa, etiquetas, perfil, notas, rúbrica y campos personalizados; `snoozed_until` y `attended_at` alimentan Posponer / Atendido. Al guardar la rúbrica, el trigger `apply_calificacion_score()` recalcula `score`/`label`/`prioridad` (≥70 CALIFICADO, 40-69 TIBIO, <40 FRIO) |
| `messages` | Historial por prospecto (`user` / `assistant`), con `media_url` / `media_type`, `by_ai` (respuesta del bot) y `by_automation` (paso de una cadencia) |
| `appointments` | Citas (`por_confirmar` / `confirmada` / `completada` / `no_asistio` / `cancelada`, origen `ia` / `manual`, fecha, lugar, cita textual y estado de sus recordatorios). Tabla hija de `prospects` |
| `roles` | Roles por empresa con array de permisos. "Administrador" es de sistema |
| `products` | Catálogo de productos |
| `catalog_files` | Archivos del Catálogo IA asignados a canales |
| `custom_fields` | Campos de la ficha del negocio: `key`, categoría, posición, `ai_fill` / `ai_hint` para la IA y `vendor_ids` (canales donde aplica). Los valores van en `prospects.custom_field_values` y su origen en `custom_field_meta` |
| `automations` | Definición de automatizaciones y su audiencia |
| `automation_enrollments` | Leads inscritos en una cadencia (`activa` / `completada` / `cancelada`). Tabla hija de `prospects`; una sola inscripción activa por lead y cadencia. `source`: `manual` (botón ⚡) o `silencio` (seguimiento automático) |
| `followup_settings` | Una fila por empresa: seguimiento por silencio, resumen IA por WhatsApp, horas de pausa de la IA, recordatorios de citas, fichas con seguimiento y pesos/umbrales del scoring |
| `pipeline_stages` | Columnas del tablero de leads por empresa (`key` = valor de `prospects.etapa`; `is_system` no se borra) |
| `tracked_links` / `link_clicks` | Fichas con seguimiento por lead y cada visita registrada |
| `ai_runs` | Auditoría de cada llamada a la IA (tokens, latencia, bucles, errores), 90 días |
| `prompt_versions` | Historial del prompt de cada canal (versión, autor, nota) |
| `tasks` | Tareas por lead (`pendiente` / `hecha` / `descartada`), manuales o de sistema. Tabla hija de `prospects` |
| `prospect_stage_log` | Cuándo un lead pasó a `por_depositar` o `venta` (lo escribe un trigger de `prospects.etapa`). Tabla hija de `prospects` |
| `metric_targets` / `metric_spend` / `metric_adjustments` | Metas por etapa y alertas (una fila por empresa), inversión mensual y ajustes manuales del embudo (ver [Métricas](#métricas)) |
| `agent_status_log` | Historial de estados de cada vendedor |
| `availability_settings` | Config de asignación inteligente y alertas, una fila por empresa |

Vista `prospect_inbox`: une prospecto + canal + vendedor efectivo + último mensaje. Es la fuente de la Bandeja Global y de la Agenda. Un lead está "prestado" cuando `handled_by_agent_id` difiere del vendedor asignado al canal.

**Storage** — bucket público `chat-media`: adjuntos que sube el asesor y los que llegan de los clientes por QR. Ruta `<organization_id>/<prospect_id>/…`. La política de subida exige el prefijo de la propia empresa y espacio disponible (`org_storage_ok`). Al ser público, las URL pueden seguir respondiendo un rato por caché de CDN tras borrar el archivo.

**Realtime** está habilitado en `prospects`, `messages` y `appointments`. `vendors` no se publica: sus filas incluyen claves.

**Vault y cron**: el secreto `cron_secret` (Vault) autentica a pg_cron ante `purge-media`. Ver [Tareas programadas](#tareas-programadas).

---

## Multi-empresa y seguridad

Desde el 2026-09-13 el CRM es multi-empresa con login real. Reglas:

- **Aislamiento por RLS**: toda tabla de negocio tiene `organization_id`. Las políticas son `to authenticated` y filtran por `current_org_id()`. El rol `anon` no tiene ningún privilegio en `public`; la clave publicable solo sirve para Auth.
- **Tablas raíz** (vendors, agents, roles, products, etc.): `organization_id` con default `current_org_id()`.
- **Tablas hijas** (prospects, messages, appointments, agent_status_log): un trigger deriva siempre la empresa del padre. Nadie puede colgar una fila de un padre ajeno.
- **Helpers `security definer`** en Postgres: `current_profile()`, `current_org_id()`, `is_super_admin()`, `is_org_admin()`, `has_permission(p)`, `can_access_prospect(...)`, `org_usage(...)`, `org_storage_ok(...)`.
- **Visibilidad del vendedor**: ve los leads, citas y canales de los canales asignados a él o los que le prestaron. Los admins ven toda la empresa.
- **Secretos no legibles por el cliente**: `vendors.ai_api_key` y `meta_access_token` no se pueden leer desde el panel (select por columnas). El panel usa la columna generada `ai_key_set`. Una columna nueva de `vendors` u `organizations` que el panel deba leer necesita su propio `grant select`.
- **Escrituras solo por Edge Functions**: `organizations`, `profiles` y `messages` se escriben únicamente con `service_role`. En `prospects` el panel solo puede actualizar columnas "humanas" (más `snoozed_until` y `attended_at`); score, label y paso son de la IA.
- **Un vendedor solo cambia su propio estado**: trigger `agents_guard_self_update` evita que se autoasigne un rol o cambie su vencimiento.
- **Webhooks**: `whatsapp-handler` exige JWT en el gateway (Evolution manda la clave anon en sus cabeceras); `meta-webhook` verifica `hub.verify_token`; `purge-media` exige la cabecera `x-cron-secret`.

### Permisos

Definidos en dos lugares que deben mantenerse iguales: `PERMISSION_CATEGORIES` en [dashboard/app.js](dashboard/app.js) y `ALL_PERMISSION_KEYS` en [supabase/functions/_shared/permissions.ts](supabase/functions/_shared/permissions.ts).

Grupos: `leads.*`, `messaging.*`, `agenda.*`, `analytics.*`, `config.*`, `users.*`. Los admins tienen todos. Los vendedores reciben los de su rol. En el HTML, `data-perm` y `data-perm-any` ocultan lo que el usuario no puede usar. `agenda.view_priority_queue` muestra la Agenda y `agenda.manage` permite crear, confirmar y cancelar citas.

Al crear una empresa, un trigger siembra los roles "Administrador" (sistema) y "Vendedores", y su fila de `availability_settings`.

### Cuentas y login

- **Super-admin (dueño de la plataforma)**: `kanbansuite@gmail.com`, admin de la empresa inicial "007". Ve la sección Empresas y puede administrar cualquier empresa.
- **Admins de empresa**: entran con correo y contraseña.
- **Vendedores**: entran con **teléfono** y contraseña. En Auth se crean con un correo sintético `<dígitos E.164>@vendedor.invalid` (misma lógica en `app.js` y `phone.ts`). No reciben correos.
- Todas las altas, bajas, cambios de contraseña y de estado pasan por la Edge Function `admin-users`. Cada usuario se puede renombrar con ✎ (Configuración y Empresas; `update_user`), útil para reconocer a qué empresa pertenece; sobre uno mismo solo se permite renombrar. El modal "Nuevo usuario" muestra la empresa y sus cupos (`Vendedores: 1 de 50`).
- El acceso de un vendedor puede vencer en una fecha (`agents.access_expires_at`).

---

## Edge Functions

| Función | Quién la llama | Auth | Qué hace |
|---|---|---|---|
| `whatsapp-handler` | Evolution API (webhook, `verify_jwt=true`) | JWT en el gateway; escribe con service_role | Mensajes entrantes: crea el prospecto, guarda texto y adjuntos, revisa topes, entiende audio/imagen, llama a la IA, detecta citas y responde. También procesa `connection.update` (estado de la sesión y aviso de caída). Resuelve el número real cuando WhatsApp usa LID (`remoteJidAlt`). Ignora mensajes propios y grupos |
| `meta-webhook` | Meta Cloud API (webhook, `verify_jwt=false`) | verificación `hub.verify_token` y firma `X-Hub-Signature-256` | Igual para canales Meta (texto): topes del plan y detección de citas. También refleja los mensajes escritos desde la app de WhatsApp Business (`smb_message_echoes`, coexistencia). No recibe adjuntos todavía |
| `evolution-connect` | Panel (canales QR) | sesión + `config.manage_channels` | `create` (canal + instancia + QR), `status` (¿escaneado? o QR fresco) y `delete` |
| `send-message` | Panel (chat) | sesión + acceso al chat | Envía texto o adjunto por Evolution o Meta y guarda el mensaje como `assistant` |
| `admin-users` | Panel (Configuración, Empresas y Canales) | sesión; la mayoría exige `users.manage_users` o super-admin | `create_organization`, `list_organizations` (con consumo), `get_usage` (administrador, su propia empresa), `set_organization_active`, `set_organization_limits` (canales, vendedores, IA, archivos, vencimiento), `create_user`, `update_user`, `reset_password`, `set_active`, `delete_user` |
| `update-vendor-ai` | Panel (config del bot) | sesión + `config.ai_settings` | Cambia proveedor, modelo, clave y prompt de un canal; acción `test` que prueba la clave |
| `meta-exchange` | Panel (agregar canal Meta) | sesión + `config.manage_channels` | Intercambia el code de OAuth o acepta un token manual y crea el canal |
| `purge-media` | pg_cron (`verify_jwt=false`) | cabecera `x-cron-secret` = `CRON_SECRET` | Borra los adjuntos con más de 90 días |
| `automation-runner` | pg_cron cada 5 min (`verify_jwt=false`) | cabecera `x-cron-secret` = `CRON_SECRET` | Envía los pasos de las cadencias a los leads inscritos (ver [Cadencias](#cadencias)) |
| `track-link` | El lead desde WhatsApp (`/l/<code>` vía Vercel, `verify_jwt=false`) | Pública; solo redirige links existentes | Registra la visita a una ficha y redirige (ver [Fichas con seguimiento](#fichas-con-seguimiento)) |
| `ai-lab` | El panel (admin) o pruebas internas (`verify_jwt=false`) | `getCaller` + admin, o `x-cron-secret` | Laboratorio: simula un turno del bot sin enviar WhatsApp (ver [Memoria y antibucle](#memoria-y-antibucle-de-la-ia-fase-1)) |
| `lead-summary` | pg_cron cada 2 min y el panel (`verify_jwt=false`) | `x-cron-secret` = `CRON_SECRET`, o sesión del usuario (`getCaller` + su RLS sobre el lead) | Resumen IA del lead para el asesor (ver [Tareas y resumen IA](#tareas-y-resumen-ia)) |
| `lead-alerts` | pg_cron cada minuto (`verify_jwt=false`) | cabecera `x-cron-secret` = `CRON_SECRET` | Avisa por WhatsApp de los leads calificados sin respuesta humana (ver [Reparto de leads y alertas](#reparto-de-leads-y-alertas)) |
| `metrics-alerts` | pg_cron diario 13:05 UTC = 08:05 Lima (`verify_jwt=false`) | cabecera `x-cron-secret` = `CRON_SECRET` | Resumen de métricas del día anterior (y de la semana, los lunes) a los números de alerta y, si se activa, a cada asesor bajo la meta (ver [Métricas](#métricas)) |
| `product-autocomplete` | Panel (Productos) | sesión + `config.products` | Genera productos con OpenAI a partir de una descripción del negocio |
| `catalog-analyze-prompt` | Panel (Catálogo IA) | sesión + `config.products` | Detecta con OpenAI qué productos menciona el system prompt del canal |

La identidad del que llama sale siempre del `access_token` del usuario (`getCaller()` en `_shared/auth.ts`), nunca de la clave publicable.

### Flujo de un mensaje entrante

1. El webhook identifica el canal por `evolution_instance_id` o `meta_phone_number_id`.
2. Busca o crea el prospecto por `(vendor_id, phone)` en `paso_0`.
3. Consulta `org_usage`: si hay espacio baja el adjunto de Evolution y lo sube a `chat-media`; si no, guarda el mensaje con la nota "Adjunto no guardado".
4. Si el bot va a responder (hay API key, IA encendida en el canal y en el chat, cupo y plan vigente):
   - una **nota de voz** se transcribe (OpenAI Whisper o Gemini; Anthropic no transcribe audio) y una **imagen** se describe con el modelo del canal. El texto queda en el chat (🎙 / 🖼) y es lo que lee la IA. Límites: audio 8 MB, imagen 6 MB.
5. Guarda el mensaje del cliente. Sin texto que la IA pueda leer (audio sin transcribir, imagen sin descripción), termina: lo atiende una persona.
6. Si no hay API key, el canal tiene la IA apagada, el chat tiene `ia_enabled=false`, se agotó el cupo mensual o el plan venció, termina ahí (el mensaje queda guardado).
7. Espera `BURST_WAIT_MS`: si llegó otro mensaje del cliente, termina y deja que responda el último, con todo junto.
8. Llama al proveedor de IA con el `system_prompt` del canal (o el prompt por defecto "Alia", agente inmobiliaria) y el historial.
8b. Si el proveedor responde con error (sin saldo, clave inválida, límite de uso, modelo inexistente) o no responde, `_shared/ai-health.ts` lo clasifica, marca el canal (`vendors.ai_error_*`), avisa una vez por WhatsApp al asesor y a `availability_settings.alert_phones` (por otro canal QR conectado) y no se le contesta nada al cliente: el mensaje queda guardado para una persona. La siguiente respuesta correcta limpia el error. El panel muestra banner y pastilla en Canales.
9. La IA devuelve JSON con la respuesta, datos extraídos, `score`, `label` y `conversation_step` (paso_0 → paso_1 → paso_2 → calificado / tibio / frio).
10. Actualiza el prospecto, guarda la respuesta con `by_ai = true` y la envía por WhatsApp.
11. Si el mensaje suena a cita, `detectAppointment` propone una cita por confirmar.
12. Si el prospecto queda CALIFICADO, avisa por WhatsApp al teléfono del asesor del canal.

---

## Tareas programadas

pg_cron está activo (la migración `20260925000000_limites_ia_archivos.sql` crea la extensión y el job):

| Job | Cuándo | Qué hace |
|---|---|---|
| `purge-chat-media` | todos los días 08:00 UTC | `net.http_post` a `purge-media` con `x-cron-secret` (leído de Vault en cada ejecución) |
| `lead-alerts` | cada minuto | Igual, hacia `lead-alerts` (migración `20260929000000_reparto_y_alertas.sql`) |
| `lead-summary` | cada 2 minutos | Igual, hacia `lead-summary` (migración `20261130100000_tareas_y_resumen_ia.sql`) |
| `automation-runner` | cada 5 minutos | Igual, hacia `automation-runner` (migración `20260930300000_motor_cadencias.sql`); además procesa el seguimiento por silencio, los recordatorios de citas y el mensaje tras abrir una ficha |
| `metrics-alerts` | todos los días 13:05 UTC | Igual, hacia `metrics-alerts` (migración `20261014000000_metricas.sql`) |
| `ai-runs-retention` | todos los días 08:30 UTC | SQL directo: borra `ai_runs` de más de 90 días (migración `20261201000000_memoria_ia.sql`) |

El valor del secreto **no está en el repositorio**: se crea una vez con `select vault.create_secret('<valor>', 'cron_secret')` y el mismo valor va en el secret `CRON_SECRET` de las Edge Functions (`supabase secrets set CRON_SECRET=…`). Sin él, las funciones llamadas por pg_cron responden 401.

---

## Variables de entorno

Secrets de las Edge Functions. Configurar con `supabase secrets set --env-file .env` (ver [.env.example](.env.example)):

| Variable | Uso |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY` | Clientes de Supabase (los provee la plataforma). La clave anon también viaja en las cabeceras del webhook de Evolution |
| `EVOLUTION_API_URL`, `EVOLUTION_API_KEY` | Servidor de Evolution API (la API key es la `AUTHENTICATION_API_KEY` global; v2.x). Sin URL ni key no funcionan ni el alta de canales QR ni el envío por QR |
| `META_APP_ID`, `META_APP_SECRET`, `META_VERIFY_TOKEN` | Canal Meta Cloud API |
| `META_SIGNATURE_MODE` | `enforce` hace que `meta-webhook` rechace (401) los POST cuya firma `X-Hub-Signature-256` (HMAC-SHA256 del cuerpo con `META_APP_SECRET`) no coincida. Sin él solo registra el aviso `firma inválida o ausente` y procesa igual: se deja así hasta confirmar en los logs, con tráfico real, que `META_APP_SECRET` es el de la app |
| `META_REGISTER_PIN` | PIN de 6 dígitos con el que `meta-exchange` registra el número al conectar con "Continuar con Facebook". Sin él se omite el registro |
| `DELETE_ORG_PIN` | PIN que exige `admin-users` (acción `delete_organization`, solo super-admin) para eliminar una empresa con todos sus datos |
| `OPENAI_API_KEY` | `product-autocomplete` y `catalog-analyze-prompt` (clave de la plataforma; la IA de cada canal usa la suya) |
| `BURST_WAIT_MS` | Opcional. Espera en milisegundos para agrupar mensajes en ráfaga (6000 por defecto; 0 la desactiva) |
| `CRON_SECRET` | Autentica a pg_cron ante `purge-media`, `lead-alerts`, `lead-summary`, `automation-runner` y `metrics-alerts`, y las pruebas internas de `ai-lab` (mismo valor que el secreto `cron_secret` de Vault) |

El panel lleva `SUPABASE_URL` y la clave publicable hardcodeadas al inicio de [dashboard/app.js](dashboard/app.js). Ahí mismo van `META_APP_ID` y `META_CONFIG_ID` (públicos) para el botón "Continuar con Facebook".

Páginas públicas que exige Meta para publicar la app: [privacidad](dashboard/privacidad.html), [términos](dashboard/terminos.html) y [eliminación de datos](dashboard/eliminar-datos.html).

---

## Desarrollo local

No hay build ni dependencias de npm. El panel se sirve como archivos estáticos:

```bash
cd dashboard
python3 -m http.server 8000
# abrir http://localhost:8000
```

El panel apunta a la base de producción. Para pruebas manuales o con Playwright, crear datos con prefijo "QA …" y borrarlos al terminar (incluidos los archivos que se hayan subido a `chat-media`).

Antes de publicar un cambio en `app.js`, comprobar que carga como módulo (detecta nombres repetidos que un chequeo normal no ve):

```bash
node --input-type=module --check < dashboard/app.js
```

Docker no está disponible en la máquina de desarrollo, así que `supabase db diff` no funciona: las migraciones se escriben a mano. Para consultar la base remota:

```bash
supabase db query --linked "select count(*) from public.organizations"
```

---

## Despliegue

**Frontend (Vercel)**: integración con Git. Basta con hacer push a `main`.

```bash
git push origin main
```

**Migraciones**: aplicar **antes** de publicar un panel que lea columnas nuevas (si no, el login falla por un grant que aún no existe).

```bash
supabase db push
```

**Edge Functions**: desplegar siempre por nombre. Dos reglas:

- [supabase/config.toml](supabase/config.toml) fija el `verify_jwt` de `meta-webhook` y `whatsapp-handler` (un despliegue con otro valor rompe la entrega de mensajes) y de las funciones que llaman pg_cron o el público (`purge-media`, `lead-alerts`, `automation-runner`, `metrics-alerts`, `lead-summary`, `track-link`, `ai-lab`).
- El código de `_shared/` se **empaqueta dentro de cada función** al desplegar. Si cambia un archivo compartido, hay que redesplegar **todas** las funciones que lo importan, o seguirán con la versión vieja:

| Archivo compartido | Lo importan |
|---|---|
| `auth.ts` | `admin-users`, `evolution-connect`, `send-message`, `update-vendor-ai`, `meta-exchange`, `product-autocomplete`, `catalog-analyze-prompt`, `ai-lab`, `lead-summary` |
| `agent.ts` | `whatsapp-handler`, `meta-webhook`, `ai-lab` |
| `legacy-ai.ts` | `whatsapp-handler`, `meta-webhook` |
| `ai-health.ts` | `whatsapp-handler`, `meta-webhook` (y `agent.ts` / `legacy-ai.ts`) |
| `limits.ts` | `whatsapp-handler`, `meta-webhook`, `lead-summary` |
| `appointments.ts` | `whatsapp-handler`, `meta-webhook`, `lead-summary` |
| `media-ai.ts` | `whatsapp-handler` |
| `burst.ts` | `whatsapp-handler`, `meta-webhook` |
| `origin.ts` | `whatsapp-handler`, `meta-webhook` |
| `connected-phone.ts` | `whatsapp-handler`, `evolution-connect` |
| `sections.ts` | `admin-users` |
| `permissions.ts` | `auth.ts` (así que, si cambia, las mismas funciones que importan `auth.ts`) |
| `phone.ts` | `admin-users`, `send-message` |

```bash
supabase functions deploy whatsapp-handler
```

---

## Skills de Claude Code

En [.claude/skills/](.claude/skills/) hay siete skills de proyecto:

| Skill | Cómo se usa | Para qué |
|---|---|---|
| `/deploy` | `/deploy frontend`, `/deploy db`, `/deploy functions send-message` | Despliegue guiado con las reglas de arriba. Solo se ejecuta a pedido |
| `/qa` | `/qa probar el modal de nuevo producto` | Prueba de UI con Playwright contra producción, con datos "QA " y limpieza obligatoria |
| `/esquema` | se carga solo al tocar migraciones, permisos o funciones | Checklist multi-empresa: `organization_id`, RLS, grants por columna, archivos espejo |
| `/canal-ia` | se carga al tocar los webhooks, `_shared/` de IA o la config de canales | Mapa del flujo de mensajes y del bot (proveedores, topes, ráfaga, adjuntos, citas, alertas) |
| `/edge-function` | se carga al crear o tocar `supabase/functions/` | Plantilla: `getCaller`, permisos, `HttpError`, `verify_jwt`, secrets y qué redesplegar |
| `/panel` | se carga al tocar `dashboard/` | Cómo agregar vistas, secciones del menú, modales y permisos sin framework |
| `/plan-limites` | se carga al tocar planes, límites o `enabled_sections` | Cómo agregar un tope o módulo contratable de punta a punta |

---

## Convenciones

- Todo el código, comentarios y UI están en español.
- **Tabla nueva**: agregar `organization_id` (default `current_org_id()` en tablas raíz o trigger desde el padre en hijas), habilitar RLS y escribir políticas `to authenticated`. Nunca políticas `anon`.
- **Columna nueva en `vendors`, `organizations` o `prospects`**: dar el `grant` por columna que corresponda si el panel la lee o la escribe; si es un secreto, exponer un booleano generado.
- **Permiso nuevo**: agregarlo en `app.js` y en `permissions.ts`.
- **Cambios en el login por teléfono**: replicar en `app.js` y en `phone.ts`.
- **Tope o plan nuevo**: columna en `organizations`, aplicarlo en la base (trigger, política o `org_usage`) y no solo en el panel.
- Las Edge Functions responden JSON con `{ error }` y códigos HTTP claros. Usar `HttpError` de `_shared/auth.ts`.
- Las migraciones llevan un comentario inicial que explica el por qué del cambio.

---

## Estado y pendientes

Construido y en producción:

- Bot de calificación por IA en canales QR (Evolution) y Meta, con entendimiento de notas de voz e imágenes en QR.
- Conexión de canales QR desde el panel (QR, reconexión y aviso de caída) y conexión Meta con token o Facebook.
- Agenda inteligente: cola priorizada, citas detectadas por la IA y calendario.
- Panel completo: chat, bandeja global, leads, productos, catálogo IA, disponibilidad, usuarios, roles, canales (lista + detalle) y empresas.
- Multi-empresa con Auth, RLS y lockdown del rol `anon`.
- Reparto de leads por empresa (cada asesor responsable o equipo), agrupación de mensajes en ráfaga y alerta de lead sin respuesta.
- Plan por empresa: canales, vendedores, respuestas de IA, almacenamiento, vencimiento y borrado de adjuntos a 90 días.
- IA Fase 1 ("IA mejorada") en todos los canales: memoria por lead, antibucle, idempotencia, derivación a humano y pausa cuando escribe un asesor.
- Centro IA: laboratorio, auditoría con costo, versiones del prompt, scoring por señales y ficha por rubro y por canal (incluida la plantilla de reclutamiento).
- Seguimiento: cadencias (salen al responder el lead), seguimiento por silencio y nutrición, tareas y resumen IA, etapas automáticas, recordatorios de citas y fichas con seguimiento.
- Métricas del embudo y rendimiento de la IA.

Pendiente o solo definido:

- **Adjuntos en canales Meta**: `meta-webhook` solo procesa texto; falta descargar el media con el token de Meta (y así transcribir/describir).
- **Audio en canales Anthropic**: Anthropic no transcribe; esas notas de voz quedan guardadas para una persona.
- **Cobro automático**: un pago aprobado (Mercado Pago) podría mover `plan_expires_at` +30 días. Hoy se renueva a mano desde Empresas.
- **Pixel de Meta, Formularios e Importar** (Canales): botones marcados "Próximamente".
- **Lead Ads de Meta** (punto 5 del roadmap ARM): recibir los leads de formularios de anuncios en el CRM.
- **Inscripción automática por audiencia**: la cadencia guarda su audiencia (temperatura, etapa, score), pero los leads solo se inscriben a mano desde el chat o por el seguimiento por silencio. Activar una cadencia no escribe a los leads existentes que coincidan.
- **Reasignación y alerta por cambio de etapa**: el reparto solo actúa al crear el lead (no reasigna si el asesor se desconecta) y la alerta "lead entró a la etapa X" (`alert_etapas`) se guarda pero no tiene motor; solo está implementada la alerta por falta de respuesta.
- **Permisos sin UI que gatear**: `leads.create_contacts`, `messaging.send_broadcasts`, `messaging.view_broadcasts`, `messaging.manage_templates`, `config.migrate_channels`.
- **Vincular un agente existente a un login**: `admin-users` acepta `agent_id`, pero el panel no ofrece el botón.
- **Desactivar el registro público** en Supabase Auth ("Allow new users to sign up") para que solo `admin-users` cree cuentas.
- **Meta (Facebook Login)**: App Review aprobado el 2026-10-10 (`whatsapp_business_messaging`, `whatsapp_business_management` y `public_profile` con acceso avanzado, confirmado en la consola el 2026-10-12) y la app en producción, sin acciones requeridas. El login ya abre el asistente de WhatsApp con cuentas sin rol. Backend en Graph `v25.0` y webhook con validación de firma en modo registro (pasar a `META_SIGNATURE_MODE=enforce` tras comprobar los logs). **Coexistencia bloqueada por Meta**: aunque el panel envía `featureType: whatsapp_business_app_onboarding` (comprobado en la URL del diálogo), el popup muestra el flujo de número nuevo y rechaza un número activo en la app (error #2494064); hay un caso abierto en Asistencia directa desde el 2026-10-11. Falta: respuesta de Meta, probar un número nuevo de punta a punta, Fase B del historial y la renovación programada del token (caduca a los 60 días). Los IDs, URLs y nombres de secretos de Meta están en `facebook-datos.txt` (local, ignorado por git; no contiene valores secretos).

Sin verificar de punta a punta en producción:

- **Envío exitoso de una cadencia**: el motor se probó con datos QA (salida por conversión, omisión por retraso, cierre y reintento ante canal caído), pero no con un envío real a un cliente.
- **Reparto, ráfaga y alerta de lead sin respuesta**: la migración `20260929000000` se validó en la base real con rollback, pero falta aplicarla, desplegar `lead-alerts`, `whatsapp-handler` y `meta-webhook`, y probar con un lead real.
- **WhatsApp de aviso de caída**: el envío no se pudo probar porque no había un segundo canal QR conectado. El banner y el registro de la caída sí están probados.
- **Aviso de 7 días y pantalla "Plan vencido" con un usuario real**: la regla de la base está probada; falta una empresa cliente no super-admin para verlo en pantalla.
- **Contador de respuestas de IA** (`by_ai`): se confirma con la primera respuesta real del bot tras el despliegue.
